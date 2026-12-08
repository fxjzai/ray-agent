// lesson-08（第二季收官完全体演示）：
// 一次串联四大模块：
//   1. JSONL ThreadStore：四提交点落盘、尾部半行自愈、崩溃窗口封存 INTERRUPTED_TOOL_CALL（零重放副作用）；
//   2. Skills 按需装载：目录摘要常驻稳定前缀，模型按需调用 load_skill / read_skill_resource；
//   3. Claude Code 同款 10×10 /context 预算网格 + 调用对安全的摘要检查点压缩；
//   4. Hermes 式有界 MEMORY.md 冻结快照 + Node 22 内置 SQLite FTS5 中文短词跨会话检索与删除同步清零。
// 默认离线固定流验证全部规则；--live 连接真实 DeepSeek Responses API 跑完整跨会话联调并写入脱敏轨迹。
import "dotenv/config";
import OpenAI from "openai";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCodingToolRegistry } from "../src/runtime/coding-tools.js";
import { createToolExecutor } from "../src/runtime/tool-executor.js";
import { createResponsesTurn } from "../src/runtime/responses-turn.js";
import { createRecord } from "../src/runtime/context.js";
import { verifyCallPairIntegrity } from "../src/runtime/compaction.js";
import { createAgentSession } from "../src/runtime/session.js";
import { createThreadStore } from "../src/runtime/thread-store.js";
import { discoverSkills, formatSkillsCatalog, registerSkillTools } from "../src/skills/skills.js";
import { createMemoryStore, registerMemoryTools } from "../src/memory/memory-store.js";
import { createThreadSearchIndex, registerThreadSearchTools } from "../src/memory/thread-search.js";
import { contextPanel } from "../src/ui/context-view.js";
import { createPublicEvents } from "../src/ui/public-events.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
const live = process.argv.includes("--live");
const baseURL = process.env.OPENAI_BASE_URL || "https://api.deepseek.com";
if (live && new URL(baseURL).origin !== "https://api.deepseek.com") throw new Error("只允许 DeepSeek 官方入口");
const model = process.env.MODEL_NAME || "deepseek-v4-flash";

const traceLines = [];
const safe = createPublicEvents({
    secrets: [process.env.OPENAI_API_KEY, process.env.AMAP_API_KEY],
    onEvent(event) {
        const line = JSON.stringify(event);
        traceLines.push(line);
        console.log(line);
    },
});
const log = (event) => safe.emit(event);

async function withTempDir(fn) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ray-agent-demo-08-finale-"));
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

function fixtureClient() {
    let callCount = 0;
    return {
        responses: {
            create: async () => {
                callCount += 1;
                let output;
                let usage;
                if (callCount === 1) {
                    output = [{
                        type: "message",
                        role: "assistant",
                        content: [{ type: "output_text", text: "已记录历史排查约定：算术缺陷归档编号 ERR_SUB_08，严禁静默吞错。" }],
                    }];
                    usage = { input_tokens: 960, output_tokens: 42, total_tokens: 1002, input_tokens_details: { cached_tokens: 0 } };
                } else if (callCount === 2) {
                    output = [
                        { type: "reasoning", id: "rs_f2", summary: [] },
                        { type: "function_call", call_id: "c_search_1", name: "search_threads", arguments: JSON.stringify({ query: "吞错" }) },
                        { type: "function_call", call_id: "c_skill_1", name: "load_skill", arguments: JSON.stringify({ name: "bugfix-audit" }) },
                    ];
                    usage = { input_tokens: 1080, output_tokens: 68, total_tokens: 1148, input_tokens_details: { cached_tokens: 896 } };
                } else {
                    output = [{
                        type: "message",
                        role: "assistant",
                        content: [{
                            type: "output_text",
                            text: "[RAY-S2-08] 按 bugfix-audit 四步规范：1.定位 src/math.js add(a,b)；2.根因 a-b 误写（历史归档号 ERR_SUB_08，严禁静默吞错）；3.最小修复改 a+b；4.仅诊断未改文件。",
                        }],
                    }];
                    usage = { input_tokens: 1420, output_tokens: 86, total_tokens: 1506, input_tokens_details: { cached_tokens: 1024 } };
                }
                const msgIdx = output.findIndex((item) => item.type === "message");
                return (async function* () {
                    if (msgIdx >= 0) {
                        const text = output[msgIdx].content[0].text;
                        yield { type: "response.output_item.added", output_index: msgIdx, item: output[msgIdx] };
                        yield { type: "response.output_text.delta", output_index: msgIdx, content_index: 0, delta: text };
                    }
                    yield { type: "response.completed", response: { status: "completed", output, usage } };
                })();
            },
        },
    };
}

