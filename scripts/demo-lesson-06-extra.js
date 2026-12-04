// 番外演示：驱动真实 TUI 渲染，输出离线可复现的截图用存档。
// 默认不联网；--live 用 DeepSeek 真实模型，消耗 API 用量。
// 产物写到 docs/lesson-06-extra/，用 `script`/VS Code 终端跑可拿彩色截图。
import "dotenv/config";
import OpenAI from "openai";
import { mkdir, cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCodingToolRegistry } from "../src/runtime/coding-tools.js";
import { createToolExecutor } from "../src/runtime/tool-executor.js";
import { createResponsesTurn } from "../src/runtime/responses-turn.js";
import { createAgentSession } from "../src/runtime/session.js";
import { createAgentController } from "../src/runtime/agent-controller.js";
import { createTerminalView } from "../src/ui/tui.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
const live = process.argv.includes("--live");
const width = Number(process.argv.find((arg) => arg.startsWith("--width="))?.split("=")[1] ?? 80);
const scenario = process.argv.find((arg) => arg.startsWith("--scenario="))?.split("=")[1] ?? "all";

// 虚拟终端只负责记录字节；真正的渲染由 Pi TUI 完成，和真实进程同一套代码。
function virtualTerminal(columns) {
    return {
        columns, rows: 40, isTTY: true, kittyProtocolActive: false,
        start() {}, stop() {}, write() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {},
        clearScreen() {}, moveBy() {}, setTitle() {}, setProgress() {}, async drainInput() {},
    };
}

const message = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const tool = (name, args, id) => ({ type: "function_call", name, arguments: JSON.stringify(args), call_id: id });

// 固定流：不联网，按脚本产生 read → edit 审批 → 结论三段。
function fixtureResponder() {
    let request = 0;
    return async (_body, options) => {
        request++;
        const output = request === 1
            ? [tool("read", { path: "src/math.js" }, "r1"), tool("edit", { path: "src/math.js", oldText: "    return a - b;", newText: "    return a + b;" }, "e1")]
            : [message("函数名表示加法，实现却减去了 b。修好后 `add(2, 3)` 才会得到 5。")];
        return (async function* () {
            for (const [index, item] of output.entries()) {
                yield { type: "response.output_item.added", output_index: index, item };
                if (item.type === "message") {
                    for (const delta of [item.content[0].text.slice(0, 6), item.content[0].text.slice(6)]) {
                        options.signal.throwIfAborted();
                        yield { type: "response.output_text.delta", output_index: index, content_index: 0, delta };
                    }
                }
            }
            yield { type: "response.completed", response: { status: "completed", output } };
        })();
    };
}

async function run(name, { prompt, approve = false }) {
    const root = await mkdtemp(path.join(os.tmpdir(), `ray-agent-extra-${name}-`));
    await cp(path.join(repo, "workspace/demo-project"), root, { recursive: true });
    // 截图里显示演示路径而不是 /var/folders 临时目录。
    const displayRoot = path.join(repo, "workspace/demo-project");
    const registry = createCodingToolRegistry();
    const frames = [];
    const baseURL = process.env.OPENAI_BASE_URL || "https://api.deepseek.com";
    if (live && new URL(baseURL).origin !== "https://api.deepseek.com") throw new Error("只允许 DeepSeek 官方入口");
    const sdk = live ? new OpenAI({ baseURL, timeout: 60_000, maxRetries: 0 }) : undefined;
    const client = live
        ? sdk
        : { responses: { create: fixtureResponder() } };
    const view = createTerminalView({
        terminal: virtualTerminal(width), onLine() {}, onInterrupt() {},
        model: process.env.MODEL_NAME || "deepseek-v4-flash", workspace: displayRoot,
        theme: (await import("../src/ui/theme.js")).createTheme({ env: process.env }),
    });
    const capture = (label) => frames.push({ label, lines: view.tui.render(width) });
    const executor = createToolExecutor({ registry, workspaceRoot: root, beforeToolCall: (event) => session.requestApproval(event) });
    const session = createAgentSession({ executor, maxTurns: 4,
        runTurn: createResponsesTurn({ client, model: process.env.MODEL_NAME || "deepseek-v4-flash", workspaceRoot: root, tools: registry.definitions(), stream: true }),
        onEvent(event) {
            view.onEvent(event);
            if (event.type === "approval_requested") {
                capture(`approval-${event.approvalId}`);
                if (approve) controller.dispatch({ type: "approve", approvalId: event.approvalId, allow: true });
                else controller.dispatch({ type: "approve", approvalId: event.approvalId, allow: false });
            }
            if (event.type === "text_delta") capture("streaming");
            if (event.type === "agent_end") capture("agent-end");
        },
    });
    const controller = createAgentController(session);
    view.start();
    capture("welcome");
    try {
        controller.dispatch({ type: "prompt", content: prompt });
        const result = await controller.wait();
        capture("done");
        return { name, root: displayRoot, status: result.status, frames };
    } finally {
        controller.close();
        await controller.wait();
        view.stop();
        await rm(root, { recursive: true, force: true });
    }
}

const scenarioPrompts = {
    welcome: "先 read src/math.js，再解释问题，不修改。",
    approval: "先 read src/math.js，再 edit 把 return a - b; 改为 return a + b;，不要运行命令。",
};
const names = scenario === "all" ? Object.keys(scenarioPrompts) : [scenario];
const results = [];
for (const name of names) {
    results.push(await run(name, { prompt: scenarioPrompts[name], approve: name === "approval" }));
}
const directory = path.join(repo, "docs/lesson-06-extra");
await mkdir(directory, { recursive: true });
const file = path.join(directory, live ? "render-live.json" : "render-fixture.json");
await writeFile(file, `${JSON.stringify({ width, provider: live ? "DeepSeek" : "fixture", results }, null, 2)}\n`);
console.log(`渲染存档：${path.relative(repo, file)}（${width} 列，${results.length} 个场景）`);
for (const result of results) console.log(`${result.name}: ${result.status}, ${result.frames.length} 帧`);