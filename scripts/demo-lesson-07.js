// lesson-07 演示：请求账本、消息三分账与 KV 缓存观测。
// 默认离线固定流：验证装配规则、字段隔离、usage 归一化与两种前缀变化。
// --live 用真实 DeepSeek Responses API 跑两组对照（消耗用量，输入由脚本注入）：
//   A. 稳定前缀连续追加：prefixKey 不变，观察真实 usage 与缓存命中
//   B. instructions 头部注入动态时间戳：prefixKey 改变，观察缓存命中变化
// 所有测试材料都是公开/合成内容，不读取私人数据；轨迹脱敏后写 docs/lesson-07/。
import "dotenv/config";
import OpenAI from "openai";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCodingToolRegistry } from "../src/runtime/coding-tools.js";
import { createResponsesTurn } from "../src/runtime/responses-turn.js";
import { assembleRequest, createRecord, projectRecords } from "../src/runtime/context.js";
import { normalizeUsage } from "../src/runtime/usage.js";
import { createAgentSession } from "../src/runtime/session.js";
import { createAgentController } from "../src/runtime/agent-controller.js";
import { createPublicEvents } from "../src/ui/public-events.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
const live = process.argv.includes("--live");
const baseURL = process.env.OPENAI_BASE_URL || "https://api.deepseek.com";
if (live && new URL(baseURL).origin !== "https://api.deepseek.com") throw new Error("只允许 DeepSeek 官方入口");
const model = process.env.MODEL_NAME || "deepseek-v4-flash";

const records = [];
const safe = createPublicEvents({ secrets: [process.env.OPENAI_API_KEY, process.env.AMAP_API_KEY], onEvent(event) {
    const line = JSON.stringify(event);
    records.push(line);
    console.log(line);
} });
const log = (event) => safe.emit(event);

const TOOLS = [
    { type: "function", name: "read", description: "读取工作区内的文本文件。", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } },
    { type: "function", name: "bash", description: "在工作区执行命令。", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false } },
];
const INSTRUCTIONS = [
    "你是 Coding Agent，可以读取、创建、精确修改文件，并运行命令验证结果。",
    "修改前先读取，修改后用真实测试验证。只依据实际工具结果报告。",
].join("\n");
const user = (text) => ({ role: "user", content: text });

function offlineChecks() {
    // 1. 同样内容哪怕属性书写顺序不同，prefixKey 也必须一致；追加记录不改变前缀。
    const first = assembleRequest({ instructions: INSTRUCTIONS, tools: TOOLS,
        records: [createRecord({ kind: "user", origin: "prompt", turn: 1, runId: "run-a", items: [user("读一下 src/math.js")] })] });
    const reordered = assembleRequest({ instructions: INSTRUCTIONS, tools: [...TOOLS].reverse(),
        records: [createRecord({ kind: "user", origin: "prompt", turn: 1, runId: "run-b", items: [user("读一下 src/math.js")] })] });
    assert.equal(first.prefixKey, reordered.prefixKey, "工具注册顺序不应改变稳定前缀");
    const appended = assembleRequest({ instructions: INSTRUCTIONS, tools: TOOLS, records: [
        createRecord({ kind: "user", origin: "prompt", turn: 1, runId: "run-a", items: [user("读一下 src/math.js")] }),
        createRecord({ kind: "assistant", turn: 1, runId: "run-a", items: [{ type: "reasoning", id: "r1", content: [] }, { type: "function_call", name: "read", arguments: "{}", call_id: "c1" }] }),
        createRecord({ kind: "tool", turn: 1, runId: "run-a", items: [{ type: "function_call_output", call_id: "c1", output: "{}" }] }),
    ] });
    assert.equal(appended.prefixKey, first.prefixKey, "追加历史不应改变稳定前缀");
    assert.equal(appended.input.length, 4);

    // 2. 动态时间戳注入 instructions 头部：前缀立即改变。
    const stamped = assembleRequest({ instructions: `[${new Date().toISOString()}]\n${INSTRUCTIONS}`, tools: TOOLS,
        records: [createRecord({ kind: "user", origin: "prompt", turn: 1, runId: "run-a", items: [user("读一下 src/math.js")] })] });
    assert.notEqual(stamped.prefixKey, first.prefixKey, "动态前缀必须改变 prefixKey");

    // 3. 本地/UI 字段绝不进入请求；信封元数据本来就不在 Items 里。
    const dirty = [{ role: "user", content: "hi", runId: "run-x", sequence: 7, approvalId: "a1", durationMs: 3, recordId: "r-x", createdAt: "2026-12-04T00:00:00.000Z", kind: "user" }];
    const cleaned = assembleRequest({ instructions: INSTRUCTIONS, tools: TOOLS, records: [{ kind: "user", items: dirty }] });
    assert.deepEqual(cleaned.input, [{ role: "user", content: "hi" }]);
    assert.equal(cleaned.summary.localFields, 0);
    const projected = projectRecords([createRecord({ kind: "user", origin: "prompt", turn: 1, runId: "run-x", items: dirty })]);
    assert.deepEqual(projected.input, [{ role: "user", content: "hi" }]);

    // 4. usage 归一化：缺失字段是 null，不是 0；两种缓存字段都认。
    const responses = normalizeUsage({ input_tokens: 1186, output_tokens: 199, total_tokens: 1385, input_tokens_details: { cached_tokens: 1024 } });
    assert.equal(responses.cachedTokens, 1024);
    assert.equal(responses.inputTokens, 1186);
    const deepseek = normalizeUsage({ prompt_cache_hit_tokens: 896, prompt_cache_miss_tokens: 290, input_tokens: 1186, output_tokens: 199, total_tokens: 1385 });
    assert.equal(deepseek.cachedTokens, 896);
    assert.equal(deepseek.raw.prompt_cache_miss_tokens, 290);
    const missing = normalizeUsage(undefined);
    assert.equal(missing.inputTokens, null);
    assert.equal(missing.cachedTokens, null);
    assert.notEqual(missing.cachedTokens, 0);
    assert.equal(normalizeUsage({ input_tokens: 3 }).cachedTokens, null);

    log({ type: "verification", scenario: "offline-rules", prefixStable: first.prefixKey,
        prefixChanged: stamped.prefixKey, inputItems: appended.input.length, localFields: 0,
        cacheBothShapes: [responses.cachedTokens, deepseek.cachedTokens], missingIsNull: missing.cachedTokens });
    return { prefixKey: first.prefixKey };
}

