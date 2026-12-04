// 工具调用 → 单行徽章。所有分支只产出字符串，方便单测和宽度断言。
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// 只取第一行，压掉多余空白；命令行和路径都按这个规则摘要。
export function firstLine(value, maxLength = Infinity) {
    if (typeof value !== "string") return "";
    const line = value.replace(/\r/g, "").split("\n")[0].trim();
    return line.length > maxLength ? `${line.slice(0, Math.max(0, maxLength - 1))}…` : line;
}

export function countLines(value) {
    if (typeof value !== "string" || value === "") return 0;
    return value.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
}

// 粗略的行级增减，用来在徽章上给出 +N -M 的第一印象；真正的精确 diff 在 diff.js。
export function lineDelta(before, after) {
    const oldLines = typeof before === "string" && before !== "" ? before.split(/\r?\n/) : [];
    const newLines = typeof after === "string" && after !== "" ? after.split(/\r?\n/) : [];
    const counts = new Map();
    for (const line of oldLines) counts.set(line, (counts.get(line) ?? 0) + 1);
    let added = 0;
    for (const line of newLines) {
        const remaining = counts.get(line) ?? 0;
        if (remaining > 0) counts.set(line, remaining - 1);
        else added++;
    }
    let removed = 0;
    for (const remaining of counts.values()) removed += remaining;
    return { added, removed };
}

export function toolStatus(toolEvent) {
    // 显式状态优先：条目本身已经知道自己是在进行中还是已完成。
    if (toolEvent.status === "running") return "running";
    const result = toolEvent.result;
    if (result?.error?.code === "STEERING_SKIPPED" || result?.error?.code === "CANCELLED") return "skipped";
    if (result?.error || result?.cancelled) return "failed";
    if (toolEvent.type === "tool_skipped") return "skipped";
    if (toolEvent.skipped) return "skipped";
    return "ok";
}

export function formatDuration(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return "";
    if (durationMs < 10) return "<10ms";
    if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
    if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
    const minutes = Math.floor(durationMs / 60_000);
    const seconds = Math.round((durationMs % 60_000) / 1000);
    return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

// 每种工具的参数摘要：路径、命令首行、写入大小、编辑增减。
export function toolDetail(name, args = {}) {
    switch (name) {
        case "read": {
            const range = [args.offset ? `@${args.offset}` : "", args.limit ? `:${args.limit}` : ""].join("");
            return `${firstLine(args.path, 60)}${range}`;
        }
        case "write": return `${firstLine(args.path, 60)} +${countLines(args.content)}`;
        case "edit": {
            const { added, removed } = lineDelta(args.oldText, args.newText);
            return `${firstLine(args.path, 60)} +${added} -${removed}`;
        }
        case "bash": return firstLine(args.command, 72);
        default: {
            const path = args.path ?? args.file ?? args.command;
            return path ? firstLine(String(path), 60) : "";
        }
    }
}

const STATUS_STYLE = {
    running: { mark: "·", ink: (theme) => theme.muted, label: "进行中" },
    ok: { mark: "●", ink: (theme) => theme.success, label: "完成" },
    skipped: { mark: "○", ink: (theme) => theme.warning, label: "跳过" },
    failed: { mark: "●", ink: (theme) => theme.danger, label: "失败" },
};

// 单行徽章：`● read   src/math.js   12ms`。
// 宽度预算先给状态点、工具名和耗时，剩下的才给参数，宁可截断参数也不换行。
export function toolSummaryLine({ theme, name, args, result, durationMs, type, status: explicitStatus }, width = 80) {
    const status = toolStatus({ type, result, status: explicitStatus });
    const style = STATUS_STYLE[status] ?? STATUS_STYLE.ok;
    const mark = style.ink(theme)(style.mark);
    const toolName = theme.bold(theme.info(name));
    const timing = formatDuration(durationMs);
    const tail = timing ? theme.dim(timing) : "";
    const detail = toolDetail(name, args);
    // 预留 mark+空格、名称、两处双空格和耗时。
    const fixed = visibleWidth(stripTerminalSequences(`${style.mark} ${name}  ${timing}`)) + 2;
    const budget = Math.max(0, width - fixed - 2);
    const shownDetail = detail && budget > 4 ? truncateToWidth(theme.muted(detail), budget, "…") : "";
    let line = shownDetail ? `${mark} ${toolName}  ${shownDetail}${tail ? `  ${tail}` : ""}` : `${mark} ${toolName}${tail ? `  ${tail}` : ""}`;
    if (visibleWidth(line) > width) line = truncateToWidth(line, width, "…");
    return line;
}