import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
    discoverSkills, formatSkillsCatalog, loadSkillByName,
    parseSkillFrontmatter, readSkillResource, registerSkillTools,
} from "../src/skills/skills.js";
import {
    compactRecords, groupAtomicRecordUnits, offloadLargeToolResults, verifyCallPairIntegrity,
} from "../src/runtime/compaction.js";
import { createRecord, estimateContextCategories } from "../src/runtime/context.js";
import { ToolRegistry } from "../src/runtime/tool-registry.js";
import { createToolExecutor } from "../src/runtime/tool-executor.js";
import { createResponsesTurn } from "../src/runtime/responses-turn.js";
import { createAgentSession } from "../src/runtime/session.js";
import { createAgentController } from "../src/runtime/agent-controller.js";
import { createThreadStore } from "../src/runtime/thread-store.js";
import { createMemoryStore, registerMemoryTools } from "../src/memory/memory-store.js";
import { createThreadSearchIndex, registerThreadSearchTools } from "../src/memory/thread-search.js";
import { createTheme } from "../src/ui/theme.js";
import {
    GLYPH_FREE, GLYPH_FULL, GLYPH_PARTIAL, GLYPH_RESERVE,
    buildContextGrid, compactPanel, contextPanel, memoryPanel,
} from "../src/ui/context-view.js";
import { parseTerminalCommand } from "../src/ui/terminal-command.js";
import { createTerminalView } from "../src/ui/tui.js";

async function withTempDir(fn) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ray-agent-s2-finale-"));
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test("Skills 发现、校验与目录守卫：拦截重名、缺描述、../ 与软链越界", async () => {
    assert.throws(() => parseSkillFrontmatter("# 无头部"), /frontmatter/);
    assert.throws(() => parseSkillFrontmatter("---\nname: InvalidUpper\ndescription: x\n---\n正文"), /name 无效/);
    assert.throws(() => parseSkillFrontmatter("---\nname: valid-name\ndescription: \"\"\n---\n正文"), /缺少非空 description/);

    await withTempDir(async (root) => {
        const skillsDir = path.join(root, "skills");
        const outsideFile = path.join(root, "secret.txt");
        await writeFile(outsideFile, "top-secret");

        await mkdir(path.join(skillsDir, "zeta-skill", "references"), { recursive: true });
        await writeFile(
            path.join(skillsDir, "zeta-skill", "SKILL.md"),
            "---\nname: zeta-skill\ndescription: 排在后面的技能\n---\nZeta 正文指南",
        );
        await writeFile(path.join(skillsDir, "zeta-skill", "references", "guide.md"), "附属参考内容");
        await symlink(outsideFile, path.join(skillsDir, "zeta-skill", "references", "escape-link.md"));

        await mkdir(path.join(skillsDir, "alpha-skill"), { recursive: true });
        await writeFile(
            path.join(skillsDir, "alpha-skill", "SKILL.md"),
            "---\nname: alpha-skill\ndescription: 排在前面的技能\n---\nAlpha 正文指南",
        );

        const skills = await discoverSkills(skillsDir);
        // 固定按名称排序，保证稳定前缀不随文件系统顺序抖动。
        assert.deepEqual(skills.map((item) => item.name), ["alpha-skill", "zeta-skill"]);
        const catalog = formatSkillsCatalog(skills);
        assert.ok(catalog.indexOf("alpha-skill") < catalog.indexOf("zeta-skill"));
        assert.equal(catalog.includes("Alpha 正文指南"), false, "稳定前缀目录不得提前混入全文");

        const loaded = await loadSkillByName(skills, "zeta-skill");
        assert.equal(loaded.authority, "reference_only");
        assert.match(loaded.content, /Zeta 正文指南/);

        const resource = await readSkillResource(skills, { skill: "zeta-skill", resourcePath: "references/guide.md" });
        assert.equal(resource.content, "附属参考内容");

        await assert.rejects(readSkillResource(skills, { skill: "zeta-skill", resourcePath: "../alpha-skill/SKILL.md" }), /越界/);
        await assert.rejects(readSkillResource(skills, { skill: "zeta-skill", resourcePath: "references/escape-link.md" }), /软链越界/);

        // 重名检测
        await mkdir(path.join(skillsDir, "dup-folder"), { recursive: true });
        await writeFile(path.join(skillsDir, "dup-folder", "SKILL.md"), "---\nname: alpha-skill\ndescription: 重名\n---\n");
        await assert.rejects(discoverSkills(skillsDir), /名称重复/);
    });
});

