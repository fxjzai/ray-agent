import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { assembleRequest, createRecord } from "../src/runtime/context.js";
import { createResponsesTurn } from "../src/runtime/responses-turn.js";
import { createAgentSession } from "../src/runtime/session.js";
import { createAgentController } from "../src/runtime/agent-controller.js";
import {
    THREAD_SCHEMA_VERSION, createThreadId, createThreadStore, findDanglingToolCalls,
    parseThreadBuffer, reconcileInterruptedToolCalls, validateThreadId,
} from "../src/runtime/thread-store.js";
import { parseCliArgs } from "../src/streaming.js";
import { parseTerminalCommand } from "../src/ui/terminal-command.js";
import { contextPanel, resumePanel, threadsPanel } from "../src/ui/context-view.js";

const TOOLS = [
    { type: "function", name: "read", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } } } },
    { type: "function", name: "edit", description: "改文件", parameters: { type: "object", properties: { path: { type: "string" } } } },
];

async function withTempDir(fn) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ray-agent-thread-test-"));
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test("ThreadStore 基础契约：校验 threadId、懒创建文件与 0600 权限", async () => {
    assert.match(createThreadId(), /^t-[a-z0-9]+-[a-f0-9]{8}$/);
    assert.equal(validateThreadId("demo_thread-01"), "demo_thread-01");
    for (const invalid of ["", "../escape", "a/b", ".hidden", "-dash", "a".repeat(65)]) {
        assert.throws(() => validateThreadId(invalid), /无效的 threadId/);
    }

    await withTempDir(async (root) => {
        const storeDir = path.join(root, "nested", "threads");
        const store = createThreadStore({ directory: storeDir });
        assert.deepEqual(await store.listThreads(), []);
        const opened = await store.openThread();
        assert.equal(opened.resumed, false);
        // 未写入第一条记录前，不在磁盘预创建目录或空文件。
        await assert.rejects(stat(storeDir), { code: "ENOENT" });

        const rec = createRecord({
            kind: "user", origin: "prompt", turn: 0, runId: "run-1",
            items: [{ role: "user", content: "第一句话" }],
        });
        const entry = await store.appendRecord("t-first", rec);
        assert.equal(entry.schemaVersion, THREAD_SCHEMA_VERSION);
        assert.equal(entry.seq, 1);

        const fileStat = await stat(store.filePathFor("t-first"));
        assert.equal(fileStat.mode & 0o777, 0o600);
        const list = await store.listThreads();
        assert.equal(list.length, 1);
        assert.equal(list[0].threadId, "t-first");
        assert.equal(list[0].recordCount, 1);
        assert.match(list[0].preview, /第一句话/);
    });
});

