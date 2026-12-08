// 终端界面：Pi TUI 主屏模式，可以滚回历史，不接管备用屏。
// 只依赖 @earendil-works/pi-tui 的公开组件；事件与渲染之间的状态在 view-state 里。
// 每个区块都是一个"按当前宽度现算"的 Component，render(width) 才是权威宽度来源。
import {
    Container, Input, Markdown, ProcessTerminal, Text, TuiMainScreen,
    hyperlink, matchesKey, truncateToWidth,
} from "@earendil-works/pi-tui";
import { createViewState } from "./view-state.js";
import { createTheme } from "./theme.js";
import { shortcutHint, welcomeLines } from "./logo.js";
import { SPINNER_FRAMES, statusLine } from "./status-line.js";
import { toolSummaryLine } from "./tool-summary.js";
import { approvalCardLines } from "./approval-card.js";
import { toggleSendMode } from "./terminal-command.js";

const SPINNER_INTERVAL_MS = 120;
const GUTTER = 2;
const HAS_ANSI = /\u001b\[[0-9;]*m/;

// 内容随宽度变化的纯文本块：缓存内容与宽度，只有变化时才重新构造 Text。
class Block {
    constructor(renderText) {
        this.renderText = renderText;
        this.content = null;
        this.width = -1;
        this.inner = null;
    }
    invalidate() { this.content = null; this.width = -1; this.inner = null; }
    render(width) {
        const content = this.renderText(width);
        if (content !== this.content || width !== this.width) {
            this.content = content;
            this.width = width;
            this.inner = new Text(content, 0, 0);
        }
        return this.inner.render(width);
    }
}

// Markdown 主题：暗色、低饱和，代码块用暗底，标题用冷色。
export function markdownTheme(theme) {
    // 主题字段必须是 (text) => styled，颜色工厂只接受颜色本身，这里先组合。
    const heading = (text) => theme.bold(theme.accent(text));
    // NO_COLOR 时装饰也必须退化，不能偷偷塞回 ANSI。
    const decorate = (open, close) => (text) => (theme.enabled ? `${open}${text}${close}` : text);
    return {
        heading,
        link: theme.accent,
        linkUrl: theme.dim,
        code: theme.code,
        codeBlock: theme.text,
        codeBlockBorder: theme.dim,
        quote: theme.muted,
        quoteBorder: theme.dim,
        hr: theme.dim,
        listBullet: theme.muted,
        bold: theme.bold,
        italic: decorate("\u001b[3m", "\u001b[23m"),
        strikethrough: decorate("\u001b[9m", "\u001b[29m"),
        underline: decorate("\u001b[4m", "\u001b[24m"),
        codeBlockIndent: "  ",
    };
}

// 路径链接：OSC 8 对不支持的终端只是纯文本，不会漏出控制码。
export function linkedPath(theme, path, workspaceRoot) {
    const shown = workspaceRoot && path.startsWith(`${workspaceRoot}/`) ? path.slice(workspaceRoot.length + 1) : path;
    return hyperlink(theme.muted(shown), `file://${encodeURI(path)}`);
}

// 一条历史条目。助手回答完成后换 Markdown；流式期间用 Text，不让每个 delta 都跑一次解析。
// 工具条目折叠成单行徽章，状态从 running 变成 ok/skipped/failed 时原位替换。
export class EntryView {
    constructor({ entry, theme, workspaceRoot }) {
        this.kind = entry.kind;
        this.messageId = entry.messageId;
        this.callId = entry.callId;
        this.name = entry.name;
        this.args = entry.args;
        this.text = entry.text;
        this.title = entry.title;
        this.lines = entry.lines;
        this.renderLines = entry.renderLines;
        this.status = entry.status;
        this.result = entry.result;
        this.durationMs = entry.durationMs;
        this.theme = theme;
        this.workspaceRoot = workspaceRoot;
        this.inner = null;
        this.width = -1;
    }
    static signature(entry) {
        return `${entry.kind}|${entry.status ?? ""}|${entry.text ?? ""}|${entry.name ?? ""}`;
    }
    update(entry) {
        if (entry.text !== this.text || entry.status !== this.status || entry.result !== this.result || entry.durationMs !== this.durationMs
            || entry.title !== this.title || entry.lines !== this.lines || entry.renderLines !== this.renderLines) {
            this.text = entry.text;
            this.title = entry.title;
            this.lines = entry.lines;
            this.renderLines = entry.renderLines;
            this.status = entry.status;
            this.result = entry.result;
            this.durationMs = entry.durationMs;
            this.inner = null;
        }
    }
    invalidate() { this.inner = null; this.width = -1; }
    component(width) {
        const theme = this.theme;
        if (this.kind === "user") return new Text(`${theme.accent(theme.bold("你"))}  ${theme.text(this.text)}`, GUTTER, 0);
        if (this.kind === "assistant") {
            if (this.status === "completed") return new Markdown(this.text, GUTTER, 0, markdownTheme(theme), { color: theme.text });
            const suffix = this.status && this.status !== "streaming" ? `\n${theme.warning(`[未完成：${this.status}]`)}` : "";
            return new Text(`${theme.info(theme.bold("AI"))}  ${theme.text(this.text)}${suffix}`, GUTTER, 0);
        }
        if (this.kind === "tool") {
            return new Text(toolSummaryLine({
                theme, name: this.name, args: this.args, result: this.result, durationMs: this.durationMs,
                // 运行中的调用用中性点，不能提前显示成"成功"。
                status: this.status,
                type: this.status === "skipped" ? "tool_skipped" : "tool_end",
            }, width - GUTTER), GUTTER, 0);
        }
        // /context、/usage 这类透视报告：支持按当前列宽动态排版的彩色面板（如 10×10 网格）与纯文本灰阶面板。
        if (this.kind === "panel") {
            const title = `${theme.bold(theme.accent(this.title ?? "报告"))}`;
            const rawLines = typeof this.renderLines === "function"
                ? this.renderLines(Math.max(16, width - GUTTER - 2), theme)
                : (this.lines ?? []);
            const body = rawLines.map((line) => {
                const truncated = truncateToWidth(`  ${line}`, width - GUTTER, "…");
                return HAS_ANSI.test(line) ? truncated : theme.dim(truncated);
            });
            return new Text([title, ...body].join("\n"), GUTTER, 0);
        }
        return new Text(theme.dim(`· ${this.text}`), GUTTER, 0);
    }
    render(width) {
        if (!this.inner || width !== this.width) { this.inner = this.component(width); this.width = width; }
        return this.inner.render(width);
    }
}

export function createTerminalView({
    onLine, onInterrupt, onTab, terminal = new ProcessTerminal(),
    model = process.env.MODEL_NAME || "deepseek-v4-flash",
    workspace = process.cwd(),
    thread = null,
    env = process.env,
    theme = createTheme({ env }),
    spinner = { intervalMs: SPINNER_INTERVAL_MS },
} = {}) {
    // 输出被管道接走时强制无色：不能把 ANSI 写进别人的日志或文件。
    const resolvedTheme = terminal.isTTY === false ? createTheme({ env, level: 0 }) : theme;
    const tui = new TuiMainScreen(terminal);
    const state = createViewState();
    let threadLabel = thread;
    const welcome = new Block((width) => welcomeLines({
        theme: resolvedTheme, model, workspace: displayWorkspace(workspace), thread: threadLabel, width,
    }).join("\n"));
    const transcript = new Container();
    const approvals = new Block((width) => {
        const snapshot = state.snapshot();
        const pending = snapshot.approvals;
        if (!pending.length) return "";
        return pending.map((approval) => approvalCardLines({
            theme: resolvedTheme, approval, width, expanded: expandedApproval === approval.approvalId, pendingCount: pending.length,
        }).join("\n")).join("\n\n");
    });
    const status = new Block((width) => {
        const snapshot = state.snapshot();
        return statusLine({ theme: resolvedTheme, snapshot, elapsedMs: elapsed(snapshot), frame, width });
    });
    const shortcuts = new Block((width) => {
        const rule = resolvedTheme.dim("─".repeat(Math.max(0, Math.min(width, 72))));
        return `${rule}\n${shortcutHint(resolvedTheme, width)}`;
    });
    // 状态通知（审批结果、取消原因、任务错误）；工具结果已经在条目流里用徽章表达。
    const tail = new Block((width) => {
        const snapshot = state.snapshot();
        const lines = [];
        for (const entry of snapshot.entries) {
            if (entry.kind !== "notice") continue;
            lines.push(resolvedTheme.dim(truncateToWidth(`· ${entry.text}`, width - GUTTER, "…")));
        }
        return lines.join("\n");
    });
    const promptMark = (resolvedTheme.signal ?? resolvedTheme.accent)("› ");
    // 提示符随「排队 / 插话」模式变化；空闲时保持简洁的 ›。
    const idleMark = promptMark;
    const modeMark = (mode) => `${promptMark}${(resolvedTheme.signal ?? resolvedTheme.accent)(mode === "steer" ? "[插话 ⇥切排队] " : "[排队 ⇥切插话] ")}`;
    const hintFor = (mode, pending, running) => pending
        ? "y 批准 · n 拒绝 · n! 全部拒绝 · Ctrl+O JSON"
        : running ? `无斜杠发送：${mode === "steer" ? "插话" : "排队"}中 · Tab 切换` : "任务，或 /threads /resume /context /usage /cancel /exit";
    const input = new Input({ prompt: promptMark, placeholder: hintFor("follow_up", 0, false), placeholderStyle: resolvedTheme.muted });
    const entries = [];
    let frame = 0;
    let timer = null;
    let expandedApproval = null;
    let startedAt = null;
    let endedAt = null;
    let sendMode = "follow_up";
    let lastPlaceholder = null;

    tui.addChild(welcome);
    tui.addChild(transcript);
    tui.addChild(tail);
    tui.addChild(approvals);
    tui.addChild(status);
    tui.addChild(shortcuts);
    tui.addChild(input);
    tui.setFocus(input);

    // 输入框提示与模式徽标只在快照/模式变化时改，避免每个 delta 都重设组件。
    function syncPrompt() {
        const snapshot = state.snapshot();
        const pending = snapshot.approvals.length;
        const running = !["idle", "done"].includes(snapshot.phase);
        const placeholder = hintFor(sendMode, pending, running);
        if (placeholder !== lastPlaceholder) { input.placeholder = placeholder; lastPlaceholder = placeholder; }
        input.prompt = running ? modeMark(sendMode) : idleMark;
    }

    input.onSubmit = (value) => { input.setValue(""); onLine(value); };
    tui.addInputListener((data) => {
        // Tab 只在运行中切换「排队 / 插话」，空闲时不吞键。
        if (matchesKey(data, "tab")) {
            const snapshot = state.snapshot();
            if (["idle", "done"].includes(snapshot.phase)) return undefined;
            sendMode = toggleSendMode(sendMode);
            syncPrompt();
            onTab?.(sendMode);
            tui.requestRender();
            return { consume: true };
        }
        if (matchesKey(data, "ctrl+o")) {
            const pending = state.snapshot().approvals;
            if (pending.length) {
                expandedApproval = expandedApproval === pending[0].approvalId ? null : pending[0].approvalId;
                approvals.invalidate();
                tui.requestRender();
                return { consume: true };
            }
            return undefined;
        }
        if (matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+d")) {
            onInterrupt(matchesKey(data, "ctrl+d") ? "exit" : "interrupt");
            return { consume: true };
        }
        return undefined;
    });

    function startSpinner() {
        if (timer !== null) return;
        timer = setInterval(() => {
            const snapshot = state.snapshot();
            if (snapshot.phase === "idle" || snapshot.phase === "done") { stopSpinner(); return; }
            frame = (frame + 1) % SPINNER_FRAMES.length;
            status.invalidate();
            tui.requestRender();
        }, spinner.intervalMs);
        timer.unref?.();
    }
    function stopSpinner() {
        if (timer !== null) { clearInterval(timer); timer = null; }
    }
    function elapsed(snapshot) {
        if (startedAt === null) return 0;
        if (snapshot.phase === "done") return (endedAt ?? startedAt) - startedAt;
        return Date.now() - startedAt;
    }

    let tailSignature = null;

    // 历史区按条目顺序对齐：用户输入、助手回答、工具徽章都在这里；
// 通知单独放在末尾块，不参与条目流的顺序。
    function syncTranscript() {
        const rawEntries = state.rawEntries ? state.rawEntries() : state.snapshot().entries;
        const visible = rawEntries.filter((entry) => entry.kind !== "notice");
        while (entries.length > visible.length) transcript.removeChild(entries.pop());
        visible.forEach((entry, index) => {
            const view = entries[index];
            if (view) { view.update(entry); return; }
            const created = new EntryView({ entry, theme: resolvedTheme, workspaceRoot: workspace });
            entries.push(created);
            transcript.addChild(created);
        });
        // 末尾块只在快照内容变化时重建，避免每帧重排历史。
        const signature = JSON.stringify(rawEntries.filter((entry) => entry.kind === "notice").map((entry) => entry.text));
        if (signature !== tailSignature) { tailSignature = signature; tail.invalidate(); }
    }

    function refresh() {
        const snapshot = state.snapshot();
        if (snapshot.phase === "waiting" && startedAt === null) startedAt = Date.now();
        if (snapshot.phase === "done" && endedAt === null) endedAt = Date.now();
        if (snapshot.phase === "idle") { startedAt = null; endedAt = null; }
        syncTranscript();
        syncPrompt();
        approvals.invalidate();
        status.invalidate();
        shortcuts.invalidate();
        if (snapshot.phase === "idle" || snapshot.phase === "done") stopSpinner(); else startSpinner();
        tui.requestRender();
    }

    return {
        onEvent(event) {
            if (event.type === "agent_start") {
                startedAt = Date.now(); endedAt = null; frame = 0; expandedApproval = null;
                // 每次新任务回到默认的「排队」，避免上一轮的模式悄悄延续。
                sendMode = "follow_up";
                entries.length = 0; transcript.clear(); tailSignature = null; tail.invalidate();
            }
            state.update(event);
            if (event.type === "agent_end") endedAt = Date.now();
            refresh();
        },
        notice(text) { state.notice(text); refresh(); },
        // /context、/usage、/threads、/resume 这类多行报告进入条目流，随历史一起滚动。
        report(title, lines, renderLines) { state.report(title, lines, renderLines); refresh(); },
        setThread(label) { threadLabel = label; welcome.invalidate(); tui.requestRender(); },
        start() { refresh(); tui.start(); },
        stop() { stopSpinner(); tui.stop(); },
        // 无真实终端也能对输入保持、布局和宽度做定向测试。
        tui, input, state, theme: resolvedTheme,
        get sendMode() { return sendMode; },
    };
}

// 路径太长时只显示 ~ 缩写，头卡和底部一致。
function displayWorkspace(workspace) {
    return String(workspace).replace(/^\/Users\/[^/]+/, "~");
}