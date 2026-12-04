import "dotenv/config";
import OpenAI from "openai";
import readline from "node:readline";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCodingToolRegistry } from "./runtime/coding-tools.js";
import { createToolExecutor } from "./runtime/tool-executor.js";
import { createResponsesTurn } from "./runtime/responses-turn.js";
import { createAgentSession } from "./runtime/session.js";
import { createAgentController } from "./runtime/agent-controller.js";
import { createPublicEvents } from "./ui/public-events.js";
import { parseTerminalCommand, shortcutCommands, toggleSendMode } from "./ui/terminal-command.js";
import { contextPanel, usagePanel } from "./ui/context-view.js";
import { createJsonlOutput } from "./ui/jsonl.js";

export async function main({ argv = process.argv.slice(2), client } = {}) {
    const jsonl = argv.includes("--jsonl") || !process.stdin.isTTY || !process.stdout.isTTY;
    if (argv.some((arg) => arg.startsWith("--") && arg !== "--jsonl")) throw new Error("只支持 --jsonl");
    const roots = argv.filter((arg) => !arg.startsWith("--"));
    if (roots.length > 1) throw new Error("只接受一个工作区路径");
    const workspaceRoot = path.resolve(roots[0] || process.cwd());
    const baseURL = process.env.OPENAI_BASE_URL || "https://api.deepseek.com";
    if (new URL(baseURL).origin !== "https://api.deepseek.com") throw new Error("本课使用 DeepSeek 官方入口");
    const sdk = client ?? new OpenAI({ baseURL, timeout: 60_000, maxRetries: 0 });
    let view;
    let rl;
    let finishInput;
    const inputDone = new Promise((resolve) => { finishInput = resolve; });
    const output = createJsonlOutput((line) => process.stdout.write(line));
    const publicEvents = createPublicEvents({ secrets: [process.env.OPENAI_API_KEY, process.env.AMAP_API_KEY],
        onEvent: (event) => jsonl ? output.onEvent(event) : view.onEvent(event),
    });
    const registry = createCodingToolRegistry();
    const executor = createToolExecutor({ registry, workspaceRoot, beforeToolCall: (event) => session.requestApproval(event) });
    const session = createAgentSession({ executor, onEvent: publicEvents.emit,
        runTurn: createResponsesTurn({ client: sdk, model: process.env.MODEL_NAME || "deepseek-v4-flash", workspaceRoot, tools: registry.definitions(), stream: true }),
    });
    const controller = createAgentController(session);
    let sendMode = "follow_up";
    function diagnostic(text) {
        const safe = publicEvents.clean(text);
        if (jsonl) process.stderr.write(`${safe}\n`); else view.notice(safe);
    }
    function close() { controller.close(); rl?.close(); finishInput(); }
    // /context、/usage 只在交互终端渲染成面板；JSONL 的 stdout 仍然只写事件。
    function dispatch(command) {
        const result = controller.dispatch(command);
        if (!jsonl && result?.context) { const panel = contextPanel(result.context); view.report(panel.title, panel.lines); }
        if (!jsonl && result?.usage) { const panel = usagePanel(result.usage); view.report(panel.title, panel.lines); }
        return result;
    }
    // 快捷展开：y/n 映射队首审批、n! 批量拒绝、运行中免斜杠入队。
    // 显式斜杠命令原样优先；JSONL 永远按结构化命令原样处理，不做任何映射。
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
            // 结构化调用可以把只读快照取回 stderr，不污染事件流。
            if (result?.context) process.stderr.write(`${JSON.stringify({ type: "context_snapshot", ...result.context })}\n`);
            if (result?.usage) process.stderr.write(`${JSON.stringify({ type: "usage_snapshot", ...result.usage })}\n`);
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
            rl = readline.createInterface({ input: process.stdin, terminal: false });
            rl.on("line", jsonlLine);
            rl.once("close", () => { controller.close(); finishInput(); });
        } else {
            const { createTerminalView } = await import("./ui/tui.js");
            view = createTerminalView({
                onLine: line, onInterrupt: interrupt, onTab,
                model: process.env.MODEL_NAME || "deepseek-v4-flash",
                workspace: publicEvents.clean(workspaceRoot),
            });
            view.start();
        }
        await inputDone;
        await controller.wait();
    } finally {
        controller.close();
        await controller.wait();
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