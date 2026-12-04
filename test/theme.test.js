import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import {
    PALETTE, createTheme, detectColorLevel, rgbToAnsi256, toRgbColor,
} from "../src/ui/theme.js";
import { buildLogoMatrix, logoLines, logoVariant, shortcutHint, welcomeLines } from "../src/ui/logo.js";
import { statusLine, formatCount, formatElapsed, SPINNER_FRAMES } from "../src/ui/status-line.js";
import { countLines, lineDelta, toolDetail, toolSummaryLine, formatDuration, toolStatus } from "../src/ui/tool-summary.js";
import { approvalCardLines } from "../src/ui/approval-card.js";
import { collapseDiff, diffStats, lcsDiff, renderDiff } from "../src/ui/diff.js";

const ANSI = /\u001b\[[0-9;]*m/;

test("颜色能力按 NO_COLOR、COLORTERM、TERM 顺序探测", () => {
    assert.equal(detectColorLevel({}), 1);
    assert.equal(detectColorLevel({ NO_COLOR: "1", COLORTERM: "truecolor" }), 0);
    assert.equal(detectColorLevel({ NO_COLOR: "" }), 1);
    assert.equal(detectColorLevel({ TERM: "dumb", COLORTERM: "truecolor" }), 0);
    assert.equal(detectColorLevel({ COLORTERM: "truecolor" }), 3);
    assert.equal(detectColorLevel({ COLORTERM: "24bit" }), 3);
    assert.equal(detectColorLevel({ TERM: "xterm-256color" }), 2);
    assert.equal(detectColorLevel({ FORCE_COLOR: "0", COLORTERM: "truecolor" }), 0);
});

test("颜色解析支持数组、hex 与已解析对象，256 色量化覆盖两端", () => {
    assert.deepEqual(toRgbColor("#7aa2f7"), { r: 122, g: 162, b: 247 });
    assert.deepEqual(toRgbColor("#abc"), { r: 170, g: 187, b: 204 });
    assert.deepEqual(toRgbColor([300, -5, 12.6]), { r: 255, g: 0, b: 13 });
    assert.deepEqual(toRgbColor({ r: 1, g: 2, b: 3 }), { r: 1, g: 2, b: 3 });
    assert.throws(() => toRgbColor("not-a-color"), /无法识别/);
    assert.equal(rgbToAnsi256({ r: 0, g: 0, b: 0 }), 16);
    assert.equal(rgbToAnsi256({ r: 255, g: 255, b: 255 }), 231);
    assert.ok(rgbToAnsi256({ r: 128, g: 128, b: 128 }) >= 232);
});

test("真彩色输出 38;2，256 色输出 38;5，NO_COLOR 输出纯文本", () => {
    const trueColor = createTheme({ level: 3 });
    assert.match(trueColor.accent("x"), /^\u001b\[38;2;224;132;98mx\u001b\[0m$/);
    assert.match(trueColor.signal("/"), /^\u001b\[38;2;255;59;63m\/\u001b\[0m$/);
    const palette = createTheme({ level: 2 });
    assert.match(palette.accent("x"), /^\u001b\[38;5;\d+mx\u001b\[0m$/);
    const plain = createTheme({ level: 0 });
    assert.equal(plain.accent("x"), "x");
    assert.equal(plain.signal("/"), "/");
    assert.equal(plain.pill("空闲"), " 空闲 ");
    assert.equal(plain.badge("edit"), "[edit]");
    assert.equal(plain.code("x"), "`x`");
    assert.equal(ANSI.test(plain.text("正文")), false);
});

test("胶囊与行内代码不被截成半个词，宽度断言可直接比较", () => {
    for (const level of [3, 2, 0]) {
        const theme = createTheme({ level });
        assert.equal(visibleWidth(theme.pill("等待审批")), 10);
        assert.equal(visibleWidth(theme.badge("edit", PALETTE.info)), 6);
        assert.equal(visibleWidth(theme.code("a - b")), 7);
    }
});

test("Logo 点阵全名 47 列含信号红斜杠，短名 21 列，半块字符纵向压缩", () => {
    assert.equal(buildLogoMatrix()[0].length, 47);
    assert.equal(buildLogoMatrix(["R", "A", "Y"])[0].length, 14);
    const theme = createTheme({ level: 3 });
    const full = logoLines(theme, 80);
    const short = logoLines(theme, 40);
    const plain = logoLines(theme, 20);
    assert.equal(full.length, 3);
    assert.equal(short.length, 3);
    assert.equal(plain.length, 1);
    assert.match(full.join("\n"), /255;59;63/);
    assert.match(plain[0], /255;59;63/);
    assert.equal(logoVariant(39), "plain");
    assert.equal(logoVariant(40), "short");
    assert.equal(logoVariant(64), "full");
    for (const [lines, width] of [[full, 80], [short, 40], [plain, 20]]) {
        for (const line of lines) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    }
});

test("欢迎卡在 20/40/80 列都不溢出，且保留模型与工作区信息", () => {
    for (const level of [3, 0]) {
        const theme = createTheme({ level });
        for (const width of [20, 40, 80]) {
            const lines = welcomeLines({ theme, model: "deepseek-v4-flash", workspace: "~/proj/ray-agent/workspace/demo-project", width, commands: ["/steer /follow /approve /cancel /exit"] });
            for (const line of lines) assert.ok(visibleWidth(line) <= width, `${level}/${width}: ${line}`);
            const text = lines.map(stripTerminalSequences).join("\n");
            assert.match(text, /deepseek-v4-flash|deepseek-v4-fl/);
            assert.match(text, /工作区/);
        }
    }
});

test("快捷键提示栏按宽度逐条试放，永远是单行", () => {
    const theme = createTheme({ level: 3 });
    for (const width of [20, 40, 64, 80]) {
        const line = shortcutHint(theme, width);
        assert.ok(visibleWidth(line) <= width);
        assert.equal(visibleWidth(line) > 0, true);
        assert.equal(stripTerminalSequences(line).includes("\n"), false);
    }
    assert.match(stripTerminalSequences(shortcutHint(theme, 80)), /Ctrl\+D/);
    assert.doesNotMatch(stripTerminalSequences(shortcutHint(theme, 20)), /Ctrl\+D/);
});

test("状态栏丢弃顺序是统计优先、计时最后，胶囊永不被截", () => {
    const theme = createTheme({ level: 3 });
    const snapshot = { phase: "approval", characters: 12345, queued: 2, outcome: undefined };
    for (const width of [20, 40, 80]) {
        const line = statusLine({ theme, snapshot, elapsedMs: 65000, frame: 3, width });
        assert.ok(visibleWidth(line) <= width, `${width} overflow`);
        const text = stripTerminalSequences(line);
        assert.ok(!text.endsWith(":") && !text.endsWith("0"), `${width} 截断了计时: ${text}`);
    }
    const narrow = stripTerminalSequences(statusLine({ theme, snapshot, elapsedMs: 65000, frame: 0, width: 20 }));
    assert.match(narrow, /审批/);
    assert.doesNotMatch(narrow, /排队/);
    const wide = stripTerminalSequences(statusLine({ theme, snapshot, elapsedMs: 65000, frame: 0, width: 80 }));
    assert.match(wide, /01:05/);
    assert.match(wide, /排队 2/);
});

test("状态栏在完成态给出任务结果，动画帧循环", () => {
    const theme = createTheme({ level: 0 });
    const line = stripTerminalSequences(statusLine({ theme, snapshot: { phase: "done", outcome: "cancelled", characters: 3 }, elapsedMs: 2000, frame: 0, width: 80 }));
    assert.match(line, /任务结束/);
    assert.match(line, /cancelled/);
    assert.equal(SPINNER_FRAMES.length, 8);
    assert.equal(formatElapsed(0), "00:00");
    assert.equal(formatElapsed(61_000), "01:01");
    assert.equal(formatCount(999), "999");
    assert.equal(formatCount(1500), "1.5k");
    assert.equal(formatCount(12_000), "12k");
});

test("工具单行摘要包含路径、耗时与增减，宽度超限时截断而不换行", () => {
    const theme = createTheme({ level: 3 });
    const cases = [
        { name: "read", args: { path: "src/math.js" }, result: { lineCount: 3 }, durationMs: 42.4, type: "tool_end" },
        { name: "edit", args: { path: "src/math.js", oldText: "return a - b;", newText: "return a + b;" }, result: { ok: true }, durationMs: 12, type: "tool_end" },
        { name: "bash", args: { command: "npm test" }, result: { error: { code: "TOOL_DENIED", message: "no" } }, durationMs: 3, type: "tool_end" },
        { name: "read", args: { path: "src/math.js" }, result: { error: { code: "STEERING_SKIPPED" } }, durationMs: 1, type: "tool_skipped" },
    ];
    for (const width of [20, 40, 80]) {
        for (const entry of cases) {
            const line = toolSummaryLine({ theme, ...entry }, width);
            assert.ok(visibleWidth(line) <= width, `${width}: ${stripTerminalSequences(line)}`);
            assert.equal(stripTerminalSequences(line).includes("\n"), false);
        }
    }
    const edit = stripTerminalSequences(toolSummaryLine({ theme, ...cases[1] }, 80));
    assert.match(edit, /src\/math\.js/);
    assert.match(edit, /\+1 -1/);
    assert.match(edit, /12ms/);
    assert.match(edit, /●/);
    assert.equal(toolStatus({ type: "tool_end", result: { error: { code: "STEERING_SKIPPED" } } }), "skipped");
    assert.equal(toolStatus({ type: "tool_end", result: { error: { code: "TOOL_DENIED" } } }), "failed");
    assert.equal(toolStatus({ type: "tool_end", result: { ok: true } }), "ok");
    assert.equal(formatDuration(0), "<10ms");
    assert.equal(formatDuration(999), "999ms");
    assert.equal(formatDuration(1500), "1.5s");
    assert.equal(formatDuration(61_000), "1m01s");
    assert.equal(formatDuration(undefined), "");
    assert.equal(countLines("a\nb\n"), 2);
    assert.equal(countLines(""), 0);
    assert.deepEqual(lineDelta("a\nb", "a\nc"), { added: 1, removed: 1 });
    assert.equal(toolDetail("bash", { command: "npm test\nrm -rf /" }), "npm test");
});

test("LCS 差分给出最小增删，空行与尾部换行不被当成新增", () => {
    assert.deepEqual(lcsDiff("a\nb\nc", "a\nB\nc").map((entry) => entry.type), ["same", "del", "add", "same"]);
    assert.deepEqual(lcsDiff("", "a\n"), [{ type: "add", text: "a" }]);
    assert.deepEqual(lcsDiff("a\n", ""), [{ type: "del", text: "a" }]);
    assert.deepEqual(lcsDiff("", ""), []);
    const { added, removed } = diffStats(lcsDiff("x\ny\nz", "x\nZ\nz\nw"));
    assert.equal(added, 2);
    assert.equal(removed, 1);
    // 超过 MAX_LINES 后退化成整段替换，保证响应时间。
    const long = Array.from({ length: 300 }, (_, index) => `line${index}`).join("\n");
    const fallback = lcsDiff(long, `${long}\nextra`);
    assert.equal(fallback.filter((entry) => entry.type === "same").length, 0);
});

test("上下文折叠只保留改动行附近，并报告省略行数", () => {
    const oldText = Array.from({ length: 40 }, (_, index) => `line${index}`).join("\n");
    const newText = oldText.replace("line20", "changed");
    const collapsed = collapseDiff(lcsDiff(oldText, newText), 2);
    assert.ok(collapsed.some((entry) => entry.type === "skip"));
    assert.ok(collapsed.some((entry) => entry.type === "del" && entry.text === "line20"));
    assert.ok(collapsed.some((entry) => entry.type === "add" && entry.text === "changed"));
    const rows = collapsed.filter((entry) => entry.type !== "skip").length;
    // 改动行前后各 2 行，加上删除行与新增行本身。
    assert.equal(rows, 6);
});

test("Diff 渲染红删绿增，行数超限时明确提示未显示内容", () => {
    const theme = createTheme({ level: 3 });
    renderDiff({ theme, oldText: "a\nb", newText: "a\nc", width: 80 });
    for (const width of [20, 40, 80]) {
        const { lines, stats } = renderDiff({ theme, oldText: "export function add(a, b) {\n    return a - b;\n}", newText: "export function add(a, b) {\n    return a + b;\n}", width });
        for (const line of lines) assert.ok(visibleWidth(line) <= width);
        assert.deepEqual(stats, { added: 1, removed: 1 });
        const text = lines.map(stripTerminalSequences).join("\n");
        assert.match(text, /-\s+return a - b;/);
        assert.match(text, /\+\s+return a \+ b;/);
    }
    // 颜色级别 3 时删除行用红色、新增行用绿色；级别 0 只保留符号。
    const colored = renderDiff({ theme, oldText: "a", newText: "b", width: 80 }).lines;
    assert.match(colored[0], /\u001b\[38;2;255;77;79m/);
    assert.match(colored[1], /\u001b\[38;2;134;197;145m/);
    const plainLines = renderDiff({ theme: createTheme({ level: 0 }), oldText: "a", newText: "b", width: 80 }).lines;
    assert.deepEqual(plainLines, ["- a", "+ b"]);
    const many = Array.from({ length: 60 }, (_, index) => `line${index}`).join("\n");
    const limited = renderDiff({ theme, oldText: many, newText: many.replace("line30", "changed"), width: 80, maxRows: 6 });
    assert.ok(limited.lines.length <= 6);
    assert.match(limited.lines.map(stripTerminalSequences).join("\n"), /还有 .* 行未显示/);
});

const editApproval = {
    approvalId: "a10", callId: "c1", name: "edit",
    args: { path: "src/math.js", oldText: "export function add(a, b) {\n    return a - b;\n}", newText: "export function add(a, b) {\n    return a + b;\n}" },
};

test("审批卡片在 20/40/80 列都保留票号与显式 y/n", () => {
    for (const level of [3, 0]) {
        const theme = createTheme({ level });
        for (const width of [20, 40, 80]) {
            const lines = approvalCardLines({ theme, approval: editApproval, width });
            for (const line of lines) assert.ok(visibleWidth(line) <= width, `${level}/${width}: ${line}`);
            const text = lines.map(stripTerminalSequences).join("\n");
            assert.match(text, /\/approve a10 y/);
            assert.match(text, /\/approve a10 n/);
            // 行号与差异摘要任何宽度都要在；正文在窄屏允许截断。
            assert.match(text, /src\/math/);
            assert.match(text, /\+1 -1/);
            assert.match(text, /-\s+\S/);
            assert.match(text, /\+\s+\S/);
        }
        const wide = approvalCardLines({ theme, approval: editApproval, width: 80 }).map(stripTerminalSequences).join("\n");
        assert.match(wide, /return a - b;/);
        assert.match(wide, /return a \+ b;/);
    }
});

test("审批卡片可切换原始 JSON，超长内容明确提示而不是静默省略", () => {
    const theme = createTheme({ level: 3 });
    const expanded = approvalCardLines({ theme, approval: editApproval, width: 80, expanded: true });
    const text = expanded.map(stripTerminalSequences).join("\n");
    assert.match(text, /"oldText"/);
    assert.match(text, /"newText"/);
    assert.match(text, /Ctrl\+O 收起/);
    const bash = { approvalId: "a2", name: "bash", args: { command: "npm test\nrm -rf /" } };
    const bashText = approvalCardLines({ theme, approval: bash, width: 80 }).map(stripTerminalSequences).join("\n");
    assert.match(bashText, /\$ npm test/);
    assert.match(bashText, /\$ rm -rf \//);
    const write = { approvalId: "a3", name: "write", args: { path: "new.txt", content: "a\nb\n" } };
    const writeText = approvalCardLines({ theme, approval: write, width: 80 }).map(stripTerminalSequences).join("\n");
    assert.match(writeText, /new\.txt\s+\+2 行/);
    const huge = { approvalId: "a4", name: "write", args: { path: "big.txt", content: Array.from({ length: 60 }, (_, index) => `row${index}`).join("\n") } };
    const hugeLines = approvalCardLines({ theme, approval: huge, width: 80, maxRows: 10 });
    assert.ok(hugeLines.length <= 10);
    assert.match(hugeLines.map(stripTerminalSequences).join("\n"), /还有 \d+ 行/);
});