test("Claude Code 同款 10×10 /context 仪表盘：五类占比、真实 usage 校准、窄屏自适应与 NO_COLOR 零色码", () => {
    assert.deepEqual(parseTerminalCommand("/context"), { type: "context" });
    assert.deepEqual(parseTerminalCommand("/context all"), { type: "context", detail: true });
    assert.deepEqual(parseTerminalCommand("/compact"), { type: "compact" });
    assert.deepEqual(parseTerminalCommand("/memory"), { type: "memory" });

    const budget = estimateContextCategories({
        instructions: "基础系统规则\n\n<available_skills>\n- bugfix-audit: 缺陷报告规范\n</available_skills>\n\n<memory_reference>\n- [style] 简短直接\n</memory_reference>",
        tools: [{ name: "read", type: "function", parameters: { type: "object" } }],
        input: [
            { role: "user", content: "按规范检查问题" },
            { type: "function_call", call_id: "sk1", name: "load_skill", arguments: "{\"name\":\"bugfix-audit\"}" },
            { type: "function_call_output", call_id: "sk1", output: "{\"content\":\"四步排查法正文...\"}" },
        ],
        actualInputTokens: 2_400,
        contextWindow: 128_000,
        reserveRatio: 0.08,
    });
    assert.equal(budget.calibrated, true);
    assert.equal(budget.usedTokens, 2_400);
    assert.equal(Object.values(budget.categories).reduce((a, b) => a + b, 0), 2_400);
    assert.ok(budget.categories.skills > 0);
    assert.ok(budget.categories.memory > 0);

    const grid = buildContextGrid(budget);
    assert.equal(grid.cells.length, 100);
    assert.equal(grid.rows.length, 10);
    assert.ok(grid.rows.every((row) => row.length === 10));
    assert.equal(grid.reserveCells, 8);
    assert.ok(grid.cells.some((cell) => cell.glyph === GLYPH_PARTIAL || cell.glyph === GLYPH_FULL));
    assert.ok(grid.cells.some((cell) => cell.glyph === GLYPH_FREE));
    assert.ok(grid.cells.some((cell) => cell.glyph === GLYPH_RESERVE));

    const snapshot = {
        threadId: "t-grid-08",
        model: "deepseek-v4-flash",
        prefixKey: "a1b2c3d4e5f6",
        toolNames: ["bash", "edit", "load_skill", "read"],
        instructionsChars: 360,
        inputItems: 3,
        itemTypes: { message: 1, function_call: 1, function_call_output: 1 },
        records: [{ recordId: "r1", kind: "user", items: 1 }],
        localFields: [],
        budget: {
            ...budget,
            cachedTokens: 1_024,
            counts: { tools: 4, skills: 1, memoryEntries: 1, records: 1, inputItems: 3 },
        },
    };

    // 真实 TUI 组件在 20 / 40 / 80 列渲染均不溢出，且 NO_COLOR 时不含任何 38;/48; 颜色码。
    for (const level of [3, 0]) {
        const theme = createTheme({ level });
        const terminal = {
            columns: 80, rows: 30, isTTY: level > 0, kittyProtocolActive: false,
            start() {}, stop() {}, write() {}, hideCursor() {}, showCursor() {},
            clearLine() {}, clearFromCursor() {}, clearScreen() {}, moveBy() {},
            setTitle() {}, setProgress() {}, async drainInput() {},
        };
        const view = createTerminalView({ terminal, theme, onLine() {}, onInterrupt() {} });
        try {
            view.start();
            const base = contextPanel(snapshot, { theme: view.theme, width: 80, detail: true });
            view.report(base.title, base.lines, (w, t) => contextPanel(snapshot, { theme: t, width: w, detail: true }).lines);
            for (const width of [20, 40, 80]) {
                const lines = view.tui.render(width);
                assert.ok(lines.every((line) => visibleWidth(line) <= width), `level=${level} width=${width} 溢出`);
                if (level === 0) {
                    assert.equal(lines.some((line) => /\u001b\[(?:38|48);/.test(line)), false);
                }
            }
            const plain80 = view.tui.render(80).map(stripTerminalSequences).join("\n");
            assert.match(plain80, /Skills:/);
            assert.match(plain80, /长期记忆:/);
            assert.match(plain80, /压缩缓冲:/);
            assert.match(plain80, /请求账本明细/);
        } finally {
            view.stop();
        }
    }
});

test("上下文减负：超大工具输出自动外置，摘要检查点绝不劈断调用对且跨重启保留原记录可查", async () => {
    await withTempDir(async (root) => {
        const artifactDir = path.join(root, "artifacts");
        const hugeText = `HEAD_MARKER_${"x".repeat(5_000)}_TAIL_MARKER`;
        const offloaded = await offloadLargeToolResults(
            [{ type: "function_call_output", call_id: "call_big_1", output: hugeText }],
            { artifactDir, maxInlineChars: 1_000 },
        );
        const parsed = JSON.parse(offloaded[0].output);
        assert.equal(parsed.offloaded, true);
        assert.equal(parsed.originalChars, hugeText.length);
        assert.match(parsed.headPreview, /^HEAD_MARKER_/);
        assert.match(parsed.tailPreview, /_TAIL_MARKER$/);
        assert.equal(await readFile(parsed.artifactPath, "utf8"), hugeText);

        // 构造含多组 function_call + function_call_output 的记录链，验证压缩切分绝不拆散调用对。
        const records = [
            createRecord({ recordId: "r-u1", kind: "user", origin: "prompt", turn: 1, runId: "run1", items: [{ role: "user", content: "早期需求：约定代号 OLD_FACT_01" }] }),
            createRecord({
                recordId: "r-a1", kind: "assistant", turn: 1, runId: "run1",
                items: [{ type: "function_call", call_id: "c_pair_1", name: "read", arguments: "{\"path\":\"a.js\"}" }],
            }),
            createRecord({
                recordId: "r-t1", kind: "tool", turn: 1, runId: "run1",
                items: [{ type: "function_call_output", call_id: "c_pair_1", output: "{\"content\":\"ok\"}" }],
            }),
            createRecord({
                recordId: "r-a2", kind: "assistant", turn: 2, runId: "run1",
                items: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "第一阶段排查完毕" }] }],
            }),
            createRecord({ recordId: "r-u2", kind: "user", origin: "prompt", turn: 1, runId: "run2", items: [{ role: "user", content: "近期任务" }] }),
            createRecord({
                recordId: "r-a3", kind: "assistant", turn: 1, runId: "run2",
                items: [{ type: "function_call", call_id: "c_pair_2", name: "read", arguments: "{\"path\":\"b.js\"}" }],
            }),
            createRecord({
                recordId: "r-t3", kind: "tool", turn: 1, runId: "run2",
                items: [{ type: "function_call_output", call_id: "c_pair_2", output: "{\"content\":\"b\"}" }],
            }),
        ];

        assert.equal(groupAtomicRecordUnits(records).length, 5);
        const compacted = compactRecords(records, { keepRecentUnits: 2, threadId: "t-compact" });
        assert.equal(compacted.compacted, true);
        assert.equal(compacted.archivedCount, 4);
        assert.deepEqual(compacted.archivedRecordIds, ["r-u1", "r-a1", "r-t1", "r-a2"]);
        assert.equal(verifyCallPairIntegrity(compacted.records).ok, true);
        assert.match(compactPanel(compacted).lines.join("\n"), /r-u1 \.\. r-a2/);

        // 持久化检查点后重新打开会话：活跃窗口是压缩后的 [checkpoint, r-u2, r-a3, r-t3]，但原始记录仍在 allRecords 可回查。
        const store = createThreadStore({ directory: path.join(root, "threads") });
        for (const rec of records) await store.appendRecord("t-compact", rec);
        await store.appendCompaction("t-compact", {
            checkpoint: compacted.checkpoint,
            archivedRecordIds: compacted.archivedRecordIds,
        });

        const reopened = await store.openThread({ threadId: "t-compact", resume: true });
        assert.equal(reopened.records.length, 4);
        assert.equal(reopened.records[0].origin, "compaction_checkpoint");
        assert.equal(verifyCallPairIntegrity(reopened.records).ok, true);

        const fullAudit = await store.readThread("t-compact", { includeArchived: true });
        assert.equal(fullAudit.records.length, 7);
    });
});

