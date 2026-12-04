// 极简 LCS 行级 Diff，只服务终端展示；不是 git diff 的替代品，也不做二次编码。
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const MAX_LINES = 240;
const MAX_CELLS = 40_000;

// 逐行切分；统一换行符后再去掉尾部空行，避免把文件最后那个换行当新增行。
export function splitLines(text) {
    if (typeof text !== "string" || text === "") return [];
    return text.replace(/\r\n/g, "\n").split("\n").filter((line, index, all) => !(index === all.length - 1 && line === ""));
}

// O(n*m) 的 LCS；行数或格子数超限就退化成"整段删除 + 整段新增"，保证响应时间可控。
export function lcsDiff(oldText, newText) {
    const oldLines = splitLines(oldText);
    const newLines = splitLines(newText);
    if (oldLines.length > MAX_LINES || newLines.length > MAX_LINES || oldLines.length * newLines.length > MAX_CELLS) {
        return [
            ...oldLines.map((line) => ({ type: "del", text: line })),
            ...newLines.map((line) => ({ type: "add", text: line })),
        ];
    }
    const rows = oldLines.length;
    const columns = newLines.length;
    // 从后往前填表，回溯时直接取下一格。
    const table = Array.from({ length: rows + 1 }, () => new Uint16Array(columns + 1));
    for (let row = rows - 1; row >= 0; row--) {
        for (let column = columns - 1; column >= 0; column--) {
            table[row][column] = oldLines[row] === newLines[column]
                ? table[row + 1][column + 1] + 1
                : Math.max(table[row + 1][column], table[row][column + 1]);
        }
    }
    const result = [];
    let row = 0;
    let column = 0;
    while (row < rows && column < columns) {
        if (oldLines[row] === newLines[column]) {
            result.push({ type: "same", text: oldLines[row] });
            row++; column++;
        } else if (table[row + 1][column] >= table[row][column + 1]) {
            result.push({ type: "del", text: oldLines[row] });
            row++;
        } else {
            result.push({ type: "add", text: newLines[column] });
            column++;
        }
    }
    while (row < rows) result.push({ type: "del", text: oldLines[row++] });
    while (column < columns) result.push({ type: "add", text: newLines[column++] });
    return result;
}

export function diffStats(entries) {
    return {
        added: entries.filter((entry) => entry.type === "add").length,
        removed: entries.filter((entry) => entry.type === "del").length,
    };
}

// 上下文折叠：只保留改动行前后各 context 行，中间用省略行占位。
export function collapseDiff(entries, context = 2) {
    const keep = new Set();
    entries.forEach((entry, index) => {
        if (entry.type === "same") return;
        for (let offset = -context; offset <= context; offset++) {
            const target = index + offset;
            if (target >= 0 && target < entries.length) keep.add(target);
        }
    });
    const output = [];
    let skipped = 0;
    entries.forEach((entry, index) => {
        if (keep.has(index)) {
            if (skipped > 0) { output.push({ type: "skip", text: `${skipped} 行未改动` }); skipped = 0; }
            output.push(entry);
        } else skipped++;
    });
    if (skipped > 0) output.push({ type: "skip", text: `${skipped} 行未改动` });
    return output;
}

// 渲染成带符号的彩行。maxRows 限制总行数，超出时截断并给出提示。
export function renderDiff({ theme, oldText, newText, width = 80, maxRows = 40, context = 2 }) {
    const entries = lcsDiff(oldText, newText);
    const stats = diffStats(entries);
    const collapsed = collapseDiff(entries, context);
    const budget = Math.max(1, maxRows);
    const lines = [];
    let hidden = 0;
    for (const entry of collapsed) {
        if (lines.length >= budget - (collapsed.length > budget ? 1 : 0)) { hidden++; continue; }
        if (entry.type === "skip") { lines.push(theme.dim(`  ⋯ ${entry.text}`)); continue; }
        const sign = entry.type === "add" ? "+" : entry.type === "del" ? "-" : " ";
        const ink = entry.type === "add" ? theme.success : entry.type === "del" ? theme.danger : theme.muted;
        const content = entry.text === "" ? theme.dim("(空行)") : ink(entry.text);
        lines.push(truncateToWidth(`${ink(sign)} ${content}`, width, "…"));
    }
    if (hidden > 0) lines.push(theme.dim(`  ⋯ 还有 ${hidden} 行未显示`));
    return { lines, stats, hidden, total: collapsed.length };
}