// 离线固定流：两轮回答 + usage。第二轮模拟缓存命中，第三轮模拟注入时间戳后的未命中。
function fixtureClient() {
    const snapshots = [];
    let request = 0;
    return {
        snapshots,
        responses: { create: async (body, options) => {
            const usageShape = request === 0
                ? { input_tokens: 1186, output_tokens: 199, total_tokens: 1385, input_tokens_details: { cached_tokens: 1024 } }
                : { prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1360, input_tokens: 1360, output_tokens: 120, total_tokens: 1480 };
            request++;
            snapshots.push({ instructionsChars: body.instructions.length, prefixBody: body.instructions.slice(0, 24), input: structuredClone(body.input) });
            const text = request === 1 ? "我读了 src/math.js：函数名说加法，实现却在减。" : "再补充一次：缓存应该在同一前缀下稳定命中。";
            const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }];
            return (async function* () {
                for (const [index, item] of output.entries()) {
                    yield { type: "response.output_item.added", output_index: index, item };
                    options.signal.throwIfAborted();
                    yield { type: "response.output_text.delta", output_index: index, content_index: 0, delta: text };
                }
                yield { type: "response.completed", response: { status: "completed", output, usage: usageShape } };
            })();
        } },
    };
}

async function fixtureScenario() {
    const client = fixtureClient();
    const events = [];
    const session = createAgentSession({
        executor: { executeToolCalls: async () => [] },
        runTurn: createResponsesTurn({ client, model: "fixture", workspaceRoot: repo, tools: TOOLS, stream: true }),
        onEvent(event) { events.push(event); log(event); },
    });
    const controller = createAgentController(session);
    controller.dispatch({ type: "prompt", content: "只读 src/math.js，用一句话说明问题。" });
    const first = await controller.wait();
    controller.dispatch({ type: "prompt", content: "再补一句缓存命中的观察。" });
    const second = await controller.wait();
    assert.equal(first.status, "completed");
    assert.equal(second.status, "completed");
    const usages = events.filter((event) => event.type === "usage");
    assert.equal(usages.length, 2);
    assert.equal(usages[0].usage.cachedTokens, 1024);
    assert.equal(usages[1].usage.cachedTokens, 0, "固定流第二轮显式返回 0 时就是 0");
    assert.equal(usages[0].prefixChanged, false);
    assert.equal(usages[1].prefixChanged, false);
    // 第二轮请求确实带着第一轮的完整记录，且没有任何本地字段。
    assert.equal(client.snapshots.length, 2);
    assert.equal(client.snapshots[1].input.length, 3);
    const inspected = session.inspectContext();
    assert.equal(inspected.localFields.length, 0);
    assert.equal(inspected.records.length, 4); // 两轮各一条用户、一条模型，无空工具记录
    // /usage 默认看整段会话：两轮合计，第二次运行也有自己的 totals。
    const summary = session.usageSummary();
    assert.equal(summary.totals.inputTokens, 1186 + 1360);
    assert.equal(summary.totals.cachedTokens, 1024);
    assert.equal(summary.turns.length, 2);
    assert.equal(usages[1].totals.inputTokens, 1360, "usage 事件的 totals 只算本次运行");
    log({ type: "verification", scenario: "offline-stream", turns: 2, prefixKey: inspected.prefixKey,
        cache: usages.map((event) => event.usage.cachedTokens), filesystemTouched: false });
    return { prefixKey: inspected.prefixKey };
}