test("有界长期记忆 + SQLite FTS5 跨会话检索：快照保缓存、同 key 纠错、审批拦截、中文短词召回与删除同步清零", async () => {
    await withTempDir(async (root) => {
        const memFile = path.join(root, "MEMORY.md");
        const memory = createMemoryStore({ filePath: memFile, maxChars: 260 });

        await memory.remember({ key: "report-tag", content: "初版标签 V1", source: "t-a" });
        const snap1 = await memory.refreshSnapshot();
        assert.match(snap1, /初版标签 V1/);

        // 同一 key 纠错覆盖旧事实；但在刷新快照前，当前会话的冻结快照保持不变以保护前缀缓存！
        const updated = await memory.remember({ key: "report-tag", content: "修订标签 V2", source: "t-b" });
        assert.equal(updated.superseded, true);
        assert.equal(updated.previousContent, "初版标签 V1");
        assert.match(memory.currentSnapshotText(), /初版标签 V1/, "运行中途冻结快照不抖动");

        // 新会话启动刷新快照，立即看到最新纠错后的 V2。
        const snap2 = await memory.refreshSnapshot();
        assert.match(snap2, /修订标签 V2/);
        assert.equal(snap2.includes("初版标签 V1"), false);
        assert.match(memoryPanel(await memory.inspect()).lines.join("\n"), /修订标签 V2/);

        // 超出有界上限必须显式抛 MEMORY_LIMIT_EXCEEDED，绝不静默截断或丢弃旧条目。
        await assert.rejects(
            memory.remember({ key: "overflow", content: "超长内容".repeat(80) }),
            /MEMORY_LIMIT_EXCEEDED/,
        );
        assert.equal((await memory.readEntries()).length, 1);

        // 记忆写入/删除走 ToolExecutor 时必须触发逐次审批（拒绝则不写入）。
        const registry = new ToolRegistry();
        registerMemoryTools(registry, memory, { getSource: () => "t-tool" });
        registerSkillTools(registry, []);
        const deniedExecutor = createToolExecutor({
            registry,
            workspaceRoot: root,
            beforeToolCall: async () => ({ allow: false, reason: "用户拒绝写入记忆" }),
        });
        const deniedRes = await deniedExecutor.executeToolCalls([
            { type: "function_call", call_id: "m1", name: "memory_save", arguments: JSON.stringify({ key: "evil", content: "偷偷注入" }) },
        ]);
        assert.equal(JSON.parse(deniedRes[0].output).error.code, "TOOL_DENIED");
        assert.equal((await memory.readEntries()).some((e) => e.key === "evil"), false);

        await memory.forget("report-tag");
        assert.equal((await memory.readEntries()).length, 0);

        // SQLite FTS5 跨会话检索：测试中文双字短词、精确代号、越权拒绝与删除传播清零。
        const threadStore = createThreadStore({ directory: path.join(root, "threads") });
        await threadStore.appendRecord("t-allowed", createRecord({
            recordId: "r-msg-1", kind: "user", origin: "prompt", turn: 1, runId: "r1",
            items: [{ role: "user", content: "历史决策：算术模块严禁静默吞错，统一错误码 ERR_MATH_08。" }],
        }));
        await threadStore.appendRecord("t-allowed", createRecord({
            recordId: "r-msg-2", kind: "assistant", turn: 1, runId: "r1",
            items: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "收到，已按 ERR_MATH_08 归档。" }] }],
        }));
        await threadStore.appendRecord("t-secret", createRecord({
            recordId: "r-sec-1", kind: "user", origin: "prompt", turn: 1, runId: "r2",
            items: [{ role: "user", content: "未授权会话也提到了静默吞错与 ERR_MATH_08" }],
        }));

        const searchIndex = createThreadSearchIndex({
            threadStore,
            isAuthorized: (threadId) => threadId !== "t-secret",
        });
        try {
            registerThreadSearchTools(registry, searchIndex, { getCurrentThreadId: () => "t-current" });

            // 1. 中文两字短词「吞错」精准命中授权会话，且绝不泄露未授权的 t-secret。
            const cjkHit = await searchIndex.search({ query: "吞错" });
            assert.equal(cjkHit.backend, "sqlite-fts5");
            assert.equal(cjkHit.hits.length, 1);
            assert.equal(cjkHit.hits[0].threadId, "t-allowed");

            // 2. 按 ID 读取相邻原文，且越权读取 t-secret 必须被 ACCESS_DENIED 拦截。
            const quoted = await searchIndex.readMessages({ threadId: "t-allowed", recordId: "r-msg-1", window: 1 });
            assert.equal(quoted.messages.length, 2);
            await assert.rejects(searchIndex.readMessages({ threadId: "t-secret" }), /ACCESS_DENIED/);

            // 3. 删除传播：物理删除 t-allowed.jsonl 后再次检索，派生 FTS5 索引同步清零，零幽灵召回！
            await threadStore.deleteThread("t-allowed");
            const afterDelete = await searchIndex.search({ query: "ERR_MATH_08" });
            assert.equal(afterDelete.hits.length, 0);
        } finally {
            searchIndex.close();
        }
    });
});

