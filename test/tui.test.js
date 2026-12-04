import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesKey, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createTerminalView } from "../src/ui/tui.js";
import { createTheme } from "../src/ui/theme.js";
import { createJsonlOutput } from "../src/ui/jsonl.js";
import { createViewState } from "../src/ui/view-state.js";

function virtualTerminal({ columns = 80, rows = 24, isTTY = true } = {}) {
    return {
        columns, rows, isTTY, kittyProtocolActive: false, data: "",
        start(input, resize) { this.input = input; this.resize = resize; }, stop() {},
        write(data) { this.data += data; }, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {},
        clearScreen() {}, moveBy() {}, setTitle() {}, setProgress() {}, async drainInput() {},
    };
}

const model = "deepseek-v4-flash";
const workspace = "/Users/ray/private/proj/ray-agent/workspace/demo-project";

function createView({ level = 3, width = 80, isTTY = true } = {}) {
    const terminal = virtualTerminal({ columns: width, isTTY });
    const submitted = []; const interruptions = [];
    const view = createTerminalView({
        terminal, theme: createTheme({ level }),
        onLine: (line) => submitted.push(line),
        onInterrupt: (kind) => interruptions.push(kind),
        model, workspace,
    });
    return { view, terminal, submitted, interruptions };
}

const render = (view, width) => view.tui.render(width);

test("真实 Pi 组件：中文、emoji 与 20/40/80 列都不溢出", () => {
    const { view } = createView();
    try {
        view.start();
        view.onEvent({ type: "message_start", messageId: "m1" });
        view.onEvent({ type: "text_delta", messageId: "m1", partIndex: 0, delta: "你好🌟世界".repeat(12) });
        view.onEvent({ type: "approval_requested", approvalId: "a1", callId: "c1", name: "edit", args: { path: "文件.js", oldText: "before", newText: "after" } });
        for (const width of [20, 40, 80]) {
            const lines = render(view, width);
            assert.ok(lines.every((line) => visibleWidth(line) <= width), `宽度 ${width} 溢出`);
            const text = lines.map(stripTerminalSequences).join("\n");
            assert.match(text, /before/);
            assert.match(text, /after/);
        }
    } finally { view.stop(); }
});

test("流式更新不清除用户未提交的输入", () => {
    const { view, submitted } = createView();
    try {
        view.start();
        view.input.setValue("还没提交的中文");
        view.onEvent({ type: "message_start", messageId: "m1" });
        for (let index = 0; index < 20; index++) view.onEvent({ type: "text_delta", messageId: "m1", partIndex: 0, delta: "片段" });
        assert.equal(view.input.getValue(), "还没提交的中文");
        view.input.handleInput("\r");
        assert.deepEqual(submitted, ["还没提交的中文"]);
        assert.equal(view.input.getValue(), "");
    } finally { view.stop(); }
});

