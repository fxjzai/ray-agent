// 启动头卡的纯逻辑：块字符 Logo、渐变、窄屏退化、欢迎卡文本。
// 不 import 任何 TUI 组件，渲染结果可以直接单测（含 visibleWidth 断言）。

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const BLOCK = "█";
const TOP_HALF = "▀";
const BOTTOM_HALF = "▄";

// 5 行点阵字体。字母间距用一列空白，词间距用两列；"/" 致敬「反向加载」红色斜杠。
const GLYPHS = {
    R: ["1110", "1001", "1110", "1010", "1001"],
    A: ["0110", "1001", "1111", "1001", "1001"],
    Y: ["1001", "1001", "0110", "0110", "0110"],
    "/": ["00011", "00110", "00110", "01100", "11000"],
    G: ["0111", "1000", "1011", "1001", "0111"],
    E: ["1111", "1000", "1110", "1000", "1111"],
    N: ["1001", "1101", "1011", "1001", "1001"],
    T: ["1111", "0110", "0110", "0110", "0110"],
};

const FULL_WORD = ["R", "A", "Y", null, "/", null, "A", "G", "E", "N", "T"];
const SHORT_WORD = ["R", "A", "Y", null, "/"];

// 把字母序列展开成角色矩阵（null / "ink" / "signal"），让斜杠单独点亮信号红。
export function buildLogoMatrix(letters = FULL_WORD) {
    const rows = [];
    for (let row = 0; row < 5; row++) {
        const cells = [];
        for (const [index, letter] of letters.entries()) {
            if (letter === null) { cells.push(false, false); continue; }
            const columns = GLYPHS[letter]?.[row] ?? "";
            const role = letter === "/" ? "signal" : "ink";
            for (const column of columns) cells.push(column === "1" ? role : false);
            if (index < letters.length - 1 && letters[index + 1] !== null) cells.push(false);
        }
        rows.push(cells);
    }
    return rows;
}

// 字母保持克制的纸白微过渡，斜杠固定使用品牌信号红（支持布尔矩阵兼容调用）。
export function gradientCells(matrix, from, to, signalColor = from) {
    const width = Math.max(...matrix.map((row) => row.length));
    return matrix.map((row, rowIndex) => row.map((cell, columnIndex) => {
        if (!cell) return null;
        if (cell === "signal") return { ...signalColor };
        const ratio = width <= 1 ? 0 : columnIndex / (width - 1);
        const rowBias = (rowIndex / Math.max(1, matrix.length - 1)) * 0.12;
        const t = Math.min(1, ratio * 0.9 + rowBias);
        return {
            r: Math.round(from.r + (to.r - from.r) * t),
            g: Math.round(from.g + (to.g - from.g) * t),
            b: Math.round(from.b + (to.b - from.b) * t),
        };
    }));
}

// 半块字符上下拼两行：5 行点阵压成 3 行输出，纵向分辨率翻倍。
export function renderLogoLines(matrix, theme, width = 80) {
    const inkStart = theme.palette.accentAlt ?? theme.palette.text;
    const inkEnd = { r: 214, g: 208, b: 202 };
    const signal = theme.palette.signal ?? theme.palette.accent;
    const cells = gradientCells(matrix, inkStart, inkEnd, signal);
    if (!cells.length) return [];
    const lines = [];
    for (let row = 0; row < cells.length; row += 2) {
        const top = cells[row];
        const bottom = cells[row + 1] ?? [];
        const columns = Math.max(top.length, bottom.length);
        let line = "";
        for (let column = 0; column < columns; column++) {
            const upper = top[column] ?? null;
            const lower = bottom[column] ?? null;
            const sameColor = upper && lower && upper.r === lower.r && upper.g === lower.g && upper.b === lower.b;
            if (sameColor) line += theme.rgb(upper)(BLOCK);
            else if (upper && lower) line += `${theme.bgRgb(lower)(theme.rgb(upper)(TOP_HALF))}`;
            else if (upper) line += theme.rgb(upper)(TOP_HALF);
            else if (lower) line += theme.rgb(lower)(BOTTOM_HALF);
            else line += " ";
        }
        const trimmed = line.replace(/\s+$/, "");
        lines.push(visibleWidth(trimmed) > width ? truncateToWidth(trimmed, width, "") : trimmed);
    }
    return lines.filter((line) => stripAnsi(line).trim() !== "");
}

function stripAnsi(value) {
    return value.replace(/\u001b\[[0-9;]*m/g, "");
}

// 头卡宽度策略：<40 列退化为单行，40–63 列显示 RAY /，64+ 显示 RAY / AGENT。
export function logoVariant(width) {
    if (width < 40) return "plain";
    if (width < 64) return "short";
    return "full";
}

export function logoLines(theme, width) {
    const variant = logoVariant(width);
    const signal = theme.signal ?? theme.accent;
    if (variant === "plain") return [`${theme.bold(theme.text("RAY"))}${signal(" / ")}${theme.bold(theme.text("AGENT"))}`];
    return renderLogoLines(buildLogoMatrix(variant === "short" ? SHORT_WORD : FULL_WORD), theme, width);
}

// 卡片里的信息行按终端宽度裁剪，标签与值分色，窄屏也不会把中文挤到下一行。
function infoLine(theme, label, value, width) {
    const line = `${theme.muted(label)}  ${theme.text(value)}`;
    return visibleWidth(line) > width ? truncateToWidth(line, width, "") : line;
}

export function welcomeLines({ theme, model, workspace, thread, width, commands = [] }) {
    const rule = theme.dim("─".repeat(Math.max(0, Math.min(width, 72))));
    const lines = [rule, ""];
    lines.push(...logoLines(theme, width));
    lines.push("");
    lines.push(infoLine(theme, "模型", model, width));
    lines.push(infoLine(theme, "工作区", workspace, width));
    if (thread) lines.push(infoLine(theme, "会话", thread, width));
    if (commands.length) lines.push(infoLine(theme, "命令", commands.join("  "), width));
    const keys = [[theme.bold(theme.text("Ctrl+C")), theme.muted("取消")], [theme.bold(theme.text("Ctrl+D")), theme.muted("退出")]]
        .map(([key, label]) => `${key} ${label}`).join(theme.muted("  ·  "));
    lines.push(infoLine(theme, "快捷键", keys, width));
    lines.push("", rule);
    return lines;
}

// 底部快捷键提示栏：按可用宽度逐条试放，放不下的就不显示，保证永远是单行。
export function shortcutHint(theme, width = 80) {
    const pairs = [["y/n", "审批"], ["Tab", "排队/插话"], ["/context", "请求"], ["Ctrl+C", "取消"], ["Ctrl+D", "退出"]];
    const separator = theme.muted("  ·  ");
    const rendered = [];
    for (const [key, label] of pairs) {
        const candidate = [...rendered, `${theme.bold(theme.text(key))} ${theme.muted(label)}`];
        if (visibleWidth(candidate.join(separator)) > width) break;
        rendered.push(candidate.at(-1));
    }
    return rendered.join(separator);
}