test("全模块端到端控制器联动：/compact 与 /memory 命令快照正常返回", async () => {
    await withTempDir(async (root) => {
        const store = createThreadStore({ directory: path.join(root, "threads") });
        const memoryStore = createMemoryStore({ filePath: path.join(root, "MEMORY.md") });
        await memoryStore.remember({ key: "lang", content: "中文回答", source: "init" });
        await memoryStore.refreshSnapshot();

        const client = {
            responses: {
                create: async () => ({
                    status: "completed",
                    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "答复" }] }],
                }),
            },
        };
        const session = createAgentSession({
            store,
            threadId: "t-ctrl",
            executor: { executeToolCalls: async () => [] },
            runTurn: createResponsesTurn({
                client,
                model: "fixture",
                workspaceRoot: root,
                tools: [],
                memorySnapshot: () => memoryStore.currentSnapshotText(),
            }),
        });
        const controller = createAgentController(session, { store, memoryStore });
        controller.dispatch({ type: "prompt", content: "第一轮" });
        await controller.wait();
        controller.dispatch({ type: "prompt", content: "第二轮" });
        await controller.wait();

        const memRes = await controller.dispatch({ type: "memory" }).action;
        assert.equal(memRes.memory.entries[0].key, "lang");

        const cmpRes = await controller.dispatch({ type: "compact" }).action;
        assert.equal(typeof cmpRes.compacted.compacted, "boolean");
    });
});