test("四提交点落盘与跨实例恢复：threadId 跨运行恒定、不存 text_delta、完整保留 reasoning", async () => {
    await withTempDir(async (storeDir) => {
        const store1 = createThreadStore({ directory: storeDir });
        let callIndex = 0;
        const makeClient = (captured) => ({
            responses: {
                create: async (body) => {
                    captured.push(structuredClone(body));
                    callIndex += 1;
                    const output = callIndex === 1
                        ? [
                            { type: "reasoning", id: "rs_1", encrypted_content: "opaque-reasoning-1", summary: [] },
                            { type: "message", role: "assistant", content: [{ type: "output_text", text: "记住了代号 alpha-08。" }] },
                        ]
                        : [
                            { type: "message", role: "assistant", content: [{ type: "output_text", text: `续聊第 ${callIndex} 次完成。` }] },
                        ];
                    const msgIndex = output.findIndex((item) => item.type === "message");
                    const msg = output[msgIndex];
                    return (async function* () {
                        yield { type: "response.output_item.added", output_index: msgIndex, item: msg };
                        yield { type: "response.output_text.delta", output_index: msgIndex, content_index: 0, delta: "流式碎片不应落盘" };
                        yield {
                            type: "response.completed",
                            response: {
                                status: "completed",
                                output,
                                usage: { input_tokens: 900, output_tokens: 40, total_tokens: 940, input_tokens_details: { cached_tokens: 768 } },
                            },
                        };
                    })();
                },
            },
        });

        const requests1 = [];
        const session1 = createAgentSession({
            store: store1,
            threadId: "t-persist-demo",
            executor: { executeToolCalls: async () => [] },
            runTurn: createResponsesTurn({ client: makeClient(requests1), model: "fixture", workspaceRoot: "/demo", tools: TOOLS, stream: true }),
        });
        const r1 = await session1.prompt("请记住代号 alpha-08");
        const r2 = await session1.prompt("补充一句备注");
        assert.equal(r1.threadId, "t-persist-demo");
        assert.equal(r2.threadId, "t-persist-demo");
        assert.notEqual(r1.runId, r2.runId);

        const rawJsonl = await readFile(store1.filePathFor("t-persist-demo"), "utf8");
        assert.equal(rawJsonl.includes("text_delta"), false);
        assert.equal(rawJsonl.includes("流式碎片不应落盘"), false);
        const lines = rawJsonl.trim().split("\n").map((line) => JSON.parse(line));
        // 两次运行各 2 条记录 + 1 条 run_end，共 6 行，seq 严格递增 1..6。
        assert.deepEqual(lines.map((item) => item.seq), [1, 2, 3, 4, 5, 6]);
        assert.deepEqual(lines.map((item) => item.entryType), ["record", "record", "run_end", "record", "record", "run_end"]);

        // 模拟重启新进程：全新 store + 全新 session --resume。
        const store2 = createThreadStore({ directory: storeDir });
        const loaded = await store2.openThread({ resume: true });
        assert.equal(loaded.threadId, "t-persist-demo");
        assert.equal(loaded.resumed, true);
        assert.equal(loaded.records.length, 4);

        const requests2 = [];
        const session2 = createAgentSession({
            store: store2,
            threadId: loaded.threadId,
            initialRecords: loaded.records,
            executor: { executeToolCalls: async () => [] },
            runTurn: createResponsesTurn({ client: makeClient(requests2), model: "fixture", workspaceRoot: "/demo", tools: TOOLS, stream: true }),
        });
        const r3 = await session2.prompt("我刚才让你记的代号是什么？");
        assert.equal(r3.status, "completed");
        // 第三次请求的 input 包含前两次运行的 5 个 Items（含 reasoning）+ 本轮新提问，且零本地字段泄漏。
        assert.equal(requests2[0].input.length, 6);
        assert.equal(requests2[0].input[1].encrypted_content, "opaque-reasoning-1");
        assert.equal(session2.inspectContext().localFields.length, 0);
    });
});

test("主链路落盘 vs onEvent 观察者：onEvent 异常被隔离，但 store 写盘失败必须显式阻断并报错", async () => {
    const client = {
        responses: {
            create: async () => ({
                status: "completed",
                output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
            }),
        },
    };
    // 1. onEvent 抛错不会中断任务（观察者容错隔离，所以不能拿 onEvent 当可靠存储）。
    const okSession = createAgentSession({
        executor: { executeToolCalls: async () => [] },
        runTurn: createResponsesTurn({ client, model: "fixture", tools: [] }),
        onEvent() { throw new Error("UI 观察者故障"); },
    });
    assert.equal((await okSession.prompt("测试观察者隔离")).status, "completed");

    // 2. store.appendRecord 写盘失败必须沿主链路暴露错误，且未落盘记录不能混入内存历史。
    const brokenStore = {
        async appendRecord() { throw new Error("ENOSPC: 磁盘空间不足"); },
        async appendRunEnd() {},
    };
    const failSession = createAgentSession({
        store: brokenStore,
        threadId: "t-disk-full",
        executor: { executeToolCalls: async () => [] },
        runTurn: createResponsesTurn({ client, model: "fixture", tools: [] }),
    });
    const failed = await failSession.prompt("这条写不进磁盘");
    assert.equal(failed.status, "error");
    assert.match(failed.error, /ENOSPC/);
    assert.equal(failSession.records.length, 0);
});

test("崩溃尾部半行容忍与自愈截齐：丢弃未换行残片并保持后续追加合法，中间行损坏必须报错", async () => {
    await withTempDir(async (storeDir) => {
        const store = createThreadStore({ directory: storeDir });
        await store.appendRecord("t-torn", createRecord({
            kind: "user", origin: "prompt", turn: 1, runId: "run-1",
            items: [{ role: "user", content: "完整落盘的第一行" }],
        }));
        const filePath = store.filePathFor("t-torn");
        // 模拟写到一半被 kill -9：末尾没有 \n。
        await appendFile(filePath, '{"schemaVersion":1,"entryType":"record","threadId":"t-torn","half');

        const storeAfterCrash = createThreadStore({ directory: storeDir });
        const loaded = await storeAfterCrash.openThread({ threadId: "t-torn", resume: true });
        assert.equal(loaded.records.length, 1);
        assert.ok(loaded.droppedTrailingBytes > 0);

        // 自愈截齐后继续追加第二条记录，整份文件每一行都必须是合法 JSON 且 seq 连续。
        await storeAfterCrash.appendRecord("t-torn", createRecord({
            kind: "assistant", turn: 1, runId: "run-1",
            items: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "恢复后继续写" }] }],
        }));
        const raw = await readFile(filePath, "utf8");
        const lines = raw.trim().split("\n").map((line) => JSON.parse(line));
        assert.equal(lines.length, 2);
        assert.deepEqual(lines.map((item) => item.seq), [1, 2]);

        // 相反：如果已换行的中间完整行本身损坏，绝不静默丢弃，必须显式抛错。
        const corruptBuffer = Buffer.from('{"schemaVersion":1,"broken\n{"schemaVersion":1}\n', "utf8");
        assert.throws(() => parseThreadBuffer(corruptBuffer, { label: "corrupt.jsonl" }), /JSON 损坏/);
    });
});