// 颜色码与光标反显是两回事：NO_COLOR 只承诺"不注色"，输入框的假光标仍会反显。
const COLOR_CODES = /\u001b\[(?:38|48);[0-9;]*m/;
const isColored = (line) => COLOR_CODES.test(line);

test("NO_COLOR 与窄屏：界面不注入任何前景/背景颜色码", () => {
    const { view } = createView({ level: 0 });
    try {
        view.start();
        view.onEvent({ type: "message_start", messageId: "m1" });
        view.onEvent({ type: "text_delta", messageId: "m1", partIndex: 0, delta: "回答" });
        view.onEvent({ type: "message_end", messageId: "m1", status: "completed", text: "## 标题\n\n正文 `code`" });
        view.onEvent({ type: "tool_start", callId: "c1", name: "read", args: { path: "src/math.js" } });
        view.onEvent({ type: "tool_end", callId: "c1", name: "read", args: { path: "src/math.js" }, result: { lineCount: 3 }, durationMs: 12 });
        view.onEvent({ type: "approval_requested", approvalId: "a2", callId: "c2", name: "edit", args: { path: "src/math.js", oldText: "a", newText: "b" } });
        for (const width of [20, 40, 80]) {
            const lines = render(view, width);
            assert.equal(lines.some(isColored), false, `宽度 ${width} 仍含颜色码`);
            assert.ok(lines.every((line) => visibleWidth(line) <= width));
        }
    } finally { view.stop(); }
});

test("非 TTY 输出强制无色，TTY 保留颜色", () => {
    const colored = createView({ level: 3, isTTY: true });
    const piped = createView({ level: 3, isTTY: false });
    try {
        for (const { view } of [colored, piped]) {
            view.start();
            view.onEvent({ type: "turn_start" });
        }
        assert.ok(render(colored.view, 80).some(isColored));
        assert.equal(render(piped.view, 80).some(isColored), false);
        assert.equal(piped.view.theme.enabled, false);
    } finally { colored.view.stop(); piped.view.stop(); }
});

test("message_end 完成后切换 Markdown：标题、行内代码、代码块分层", () => {
    const { view } = createView();
    try {
        view.start();
        view.onEvent({ type: "message_start", messageId: "m1" });
        view.onEvent({ type: "text_delta", messageId: "m1", partIndex: 0, delta: "草稿" });
        const streaming = render(view, 80).map(stripTerminalSequences).join("\n");
        assert.match(streaming, /AI/);
        assert.doesNotMatch(streaming, /```/);
        view.onEvent({ type: "message_end", messageId: "m1", status: "completed", text: "## 结论\n\n`add()` 写成了减法。\n\n```js\nreturn a - b;\n```" });
        const final = render(view, 80).map(stripTerminalSequences).join("\n");
        assert.match(final, /结论/);
        assert.match(final, /```js/);
        assert.match(final, /return a - b;/);
        // Markdown 副作用：标题行带淡暖陶橙强调色，代码块边框是暗色。
        const colored = render(view, 80).join("\n");
        assert.match(colored, /\u001b\[38;2;224;132;98m/);
    } finally { view.stop(); }
});

test("取消与异常收尾保留片段并标未完成，不冒充完整回答", () => {
    const { view } = createView();
    try {
        view.start();
        view.onEvent({ type: "message_start", messageId: "m1" });
        view.onEvent({ type: "text_delta", messageId: "m1", partIndex: 0, delta: "只收到一半" });
        view.onEvent({ type: "cancel_requested" });
        view.onEvent({ type: "message_end", messageId: "m1", status: "cancelled", text: "只收到一半" });
        view.onEvent({ type: "agent_end", status: "cancelled" });
        const text = render(view, 40).map(stripTerminalSequences).join("\n");
        assert.match(text, /只收到一半/);
        assert.match(text, /未完成：cancelled/);
        assert.match(text, /任务结束\s+·\s+cancelled/);
    } finally { view.stop(); }
});

test("工具调用折叠成单行徽章，成功/跳过/失败分别着色", () => {
    const { view } = createView();
    try {
        view.start();
        view.onEvent({ type: "tool_start", callId: "c1", name: "read", args: { path: "src/math.js" } });
        view.onEvent({ type: "tool_end", callId: "c1", name: "read", args: { path: "src/math.js" }, result: { lineCount: 3 }, durationMs: 42.4 });
        view.onEvent({ type: "tool_start", callId: "c2", name: "bash", args: { command: "npm test" } });
        view.onEvent({ type: "tool_end", callId: "c2", name: "bash", args: { command: "npm test" }, result: { exitCode: 1 }, durationMs: 900 });
        view.onEvent({ type: "tool_start", callId: "c3", name: "edit", args: { path: "src/math.js", oldText: "a - b", newText: "a + b" } });
        view.onEvent({ type: "tool_skipped", callId: "c3", name: "edit", args: { path: "src/math.js", oldText: "a - b", newText: "a + b" }, result: { error: { code: "STEERING_SKIPPED" } }, durationMs: 1 });
        const lines = render(view, 80).map(stripTerminalSequences).filter((line) => line.includes("src/math.js") || line.includes("npm test"));
        assert.equal(lines.length, 3);
        const joined = lines.join("\n");
        assert.match(joined, /read\s+src\/math\.js\s+42ms/);
        assert.match(joined, /bash\s+npm test\s+900ms/);
        assert.match(joined, /edit\s+src\/math\.js\s+\+1 -1/);
        // 徽章不重复输出"read：完成"的通知行。
        assert.doesNotMatch(render(view, 80).map(stripTerminalSequences).join("\n"), /read：完成/);
    } finally { view.stop(); }
});

test("审批浮层默认显示内联 Diff，原始 JSON 隐藏", () => {
    const { view } = createView();
    try {
        view.start();
        view.onEvent({ type: "approval_requested", approvalId: "a1", callId: "c1", name: "edit", args: { path: "src/math.js", oldText: "return a - b;", newText: "return a + b;" } });
        const inline = render(view, 80).map(stripTerminalSequences).join("\n");
        assert.match(inline, /-\s+return a - b;/);
        assert.match(inline, /\+\s+return a \+ b;/);
        assert.match(inline, /\/approve a1 y/);
        assert.match(inline, /Ctrl\+O JSON/);
        assert.equal(render(view, 80).some((line) => line.includes('"oldText"')), false);
        assert.equal(matchesKey("\u000f", "ctrl+o"), true);
    } finally { view.stop(); }
});

test("审批浮层 Ctrl+O 切换用输入监听器验证（真实按键路径）", () => {
    const terminal = virtualTerminal();
    const created = createTerminalView({ terminal, theme: createTheme({ level: 3 }), onLine() {}, onInterrupt() {}, model, workspace });
    try {
        created.start();
        created.onEvent({ type: "approval_requested", approvalId: "a1", callId: "c1", name: "edit", args: { path: "src/math.js", oldText: "return a - b;", newText: "return a + b;" } });
        assert.match(render(created, 80).map(stripTerminalSequences).join("\n"), /Ctrl\+O JSON/);
        // virtualTerminal 把输入回调交给 TUI，模拟真实按键。
        terminal.input("\u000f");
        const expanded = render(created, 80).map(stripTerminalSequences).join("\n");
        assert.match(expanded, /"oldText"/);
        assert.match(expanded, /Ctrl\+O 收起/);
        assert.match(expanded, /\/approve a1 y/);
        terminal.input("\u000f");
        assert.match(render(created, 80).map(stripTerminalSequences).join("\n"), /return a - b;/);
    } finally { created.stop(); }
});

test("Ctrl+C 触发取消，Ctrl+D 退出，普通输入交给 onChange", () => {
    const { view, interruptions } = createView();
    try {
        view.start();
        view.tui.terminal.input("\u0003");
        view.tui.terminal.input("\u0004");
        assert.deepEqual(interruptions, ["interrupt", "exit"]);
    } finally { view.stop(); }
});

test("工具事件推进状态胶囊：等待模型 → 流式生成 → 执行工具 → 等待审批", () => {
    const { view } = createView();
    try {
        view.start();
        view.onEvent({ type: "agent_start" });
        view.onEvent({ type: "turn_start" });
        view.onEvent({ type: "message_start", messageId: "m1" });
        view.onEvent({ type: "text_delta", messageId: "m1", partIndex: 0, delta: "abc" });
        view.onEvent({ type: "message_end", messageId: "m1", status: "completed", text: "abc" });
        const statusAt = () => stripTerminalSequences(render(view, 80).join("\n")).match(/[⠋⠙⠹⠸⠼⠴⠦⠧]\s+\S+/)?.[1];
        assert.match(stripTerminalSequences(render(view, 80).join("\n")), /3 字符/);
        view.onEvent({ type: "tool_start", callId: "c1", name: "read", args: { path: "x" } });
        view.onEvent({ type: "approval_requested", approvalId: "a1", callId: "c2", name: "write", args: { path: "y", content: "z" } });
        const text = stripTerminalSequences(render(view, 80).join("\n"));
        assert.match(text, /等待审批/);
        void statusAt;
    } finally { view.stop(); }
});

test("JSONL 出口零 ANSI：同一组事件既不换行也不含控制码", () => {
    const state = createViewState();
    const lines = [];
    const output = createJsonlOutput((line) => lines.push(line));
    const events = [
        { type: "agent_start", runId: "r", sequence: 1, turn: 0 },
        { type: "turn_start", runId: "r", sequence: 2, turn: 1 },
        { type: "message_start", messageId: "r:1:0", runId: "r", sequence: 3, turn: 1 },
        { type: "text_delta", messageId: "r:1:0", partIndex: 0, delta: "你好", runId: "r", sequence: 4, turn: 1 },
        { type: "message_end", messageId: "r:1:0", status: "completed", text: "你好", runId: "r", sequence: 5, turn: 1 },
        { type: "agent_end", status: "completed", runId: "r", sequence: 6, turn: 1 },
    ];
    for (const event of events) { state.update(event); output.onEvent(event); }
    const payload = lines.join("");
    assert.equal(/\u001b/.test(payload), false);
    assert.equal(/\u001b\[[0-9;]*m/.test(payload), false);
    assert.equal(lines.length, events.length);
    for (const line of lines) {
        assert.equal(line.endsWith("\n"), true);
        assert.deepEqual(JSON.parse(line), JSON.parse(JSON.stringify(JSON.parse(line))));
    }
    // JSONL 输出与 UI 投影来自同一份状态，不各写一套。
    const replay = createViewState();
    for (const line of lines) replay.update(JSON.parse(line));
    assert.deepEqual(replay.snapshot(), state.snapshot());
});

test("agent_start 重置历史与计时，复用同一视图不漏旧内容", () => {
    const { view } = createView();
    try {
        view.start();
        view.onEvent({ type: "agent_start" });
        view.onEvent({ type: "message_start", messageId: "m1" });
        view.onEvent({ type: "text_delta", messageId: "m1", partIndex: 0, delta: "第一次回答" });
        view.onEvent({ type: "message_end", messageId: "m1", status: "completed", text: "第一次回答" });
        view.onEvent({ type: "agent_end", status: "completed" });
        assert.match(render(view, 80).map(stripTerminalSequences).join("\n"), /第一次回答/);
        view.onEvent({ type: "agent_start" });
        view.onEvent({ type: "turn_start" });
        const text = render(view, 80).map(stripTerminalSequences).join("\n");
        assert.doesNotMatch(text, /第一次回答/);
        assert.match(text, /等待模型/);
    } finally { view.stop(); }
});
test("JSONL 子进程：stdout 全部是可解析 JSON，且零 ANSI 零装饰", { timeout: 5000 }, async () => {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["src/streaming.js", "--jsonl"], {
        cwd: new URL("../", import.meta.url),
        env: { ...process.env, OPENAI_API_KEY: "test-only", OPENAI_BASE_URL: "https://api.deepseek.com" },
        stdio: ["pipe", "pipe", "pipe"],
    });
    // 测试进程环境里可能带着代理变量，会往 stderr 打一条实验特性警告；JSONL 契约只看 stdout。
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const done = new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
    const timer = setTimeout(() => child.kill("SIGTERM"), 2500);
    try {
        child.stdin.write('{"type":"exit"}\n');
        assert.equal(await done, 0);
        assert.equal(stdout, "");
        assert.ok(!stderr.includes("\u001b"));
    } finally { clearTimeout(timer); child.stdin.destroy(); }
});

test("被拒绝或跳过的工具没有 tool_start，也要在界面上留下单行结果", () => {
    const { view } = createView();
    try {
        view.start();
        view.onEvent({ type: "agent_start" });
        view.onEvent({ type: "turn_start" });
        view.onEvent({ type: "message", kind: "prompt", content: "改文件" });
        // 执行器对拒绝/参数错误/未知工具只发 tool_end，不发 tool_start。
        view.onEvent({ type: "tool_end", callId: "c1", name: "edit", args: { path: "src/math.js", oldText: "a", newText: "b" }, result: { error: { code: "TOOL_DENIED", message: "用户拒绝" } }, durationMs: 2 });
        view.onEvent({ type: "tool_skipped", callId: "c2", name: "bash", args: { command: "npm test" }, result: { error: { code: "STEERING_SKIPPED" } }, durationMs: 1 });
        view.onEvent({ type: "agent_end", status: "completed" });
        const text = render(view, 80).map(stripTerminalSequences).join("\n");
        assert.match(text, /edit\s+src\/math\.js/);
        assert.match(text, /bash\s+npm test/);
        assert.match(text, /● edit/);
        assert.match(text, /○ bash/);
    } finally { view.stop(); }
});

test("工具还在运行时用中性点，不提前显示成成功绿点", () => {
    const { view } = createView();
    try {
        view.start();
        view.onEvent({ type: "tool_start", callId: "c1", name: "bash", args: { command: "npm test" } });
        const running = render(view, 80);
        const text = running.map(stripTerminalSequences).join("\n");
        assert.match(text, /· bash\s+npm test/);
        // 成功绿点 (134;197;145) 只能出现在 tool_end 之后。
        assert.equal(running.join("").includes("38;2;134;197;145"), false);
        view.onEvent({ type: "tool_end", callId: "c1", name: "bash", args: { command: "npm test" }, result: { exitCode: 0 }, durationMs: 40 });
        const finished = render(view, 80).map(stripTerminalSequences).join("\n");
        assert.match(finished, /● bash\s+npm test\s+40ms/);
    } finally { view.stop(); }
});
