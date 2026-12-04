import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
    assembleRequest, canonicalJson, createRecord, prefixFingerprint, projectRecords, scanLocalFields, sortTools,
} from "../src/runtime/context.js";
import { hasMissingUsage, normalizeUsage, sumUsage } from "../src/runtime/usage.js";
import { createResponsesTurn } from "../src/runtime/responses-turn.js";
import { createAgentSession } from "../src/runtime/session.js";
import { createAgentController } from "../src/runtime/agent-controller.js";
import { createTheme } from "../src/ui/theme.js";
import { statusLine, usageText } from "../src/ui/status-line.js";
import { contextPanel, usagePanel } from "../src/ui/context-view.js";
import { parseTerminalCommand, shortcutCommands, toggleSendMode } from "../src/ui/terminal-command.js";
import { createTerminalView } from "../src/ui/tui.js";

const TOOLS = [
    { type: "function", name: "write", description: "写入文件", parameters: { type: "object", properties: { path: { type: "string" } } } },
    { type: "function", name: "read", description: "读取文件", parameters: { type: "object", properties: { path: { type: "string" } } } },
];

test("稳定前缀：工具注册顺序与对象键序不影响 prefixKey，修改前部立即改变", () => {
    const a = assembleRequest({ instructions: "系统规则", tools: TOOLS, records: [] });
    const b = assembleRequest({
        instructions: "系统规则",
        tools: [
            { parameters: { properties: { path: { type: "string" } }, type: "object" }, description: "读取文件", name: "read", type: "function" },
            { description: "写入文件", name: "write", parameters: { type: "object", properties: { path: { type: "string" } } }, type: "function" },
        ],
        records: [],
    });
    assert.equal(a.prefixKey, b.prefixKey);
    assert.deepEqual(a.summary.toolNames, ["read", "write"]);
    assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
    const changed = prefixFingerprint({ instructions: "[2026-12-04T00:00:00Z]\n系统规则", tools: sortTools(TOOLS) });
    assert.notEqual(changed, a.prefixKey);
    assert.throws(() => sortTools([{ name: "read" }, { name: "read" }]), /重复/);
});

test("三分账投影：信封元数据与 UI 字段零泄漏，供应商 reasoning 原样保留", () => {
    const userRec = createRecord({
        kind: "user", origin: "prompt", turn: 1, runId: "run-1",
        items: [{ role: "user", content: "检查 math.js", runId: "leak", sequence: 9, approvalId: "a1", durationMs: 12 }],
    });
    const assistantRec = createRecord({
        kind: "assistant", turn: 1, runId: "run-1",
        items: [
            { type: "reasoning", id: "rs_1", encrypted_content: "opaque-token", summary: [] },
            { type: "function_call", call_id: "c1", name: "read", arguments: "{\"path\":\"src/math.js\"}" },
        ],
    });
    const toolRec = createRecord({
        kind: "tool", turn: 1, runId: "run-1",
        items: [{ type: "function_call_output", call_id: "c1", output: "{\"content\":\"return a - b;\"}" }],
    });
    const request = assembleRequest({ instructions: "规则", tools: TOOLS, records: [userRec, assistantRec, toolRec] });
    assert.equal(request.summary.localFields, 0);
    assert.equal(request.summary.strippedFields, 4);
    assert.equal(scanLocalFields(request.input).length, 0);
    assert.deepEqual(request.input[0], { role: "user", content: "检查 math.js" });
    assert.equal(request.input[1].encrypted_content, "opaque-token");
    const projected = projectRecords([userRec, assistantRec, toolRec]);
    assert.deepEqual(projected.byKind, { user: 1, assistant: 1, tool: 1 });
});