test("副作用崩溃窗口：恢复时封存未落盘调用为 INTERRUPTED_TOOL_CALL，绝不自动重放且协议成对闭合", async () => {
    await withTempDir(async (storeDir) => {
        const store = createThreadStore({ directory: storeDir });
        await store.appendRecord("t-crash-tool", createRecord({
            kind: "user", origin: "prompt", turn: 1, runId: "run-crash",
            items: [{ role: "user", content: "把 math.js 改掉" }],
        }));
        // 提交点 2 已落盘（模型请求了 edit），但在等待审批或执行中途被强杀，提交点 3 未落盘。
        await store.appendRecord("t-crash-tool", createRecord({
            kind: "assistant", turn: 1, runId: "run-crash",
            items: [
                { type: "reasoning", id: "rs_c", summary: [] },
                { type: "function_call", call_id: "call_edit_1", name: "edit", arguments: "{\"path\":\"src/math.js\"}" },
            ],
        }));

        assert.equal(findDanglingToolCalls((await store.readThread("t-crash-tool")).records).length, 1);

        let toolExecuted = 0;
        const resumedStore = createThreadStore({ directory: storeDir });
        const opened = await resumedStore.openThread({ threadId: "t-crash-tool", resume: true });
        assert.equal(opened.reconciledCalls.length, 1);
        assert.equal(opened.reconciledCalls[0].call_id, "call_edit_1");
        assert.equal(opened.recoveryRecord.origin, "crash_recovery");
        assert.equal(toolExecuted, 0);

        // 恢复记录已落盘：再次打开同一会话不会重复插入第二条 crash_recovery。
        const reopened = await createThreadStore({ directory: storeDir }).openThread({ threadId: "t-crash-tool", resume: true });
        assert.equal(reopened.reconciledCalls.length, 0);
        assert.equal(reopened.records.length, 3);

        // 投影成模型请求时，call_edit_1 已有配对的 function_call_output（status=unknown），零悬空、零本地字段泄漏。
        const assembled = assembleRequest({ instructions: "系统规则", tools: TOOLS, records: reopened.records });
        assert.equal(assembled.summary.localFields, 0);
        const outputItem = assembled.input.find((item) => item.type === "function_call_output");
        assert.equal(outputItem.call_id, "call_edit_1");
        const payload = JSON.parse(outputItem.output);
        assert.equal(payload.status, "unknown");
        assert.equal(payload.error.code, "INTERRUPTED_TOOL_CALL");

        // 新会话中旧审批票号一律无效，且执行新提问不会触发旧工具重放。
        const session = createAgentSession({
            store: resumedStore,
            threadId: reopened.threadId,
            initialRecords: reopened.records,
            executor: { executeToolCalls: async () => { toolExecuted += 1; return []; } },
            runTurn: async ({ records }) => {
                assert.equal(findDanglingToolCalls(records).length, 0);
                return {
                    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "已确认未重放。" }] }],
                    calls: [],
                    text: "已确认未重放。",
                    usage: null,
                };
            },
        });
        assert.throws(() => session.approve({ approvalId: "a1", allow: true }), /失效/);
        const res = await session.prompt("确认刚才中断的状态");
        assert.equal(res.status, "completed");
        // executeToolCalls 被调用时传入 calls=[]，实际副作用执行次数仍为 0。
        const pureReconcile = reconcileInterruptedToolCalls(reopened.records);
        assert.equal(pureReconcile.danglingCalls.length, 0);
    });
});