async function runFinaleScenario({ client, label }) {
    return withTempDir(async (tempRoot) => {
        const storeDir = path.join(tempRoot, "threads");
        const memoryFile = path.join(tempRoot, "MEMORY.md");
        const demoWorkspace = path.join(repo, "workspace/demo-project");
        const skillsDir = path.join(demoWorkspace, "skills");

        // 准备四大基础设施：ThreadStore、Skills 目录发现、有界 MEMORY.md、SQLite FTS5 索引。
        const store = createThreadStore({ directory: storeDir });
        const skills = await discoverSkills(skillsDir);
        assert.ok(skills.some((item) => item.name === "bugfix-audit"), "应发现内置 bugfix-audit 技能");

        const memoryStore = createMemoryStore({ filePath: memoryFile });
        await memoryStore.remember({
            key: "report-badge",
            content: "输出缺陷诊断摘要时，开头统一附上标识 [RAY-S2-08]。",
            source: "user-confirmed",
        });
        await memoryStore.refreshSnapshot();
        const searchIndex = createThreadSearchIndex({ threadStore: store });

        try {
            const buildRegistry = (getThreadId) => {
                const reg = createCodingToolRegistry();
                registerSkillTools(reg, skills);
                registerMemoryTools(reg, memoryStore, { getSource: getThreadId });
                registerThreadSearchTools(reg, searchIndex, { getCurrentThreadId: getThreadId });
                return reg;
            };

            // 阶段一（会话 A）：写入历史约定 → 模拟崩溃留下的悬空 edit 与 78 字节未换行残片 → 恢复自愈。
            let regA;
            const sessionA = createAgentSession({
                store,
                model,
                threadId: "t-history-a",
                executor: createToolExecutor({
                    registry: (regA = buildRegistry(() => "t-history-a")),
                    workspaceRoot: demoWorkspace,
                    beforeToolCall: async ({ tool }) => (tool.requiresApproval ? { allow: false, reason: "演示阶段禁止写操作" } : undefined),
                }),
                runTurn: createResponsesTurn({
                    client,
                    model,
                    workspaceRoot: demoWorkspace,
                    tools: regA.definitions(),
                    skillsCatalog: formatSkillsCatalog(skills),
                    memorySnapshot: () => memoryStore.currentSnapshotText(),
                    stream: true,
                }),
                onEvent: (event) => log({ ...event, stage: "thread-A" }),
            });

            const resA = await sessionA.prompt("不调用任何工具。请用一句话复述归档约定：算术模块严禁静默吞错，历史归档编号记为 ERR_SUB_08。");
            assert.equal(resA.status, "completed", `会话 A 失败：${resA.error}`);
            assert.equal((await stat(store.filePathFor("t-history-a"))).mode & 0o777, 0o600);

            // 模拟进程在提交点 2 后遭遇 kill -9（留下悬空 edit + 末尾未换行半行残片）。
            await store.appendRecord("t-history-a", createRecord({
                kind: "user", origin: "prompt", turn: 0, runId: "run-crash",
                items: [{ role: "user", content: "把 math.js 改掉" }],
            }));
            await store.appendRecord("t-history-a", createRecord({
                kind: "assistant", turn: 1, runId: "run-crash",
                items: [{ type: "function_call", call_id: "call_crash_edit_1", name: "edit", arguments: "{\"path\":\"src/math.js\"}" }],
            }));
            const tornTail = '{"schemaVersion":1,"entryType":"record","threadId":"t-history-a","torn';
            await appendFile(store.filePathFor("t-history-a"), tornTail);

            const healedA = await createThreadStore({ directory: storeDir }).openThread({ threadId: "t-history-a", resume: true });
            assert.equal(healedA.droppedTrailingBytes, Buffer.byteLength(tornTail, "utf8"));
            assert.equal(healedA.reconciledCalls.length, 1);
            assert.equal(healedA.reconciledCalls[0].name, "edit");

            // 阶段二（全新会话 B）：验证冻结长期记忆快照 + FTS5 跨会话中文短词检索 + 按需 load_skill + 10×10 /context 仪表盘。
            let regB;
            const sessionB = createAgentSession({
                store,
                model,
                threadId: "t-finale-b",
                getMetaCounts: () => ({ skills: skills.length, memoryEntries: memoryStore.snapshotEntries().length }),
                executor: createToolExecutor({
                    registry: (regB = buildRegistry(() => "t-finale-b")),
                    workspaceRoot: demoWorkspace,
                    beforeToolCall: async ({ tool }) => (tool.requiresApproval ? { allow: false, reason: "只读验收不执行任何写工具" } : undefined),
                }),
                runTurn: createResponsesTurn({
                    client,
                    model,
                    workspaceRoot: demoWorkspace,
                    tools: regB.definitions(),
                    skillsCatalog: formatSkillsCatalog(skills),
                    memorySnapshot: () => memoryStore.currentSnapshotText(),
                    stream: true,
                }),
                onEvent: (event) => log({ ...event, stage: "thread-B" }),
            });

            const resB = await sessionB.prompt(
                "请先调用 search_threads 检索关键词“吞错”找出历史会话里的归档编号，并调用 load_skill 装载 bugfix-audit 技能，结合长期记忆里的标识偏好，针对 src/math.js 的 add 函数输出简短的四步诊断摘要（只读诊断，不要调用 edit/write/bash）。",
            );
            assert.equal(resB.status, "completed", `会话 B 失败：${resB.error}`);
            assert.match(resB.text, /ERR_SUB_08/, "应从历史会话 FTS5 检出 ERR_SUB_08");
            assert.match(resB.text, /RAY-S2-08/, "应应用长期记忆快照中的 [RAY-S2-08] 标识");

            const ctx = sessionB.inspectContext();
            assert.equal(ctx.localFields.length, 0);
            assert.ok(ctx.budget.categories.skills > 0, "10×10 面板中 Skills 类别必须点亮");
            assert.ok(ctx.budget.categories.memory > 0, "10×10 面板中长期记忆类别必须点亮");
            const panelText = contextPanel(ctx, { width: 80, detail: true }).lines.join("\n");
            assert.match(panelText, /Skills:/);
            assert.match(panelText, /长期记忆:/);

            // 阶段三：验证调用对安全压缩检查点 + 删除会话后 FTS5 派生索引同步清零。
            const compacted = await sessionB.compact({ keepRecentUnits: 1 });
            assert.equal(verifyCallPairIntegrity(sessionB.records).ok, true);

            const ftsBeforeDelete = await searchIndex.search({ query: "吞错" });
            assert.ok(ftsBeforeDelete.hits.some((hit) => hit.threadId === "t-history-a"));
            await store.deleteThread("t-history-a");
            const ftsAfterDelete = await searchIndex.search({ query: "ERR_SUB_08" });
            assert.equal(ftsAfterDelete.hits.some((hit) => hit.threadId === "t-history-a"), false, "删除源会话后 FTS5 不得残留幽灵召回");

            log({
                type: "verification",
                scenario: label,
                healedTrailingBytes: healedA.droppedTrailingBytes,
                sealedInterruptedTool: healedA.reconciledCalls[0].name,
                skillsDiscovered: skills.map((s) => s.name),
                contextCategories: ctx.budget.categories,
                contextCalibrated: ctx.budget.calibrated,
                compactedArchivedCount: compacted.archivedCount,
                ftsPurgedAfterDelete: true,
                demoMathUnchanged: (await readFile(path.join(demoWorkspace, "src/math.js"), "utf8")).includes("return a - b;"),
            });
        } finally {
            searchIndex.close();
        }
    });
}

const startedAt = new Date().toISOString();
try {
    log({
        type: "scenario_start",
        scenario: live ? "live" : "fixture",
        provider: live ? "DeepSeek" : "fixture",
        inputSource: "scripted",
        timestamp: startedAt,
        model,
    });
    const client = live ? new OpenAI({ baseURL, timeout: 90_000, maxRetries: 0 }) : fixtureClient();
    await runFinaleScenario({ client, label: live ? "live-season2-finale" : "offline-season2-finale" });
} catch (error) {
    log({ type: "verification_failed", message: error.message });
    process.exitCode = 1;
} finally {
    const directory = path.join(repo, "docs/lesson-08");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, live ? "trace-live.jsonl" : "trace-fixture.jsonl"), `${traceLines.join("\n")}\n`);
}