test("usage 归一化：兼容 cached_tokens 与 prompt_cache_hit_tokens，缺失记 null 不补 0", () => {
    const u1 = normalizeUsage({ input_tokens: 1020, output_tokens: 80, total_tokens: 1100, input_tokens_details: { cached_tokens: 896 } });
    assert.equal(u1.inputTokens, 1020);
    assert.equal(u1.cachedTokens, 896);
    const u2 = normalizeUsage({ input_tokens: 500, output_tokens: 40, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 500 });
    assert.equal(u2.cachedTokens, 0);
    assert.equal(u2.totalTokens, null);
    const empty = normalizeUsage(undefined);
    assert.equal(empty.inputTokens, null);
    assert.equal(empty.cachedTokens, null);
    const totals = sumUsage([u1, empty]);
    assert.equal(totals.inputTokens, 1020);
    assert.equal(totals.cachedTokens, 896);
    assert.equal(totals.missing.cachedTokens, 1);
    assert.equal(hasMissingUsage(totals), true);
});

test("会话账本与 /context、/usage 透视：跟踪跨轮累计与前缀变动", async () => {
    let dynamicPrefix = false;
    let callCount = 0;
    const client = {
        responses: {
            create: async () => {
                callCount++;
                const usage = callCount === 1
                    ? { input_tokens: 920, output_tokens: 60, total_tokens: 980, input_tokens_details: { cached_tokens: 0 } }
                    : callCount === 2
                        ? { input_tokens: 990, output_tokens: 75, total_tokens: 1065, input_tokens_details: { cached_tokens: 896 } }
                        : { input_tokens: 1050, output_tokens: 50, total_tokens: 1100 };
                const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `第 ${callCount} 次回答` }] }];
                return (async function* () {
                    yield { type: "response.output_item.added", output_index: 0, item: output[0] };
                    yield { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: `第 ${callCount} 次回答` };
                    yield { type: "response.completed", response: { status: "completed", output, usage } };
                })();
            },
        },
    };
    const events = [];
    const session = createAgentSession({
        executor: { executeToolCalls: async () => [] },
        runTurn: createResponsesTurn({
            client, model: "deepseek-v4-flash", workspaceRoot: "/demo", tools: TOOLS, stream: true,
            instructions: () => dynamicPrefix ? "[ts=now]\n规则" : "规则",
        }),
        onEvent: (event) => events.push(event),
    });
    const controller = createAgentController(session);
    controller.dispatch({ type: "prompt", content: "第一问" });
    await controller.wait();
    controller.dispatch({ type: "prompt", content: "第二问" });
    await controller.wait();
    dynamicPrefix = true;
    controller.dispatch({ type: "prompt", content: "第三问（改了前缀且无 cached_tokens）" });
    await controller.wait();

    const usageEvents = events.filter((e) => e.type === "usage");
    assert.equal(usageEvents.length, 3);
    assert.equal(usageEvents[0].usage.cachedTokens, 0);
    assert.equal(usageEvents[1].usage.cachedTokens, 896);
    assert.equal(usageEvents[2].usage.cachedTokens, null);
    assert.equal(usageEvents[0].prefixKey, usageEvents[1].prefixKey);
    assert.equal(usageEvents[0].prefixChanged, false);
    assert.equal(usageEvents[1].prefixChanged, false);
    assert.notEqual(usageEvents[2].prefixKey, usageEvents[1].prefixKey);
    assert.equal(usageEvents[2].prefixChanged, true);

    const ctx = controller.dispatch({ type: "context" }).context;
    assert.equal(ctx.localFields.length, 0);
    assert.equal(ctx.records.length, 6);
    assert.deepEqual(ctx.prefixHistory.map((p) => ({ turn: p.turn, changed: p.changed })), [
        { turn: 1, changed: false },
        { turn: 2, changed: false },
        { turn: 3, changed: true },
    ]);
    const ctxText = contextPanel(ctx).lines.join("\n");
    assert.match(ctxText, /本地字段泄漏\s+0/);
    assert.match(ctxText, /前缀历史\s+第 1 轮 .* · 第 2 轮 .* · 第 3 轮 .*（改变）/);

    const usg = controller.dispatch({ type: "usage" }).usage;
    assert.equal(usg.turns.length, 3);
    assert.deepEqual(usg.prefixes.map((p) => ({ turn: p.turn, changed: p.changed })), [
        { turn: 1, changed: false },
        { turn: 2, changed: false },
        { turn: 3, changed: true },
    ]);
    assert.equal(usg.totals.inputTokens, 920 + 990 + 1050);
    assert.equal(usg.totals.cachedTokens, 896);
    assert.equal(usg.totals.missing.cachedTokens, 1);
    const usgText = usagePanel(usg).lines.join("\n");
    assert.match(usgText, /cache unknown/);
    assert.match(usgText, /前缀\s+第 3 轮 .* · 改变/);
});