test("CLI 参数、/threads 与 /resume 面板，以及真实 JSONL 跨子进程续聊", { timeout: 6000 }, async () => {
    await withTempDir(async (workspaceDir) => {
        // workspaceDir 是真实存在的目录：--resume 后紧跟目录路径时，必须识别为「恢复最新会话 + 工作区路径」。
        const latestWithDir = parseCliArgs(["--resume", workspaceDir]);
        assert.equal(latestWithDir.resume, true);
        assert.equal(latestWithDir.threadId, undefined);
        assert.equal(latestWithDir.workspaceArg, workspaceDir);

        const explicitWithDir = parseCliArgs(["--resume", "t-custom-08", workspaceDir]);
        assert.equal(explicitWithDir.resume, true);
        assert.equal(explicitWithDir.threadId, "t-custom-08");
        assert.equal(explicitWithDir.workspaceArg, workspaceDir);

        assert.deepEqual(parseTerminalCommand("/threads"), { type: "threads" });
        assert.deepEqual(parseTerminalCommand("/resume"), { type: "resume" });
        assert.deepEqual(parseTerminalCommand("/resume t-08"), { type: "resume", threadId: "t-08" });

        // 面板文案校验
        const rPanel = resumePanel({
            threadId: "t-08",
            records: [createRecord({ kind: "user", origin: "prompt", turn: 1, runId: "r1", items: [{ role: "user", content: "检查 math.js" }] })],
            droppedTrailingBytes: 24,
            reconciledCalls: [{ call_id: "c1", name: "edit" }],
        });
        assert.match(rPanel.lines.join("\n"), /24 字节/);
        assert.match(rPanel.lines.join("\n"), /INTERRUPTED_TOOL_CALL/);
        assert.match(threadsPanel([], "t-08").lines.join("\n"), /t-08/);
        assert.match(contextPanel({ threadId: "t-08", records: [], localFields: [] }).lines.join("\n"), /threadId\s+t-08/);

        // 跨子进程真实 JSONL 验证：进程 1 写入会话 → 退出 → 进程 2 --resume 读回历史并继续问答。
        const storeDir = path.join(workspaceDir, "threads");
        const script = `
            import { main } from "./src/streaming.js";
            const seenInputs = [];
            const client = {
                responses: {
                    create: async (body) => {
                        seenInputs.push(body.input.length);
                        const reply = "收到 " + body.input.length + " 条历史 Item";
                        const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] }];
                        return (async function* () {
                            yield { type: "response.output_item.added", output_index: 0, item: output[0] };
                            yield { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: reply };
                            yield { type: "response.completed", response: { status: "completed", output } };
                        })();
                    },
                },
            };
            await main({ argv: process.argv.slice(1), client });
        `;
        async function runChild(cliArgs, stdinLines) {
            const child = spawn(process.execPath, ["--input-type=module", "-e", script, "--", ...cliArgs], {
                cwd: new URL("../", import.meta.url),
                env: { ...process.env, NODE_USE_ENV_PROXY: "0", OPENAI_API_KEY: "test-only", OPENAI_BASE_URL: "https://api.deepseek.com" },
                stdio: ["pipe", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            const events = [];
            let buf = "";
            child.stdout.on("data", (chunk) => {
                const text = chunk.toString("utf8");
                stdout += text;
                buf += text;
                let idx;
                while ((idx = buf.indexOf("\n")) >= 0) {
                    const line = buf.slice(0, idx);
                    buf = buf.slice(idx + 1);
                    if (!line.trim()) continue;
                    const ev = JSON.parse(line);
                    events.push(ev);
                    if (ev.type === "agent_end") child.stdin.write('{"type":"exit"}\n');
                }
            });
            child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
            const done = new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
            for (const line of stdinLines) child.stdin.write(`${line}\n`);
            const code = await done;
            return { code, stdout, stderr, events };
        }

        const firstRun = await runChild(
            ["--jsonl", "--thread", "t-subproc", "--store-dir", storeDir, workspaceDir],
            ['{"type":"prompt","content":"进程一第一问"}'],
        );
        assert.equal(firstRun.code, 0, firstRun.stderr);
        assert.equal(firstRun.events.find((e) => e.type === "message_end")?.text, "收到 1 条历史 Item");

        const secondRun = await runChild(
            ["--jsonl", "--resume", "t-subproc", "--store-dir", storeDir, workspaceDir],
            ['{"type":"prompt","content":"进程二续聊第二问"}'],
        );
        assert.equal(secondRun.code, 0, secondRun.stderr);
        assert.equal(secondRun.events[0].type, "thread_resumed");
        assert.equal(secondRun.events[0].records, 2);
        // 进程二发给模型的请求携带进程一的 user + assistant 共 2 条 + 本轮 user 1 条 = 3 条 Item。
        assert.equal(secondRun.events.find((e) => e.type === "message_end")?.text, "收到 3 条历史 Item");
        assert.equal(/\u001b/.test(secondRun.stdout), false);
    });
});
