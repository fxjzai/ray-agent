// 状态栏：把会话投影压成「阶段胶囊 + 计时 + Token 账本 + 已收字符」的一行。
// 这里只做渲染；计时与帧号由界面层提供，保证同组事件能投影出同一结果。
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// 8 帧圆点，比默认盲文更接近"呼吸"。
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"];

export const PHASES = {
    idle: { label: "空闲", ink: (theme) => theme.muted },
    waiting: { label: "等待模型", ink: (theme) => theme.accent },
    streaming: { label: "流式生成", ink: (theme) => theme.info },
    tool: { label: "执行工具", ink: (theme) => theme.warning },
    approval: { label: "等待审批", ink: (theme) => theme.danger },
    cancelling: { label: "正在取消", ink: (theme) => theme.warning },
    done: { label: "任务结束", ink: (theme) => theme.muted },
};

// 极窄屏的短标签，避免状态栏一个词就占满整行。
const COMPACT_LABELS = {
    idle: "空闲", waiting: "等模型", streaming: "生成中", tool: "工具",
    approval: "审批", cancelling: "取消中", done: "结束",
};

export function formatElapsed(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatCount(count) {
    if (count < 1000) return count == null ? "?" : String(count);
    if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
    return `${Math.round(count / 1000)}k`;
}

// Token 账本：缺失记 unknown（状态栏用 ?），绝不把没返回的字段显示成 0。
export function formatTokens(value) {
    if (value === null || value === undefined) return "?";
    return formatCount(value);
}

export function usageText(usage) {
    if (!usage) return "";
    return `in ${formatTokens(usage.inputTokens)} · cache ${formatTokens(usage.cachedTokens)} · out ${formatTokens(usage.outputTokens)}`;
}

// 按宽度优先级递减内容：先丢字符统计，再丢计时，绝不把标签截成半个词。
// 返回渲染好的整行。
export function statusLine({ theme, snapshot, elapsedMs = 0, frame = 0, width = 80 }) {
    const phase = snapshot?.phase ?? "idle";
    const spec = PHASES[phase] ?? PHASES.idle;
    const active = !["idle", "done"].includes(phase);
    const glyph = active ? spec.ink(theme)(SPINNER_FRAMES[frame % SPINNER_FRAMES.length]) : spec.ink(theme)("·");
    const suffix = phase === "done" && snapshot?.outcome ? ` · ${snapshot.outcome}` : "";
    const compact = width < 40;
    const label = theme.pill(`${compact ? COMPACT_LABELS[phase] ?? spec.label : spec.label}${suffix}`);

    // 候选内容按优先级排列；从低优先级开始丢弃，直到能放下。
    // 「阶段胶囊」永远完整；Token 账本排在计时和字符之前，窄屏先保缓存命中。
    const candidates = [];
    const usage = snapshot?.usage;
    if (usage) candidates.push({ kind: "usage", text: theme.dim(usageText(usage)) });
    if (elapsedMs > 0) candidates.push({ kind: "timer", text: theme.dim(formatElapsed(elapsedMs)) });
    if (snapshot?.characters > 0) candidates.push({ kind: "characters", text: theme.dim(`${formatCount(snapshot.characters)} 字符`) });
    if (snapshot?.queued > 0) candidates.push({ kind: "queued", text: theme.dim(`排队 ${snapshot.queued}`) });
    const separator = theme.muted("  ·  ");
    const compose = (items) => items.length ? [`${glyph} ${label}`, ...items.map((item) => item.text)].join(separator) : `${glyph} ${label}`;
    const dropOrder = ["queued", "characters", "timer", "usage"];
    let items = [...candidates];
    let line = compose(items);
    for (const kind of dropOrder) {
        if (visibleWidth(line) <= width) break;
        items = items.filter((item) => item.kind !== kind);
        line = compose(items);
    }
    return visibleWidth(line) > width ? truncateToWidth(line, width, "") : line;
}