test("状态栏 Token 账本：缺失显示 ?，窄屏按优先级折叠不溢出", () => {
    const theme = createTheme({ level: 3 });
    assert.equal(usageText({ inputTokens: 1186, cachedTokens: 1024, outputTokens: 199 }), "in 1.2k · cache 1.0k · out 199");
    assert.equal(usageText({ inputTokens: 200, cachedTokens: null, outputTokens: 30 }), "in 200 · cache ? · out 30");
    const snapshot = {
        phase: "done", outcome: "completed", characters: 680, queued: 1,
        usage: { inputTokens: 1186, cachedTokens: 896, outputTokens: 140 },
    };
    for (const width of [20, 40, 80]) {
        const line = statusLine({ theme, snapshot, elapsedMs: 3000, frame: 0, width });
        assert.ok(visibleWidth(line) <= width, `width=${width}`);
    }
    assert.match(stripTerminalSequences(statusLine({ theme, snapshot, elapsedMs: 3000, frame: 0, width: 80 })), /cache 896/);
});

test("TUI 懒人快捷键：y/n 映射队首审批、n! 批量拒绝、运行中 Tab 切换排队与插话", () => {
    assert.equal(toggleSendMode("follow_up"), "steer");
    assert.equal(toggleSendMode("steer"), "follow_up");
    assert.deepEqual(parseTerminalCommand("/context"), { type: "context" });
    assert.deepEqual(parseTerminalCommand("/usage"), { type: "usage" });

    const pending = [{ approvalId: "a1", name: "edit" }, { approvalId: "a2", name: "bash" }];
    assert.deepEqual(shortcutCommands("y", { pending, running: true }), ["/approve a1 y"]);
    assert.deepEqual(shortcutCommands("N", { pending, running: true }), ["/approve a1 n"]);
    assert.deepEqual(shortcutCommands("n!", { pending, running: true }), ["/approve a1 n", "/approve a2 n"]);
    assert.deepEqual(shortcutCommands("先别改了", { pending, running: true, mode: "steer" }), ["/steer 先别改了"]);
    assert.deepEqual(shortcutCommands("做完补测试", { pending: [], running: true, mode: "follow_up" }), ["/follow 做完补测试"]);
    assert.deepEqual(shortcutCommands("/steer 显式命令优先", { pending, running: true, mode: "follow_up" }), ["/steer 显式命令优先"]);

    // 真实 TUI Tab 监听验证：空闲不切换，运行中切换提示符。
    const tabs = [];
    const terminal = {
        columns: 80, rows: 24, isTTY: true, kittyProtocolActive: false,
        start(input) { this.input = input; }, stop() {}, write() {},
        hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {},
        moveBy() {}, setTitle() {}, setProgress() {}, async drainInput() {},
    };
    const view = createTerminalView({
        terminal, theme: createTheme({ level: 3 }),
        onLine() {}, onInterrupt() {}, onTab: (mode) => tabs.push(mode),
    });
    try {
        view.start();
        terminal.input("\t");
        assert.equal(view.sendMode, "follow_up");
        view.onEvent({ type: "agent_start" });
        view.onEvent({ type: "turn_start" });
        assert.match(stripTerminalSequences(view.tui.render(80).join("\n")), /排队 ⇥切插话/);
        terminal.input("\t");
        assert.equal(view.sendMode, "steer");
        assert.deepEqual(tabs, ["steer"]);
        assert.match(stripTerminalSequences(view.tui.render(80).join("\n")), /插话 ⇥切排队/);
    } finally {
        view.stop();
    }
});
