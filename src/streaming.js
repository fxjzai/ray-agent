import "dotenv/config";
import OpenAI from "openai";
import { statSync } from "node:fs";
import readline from "node:readline";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCodingToolRegistry } from "./runtime/coding-tools.js";
import { createToolExecutor } from "./runtime/tool-executor.js";
import { createResponsesTurn } from "./runtime/responses-turn.js";
import { createAgentSession } from "./runtime/session.js";
import { createAgentController } from "./runtime/agent-controller.js";
import { createThreadStore, validateThreadId } from "./runtime/thread-store.js";
import { discoverSkills, formatSkillsCatalog, registerSkillTools } from "./skills/skills.js";
import { createMemoryStore, registerMemoryTools } from "./memory/memory-store.js";
import { createThreadSearchIndex, registerThreadSearchTools } from "./memory/thread-search.js";
import { createPublicEvents } from "./ui/public-events.js";
import { parseTerminalCommand, shortcutCommands, toggleSendMode } from "./ui/terminal-command.js";
import { compactPanel, contextPanel, memoryPanel, resumePanel, threadsPanel, usagePanel } from "./ui/context-view.js";
import { createJsonlOutput } from "./ui/jsonl.js";

function looksLikePathOrDirectory(token) {
    if (token === "." || token === ".." || token.includes("/") || token.includes("\\")) return true;
    try {
        return statSync(token).isDirectory();
    } catch {
        return false;
    }
}

export function parseCliArgs(argv = []) {
    let jsonl = false;
    let list = false;
    let resume = false;
    let threadId;
    let storeDir;
    let skillsDir;
    let memoryFile;
    const roots = [];

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === "--jsonl") {
            jsonl = true;
        } else if (arg === "--list") {
            list = true;
        } else if (arg === "--resume") {
            resume = true;
            const next = argv[index + 1];
            if (next && !next.startsWith("--") && !looksLikePathOrDirectory(next)) {
                threadId = validateThreadId(next);
                index += 1;
            }
        } else if (arg.startsWith("--resume=")) {
            resume = true;
            const value = arg.slice("--resume=".length);
            if (!value) throw new Error("--resume= 需要提供 threadId");
            threadId = validateThreadId(value);
        } else if (arg === "--thread") {
            const next = argv[++index];
            if (!next || next.startsWith("--")) throw new Error("--thread 需要提供 threadId");
            threadId = validateThreadId(next);
        } else if (arg.startsWith("--thread=")) {
            const value = arg.slice("--thread=".length);
            if (!value) throw new Error("--thread= 需要提供 threadId");
            threadId = validateThreadId(value);
        } else if (arg === "--store-dir") {
            const next = argv[++index];
            if (!next || next.startsWith("--")) throw new Error("--store-dir 需要提供目录路径");
            storeDir = next;
        } else if (arg.startsWith("--store-dir=")) {
            const value = arg.slice("--store-dir=".length);
            if (!value) throw new Error("--store-dir= 需要提供目录路径");
            storeDir = value;
        } else if (arg === "--skills-dir") {
            const next = argv[++index];
            if (!next || next.startsWith("--")) throw new Error("--skills-dir 需要提供目录路径");
            skillsDir = next;
        } else if (arg.startsWith("--skills-dir=")) {
            const value = arg.slice("--skills-dir=".length);
            if (!value) throw new Error("--skills-dir= 需要提供目录路径");
            skillsDir = value;
        } else if (arg === "--memory-file") {
            const next = argv[++index];
            if (!next || next.startsWith("--")) throw new Error("--memory-file 需要提供文件路径");
            memoryFile = next;
        } else if (arg.startsWith("--memory-file=")) {
            const value = arg.slice("--memory-file=".length);
            if (!value) throw new Error("--memory-file= 需要提供文件路径");
            memoryFile = value;
        } else if (arg.startsWith("--")) {
            throw new Error(`不支持的参数：${arg}（支持 --jsonl、--resume [id]、--thread <id>、--list、--store-dir <dir>、--skills-dir <dir>、--memory-file <file>）`);
        } else {
            roots.push(arg);
        }
    }
    if (roots.length > 1) throw new Error("只接受一个工作区路径");
    return { jsonl, list, resume, threadId, storeDir, skillsDir, memoryFile, workspaceArg: roots[0] };
}

function formatThreadLabel(threadId, resumed, count) {
    return resumed ? `${threadId}（已恢复 ${count} 条记录）` : threadId;
}