// 真实 DeepSeek 两组对照：带上真实四工具定义与系统规则，使前缀达到服务端缓存单元阈值。
// 输入全部是合成文本；只问不执行写操作，不触碰任何演示文件。
async function liveScenario() {
    const client = new OpenAI({ baseURL, timeout: 90_000, maxRetries: 0 });
    const codingTools = createCodingToolRegistry().definitions();
    const baseInstructions = [
        "你是 Coding Agent，可以读取、创建、精确修改文件，并运行命令验证结果。",
        "文件工具只能访问指定工作区；bash 的 cwd 限制不是安全沙箱。",
        "修改前先读取，修改后用真实测试验证。write、edit、bash 需要逐次审批。",
        "TOOL_DENIED 表示拒绝，不要重试或换工具绕过。STEERING_SKIPPED 表示调用未开始，请按随后用户的新要求重新判断。",
        "CANCELLED 表示取消，已发生的副作用不会回滚。当前为只读问答模式：遇到不要求调用工具的问题，直接用简短中文回答，不要调用任何工具。",
    ].join("\n");
    const tags = { A: "synthetic-cache-probe-a", B: "synthetic-cache-probe-b" };
    let tick = 0;
    async function runGroup(label, { dynamic }) {
        const events = [];
        const session = createAgentSession({
            executor: { executeToolCalls: async () => [] },
            runTurn: createResponsesTurn({ client, model, workspaceRoot: "/workspace/demo-project", tools: codingTools,
                // 动态组每轮在最前面注入不断变化的本地时间戳与序号；稳定组始终保持同一串。
                instructions: () => dynamic
                    ? `[当前时间 ${new Date(Date.now() + (++tick) * 1000).toISOString()} · 请求 #${tick}]\n${baseInstructions}`
                    : baseInstructions,
                stream: true }),
            onEvent(event) { events.push(event); log({ ...event, group: label }); },
        });
        const controller = createAgentController(session);
        const prompts = [
            `不调用任何工具。请记住合成实验代号 ${tags[label]}，并用一句话复述它的编号。`,
            `不调用任何工具。基于上一轮记录，回答 ${tags[label]} 是第几组合成探测（只答一句话）。`,
            `不调用任何工具。用一句话总结刚才两轮提到的实验代号 ${tags[label]}。`,
        ];
        for (const [index, text] of prompts.entries()) {
            controller.dispatch({ type: "prompt", content: text });
            const result = await controller.wait();
            assert.equal(result.status, "completed", `${label} 第 ${index + 1} 轮失败：${result.error}`);
        }
        const usages = events.filter((event) => event.type === "usage");
        const prefixKeys = usages.map((event) => event.prefixKey);
        const summary = session.usageSummary();
        log({ type: "verification", scenario: `live-${label}`, dynamic, prefixKeys,
            prefixesUnique: new Set(prefixKeys).size, turns: usages.length,
            usage: usages.map((event) => event.usage), totals: summary.totals });
        return { label, dynamic, prefixKeys, usages: usages.map((event) => event.usage), totals: summary.totals };
    }
    const stable = await runGroup("A", { dynamic: false });
    const broken = await runGroup("B", { dynamic: true });
    // 稳定组的三轮前缀应完全一致；动态组每轮都该变。
    assert.equal(new Set(stable.prefixKeys).size, 1, "稳定组的 prefixKey 必须保持一致");
    assert.equal(new Set(broken.prefixKeys).size, broken.prefixKeys.length, "动态组每轮 prefixKey 都必须变化");
    return { stable, broken };
}

const startedAt = new Date().toISOString();
try {
    log({ type: "scenario_start", scenario: live ? "live" : "fixture", provider: live ? "DeepSeek" : "fixture",
        inputSource: "scripted", timestamp: startedAt, model });
    if (live) await liveScenario();
    else { offlineChecks(); await fixtureScenario(); }
} catch (error) {
    log({ type: "verification_failed", message: error.message });
    process.exitCode = 1;
} finally {
    const directory = path.join(repo, "docs/lesson-07");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, live ? "trace-live.jsonl" : "trace-fixture.jsonl"), `${records.join("\n")}\n`);
}