export async function main({
    argv = process.argv.slice(2),
    client,
    storeDir: overrideStoreDir,
    skillsDir: overrideSkillsDir,
    memoryFile: overrideMemoryFile,
} = {}) {
    const parsed = parseCliArgs(argv);
    const jsonl = parsed.jsonl || (!parsed.list && (!process.stdin.isTTY || !process.stdout.isTTY));
    const workspaceRoot = path.resolve(parsed.workspaceArg || process.cwd());
    const resolvedStoreDir = path.resolve(
        overrideStoreDir || parsed.storeDir || process.env.RAY_AGENT_STORE_DIR || path.join(workspaceRoot, ".ray-agent", "threads"),
    );
    const resolvedMemoryFile = path.resolve(
        overrideMemoryFile || parsed.memoryFile || process.env.RAY_AGENT_MEMORY_FILE || path.join(path.dirname(resolvedStoreDir), "MEMORY.md"),
    );
    const resolvedSkillsDir = path.resolve(
        overrideSkillsDir || parsed.skillsDir || process.env.RAY_AGENT_SKILLS_DIR || path.join(workspaceRoot, "skills"),
    );

    const store = createThreadStore({ directory: resolvedStoreDir });

    if (parsed.list) {
        const threads = await store.listThreads();
        if (parsed.jsonl) {
            process.stdout.write(`${JSON.stringify({ type: "threads_list", directory: resolvedStoreDir, threads })}\n`);
        } else {
            const panel = threadsPanel(threads);
            process.stdout.write(`${panel.title}\n${panel.lines.map((item) => `  ${item}`).join("\n")}\n`);
        }
        return;
    }

    const baseURL = process.env.OPENAI_BASE_URL || "https://api.deepseek.com";
    if (new URL(baseURL).origin !== "https://api.deepseek.com") throw new Error("仅支持 DeepSeek 官方入口");
    const sdk = client ?? new OpenAI({ baseURL, timeout: 60_000, maxRetries: 0 });

    const [opened, skills] = await Promise.all([
        store.openThread({ threadId: parsed.threadId, resume: parsed.resume }),
        discoverSkills(resolvedSkillsDir),
    ]);
    const memoryStore = createMemoryStore({ filePath: resolvedMemoryFile });
    await memoryStore.refreshSnapshot();
    const searchIndex = createThreadSearchIndex({ threadStore: store });

    let view;
    let rl;
    let finishInput;
    const inputDone = new Promise((resolve) => { finishInput = resolve; });
    const output = createJsonlOutput((line) => process.stdout.write(line));
    const publicEvents = createPublicEvents({
        secrets: [process.env.OPENAI_API_KEY, process.env.AMAP_API_KEY],
        onEvent: (event) => (jsonl ? output.onEvent(event) : view.onEvent(event)),
    });

    const registry = createCodingToolRegistry();
    registerSkillTools(registry, skills);
    registerMemoryTools(registry, memoryStore, { getSource: () => session.threadId });
    registerThreadSearchTools(registry, searchIndex, { getCurrentThreadId: () => session.threadId });

    const executor = createToolExecutor({ registry, workspaceRoot, beforeToolCall: (event) => session.requestApproval(event) });
    const modelName = process.env.MODEL_NAME || "deepseek-v4-flash";
    const session = createAgentSession({
        executor,
        store,
        model: modelName,
        threadId: opened.threadId,
        initialRecords: opened.records,
        onEvent: publicEvents.emit,
        getMetaCounts: () => ({
            skills: skills.length,
            memoryEntries: memoryStore.snapshotEntries().length,
        }),
        runTurn: createResponsesTurn({
            client: sdk,
            model: modelName,
            workspaceRoot,
            tools: registry.definitions(),
            skillsCatalog: formatSkillsCatalog(skills),
            memorySnapshot: () => memoryStore.currentSnapshotText(),
            stream: true,
        }),
    });
    const controller = createAgentController(session, { store, memoryStore });
    let sendMode = "follow_up";
    function diagnostic(text) {
        const safe = publicEvents.clean(text);
        if (jsonl) process.stderr.write(`${safe}\n`); else view.notice(safe);
    }
    function close() { controller.close(); rl?.close(); finishInput(); }

    function handleAsyncAction(action) {
        action.then((resolved) => {
            if (resolved?.threads) {
                if (jsonl) {
                    process.stderr.write(`${JSON.stringify({ type: "threads_snapshot", currentThreadId: resolved.currentThreadId, threads: resolved.threads })}\n`);
                } else {
                    const panel = threadsPanel(resolved.threads, resolved.currentThreadId);
                    view.report(panel.title, panel.lines);
                }
            }
            if (resolved?.resumed) {
                const loaded = resolved.resumed;
                if (jsonl) {
                    process.stderr.write(`${JSON.stringify({
                        type: "resume_snapshot",
                        threadId: loaded.threadId,
                        records: loaded.records.length,
                        droppedTrailingBytes: loaded.droppedTrailingBytes,
                        reconciledCalls: loaded.reconciledCalls.map((call) => ({ callId: call.call_id, name: call.name })),
                    })}\n`);
                } else {
                    view.setThread(formatThreadLabel(loaded.threadId, true, loaded.records.length));
                    const panel = resumePanel(loaded);
                    view.report(panel.title, panel.lines);
                }
            }
            if (resolved?.compacted) {
                if (jsonl) {
                    process.stderr.write(`${JSON.stringify({ type: "compact_snapshot", ...resolved.compacted })}\n`);
                } else {
                    const panel = compactPanel(resolved.compacted);
                    view.report(panel.title, panel.lines);
                }
            }
            if (resolved?.memory) {
                if (jsonl) {
                    process.stderr.write(`${JSON.stringify({ type: "memory_snapshot", ...resolved.memory })}\n`);
                } else {
                    const panel = memoryPanel(resolved.memory);
                    view.report(panel.title, panel.lines);
                }
            }
        }).catch((error) => diagnostic(error.message));
    }

    function dispatch(command) {
        const result = controller.dispatch(command);
        if (!jsonl && result?.context) {
            const detail = Boolean(result.detail);
            const fallbackPanel = contextPanel(result.context, { theme: view.theme, width: 80, detail });
            view.report(
                fallbackPanel.title,
                fallbackPanel.lines,
                (innerWidth, activeTheme) => contextPanel(result.context, { theme: activeTheme, width: innerWidth, detail }).lines,
            );
        }
        if (!jsonl && result?.usage) { const panel = usagePanel(result.usage); view.report(panel.title, panel.lines); }
        if (result?.action) handleAsyncAction(result.action);
        return result;
    }

    function expand(value) {
        if (jsonl || value.trim().startsWith("/")) return [value];
        const snapshot = view.state.snapshot();
        return shortcutCommands(value, {
            pending: snapshot.approvals,
            running: !["idle", "done"].includes(snapshot.phase),
            mode: sendMode,
        });
    }
    function line(value) {
        try {
            for (const raw of expand(value)) {
                const command = jsonl ? (raw.trim() ? JSON.parse(raw) : undefined) : parseTerminalCommand(raw);
                if (!command) continue;
                dispatch(command);
                if (controller.closed) { close(); return; }
            }
        } catch (error) { diagnostic(error.message); }
    }
    function jsonlLine(raw) {
        try {
            const command = raw.trim() ? JSON.parse(raw) : undefined;
            if (!command) return;
            const result = controller.dispatch(command);
            if (result?.context) process.stderr.write(`${JSON.stringify({ type: "context_snapshot", detail: Boolean(result.detail), ...result.context })}\n`);
            if (result?.usage) process.stderr.write(`${JSON.stringify({ type: "usage_snapshot", ...result.usage })}\n`);
            if (result?.action) handleAsyncAction(result.action);
            if (controller.closed) close();
        } catch (error) { diagnostic(error.message); }
    }
    function onTab() {
        if (jsonl) return;
        sendMode = toggleSendMode(sendMode);
        diagnostic(`发送模式：${sendMode === "steer" ? "插话（下一条立即纠偏）" : "排队（下一条做完再说）"}`);
    }
    function interrupt(kind) { if (kind === "exit" || !session.running) close(); else session.abort(); }
    const onSignal = () => close();
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    try {
        if (jsonl) {
            if (opened.resumed) {
                publicEvents.emit({
                    type: "thread_resumed",
                    threadId: opened.threadId,
                    records: opened.records.length,
                    droppedTrailingBytes: opened.droppedTrailingBytes,
                    reconciledCalls: opened.reconciledCalls.map((call) => ({ callId: call.call_id, name: call.name })),
                });
            }
            rl = readline.createInterface({ input: process.stdin, terminal: false });
            rl.on("line", jsonlLine);
            rl.once("close", () => { controller.close(); finishInput(); });
        } else {
            const { createTerminalView } = await import("./ui/tui.js");
            view = createTerminalView({
                onLine: line,
                onInterrupt: interrupt,
                onTab,
                model: modelName,
                workspace: publicEvents.clean(workspaceRoot),
                thread: formatThreadLabel(opened.threadId, opened.resumed, opened.records.length),
            });
            view.start();
            if (opened.resumed) {
                const panel = resumePanel(opened);
                view.report(panel.title, panel.lines);
            }
        }
        await inputDone;
        await controller.wait();
    } finally {
        controller.close();
        await controller.wait();
        searchIndex.close();
        view?.stop();
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
        process.stdin.pause();
        process.stdin.unref?.();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try { await main(); } catch (error) {
        const safe = createPublicEvents({ secrets: [process.env.OPENAI_API_KEY, process.env.AMAP_API_KEY], onEvent() {} });
        process.stderr.write(`${safe.clean(error.message)}\n`); process.exitCode = 1;
    }
}
