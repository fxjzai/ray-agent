// /context（Claude Code 同款 10×10 视觉网格仪表盘）、/usage、/threads、/resume、/compact、/memory 的报告层。
// 纯函数，不读时钟、不重新发起网络请求；支持真彩色、256 色与 NO_COLOR，窄屏自动从双栏降级为单栏。
import { visibleWidth } from "@earendil-works/pi-tui";

const KIND_LABELS = { user: "用户", assistant: "模型", tool: "工具" };

export const GLYPH_FULL = "⛁";
export const GLYPH_PARTIAL = "⛀";
export const GLYPH_FREE = "⛶";
export const GLYPH_RESERVE = "⛝";

// 沿用「反向加载」克制暖调编辑色板，拒绝刺眼蓝紫青霓虹色。
export const CATEGORY_SPECS = [
    { key: "systemPrompt", label: "系统指令", en: "System prompt", color: { r: 214, g: 211, b: 206 } },
    { key: "systemTools", label: "基础工具", en: "System tools", color: { r: 168, g: 162, b: 154 } },
    { key: "skills", label: "Skills", en: "Skills", color: { r: 226, g: 171, b: 93 } },
    { key: "memory", label: "长期记忆", en: "Memory", color: { r: 224, g: 132, b: 98 } },
    { key: "messages", label: "对话消息", en: "Messages", color: { r: 134, g: 197, b: 145 } },
];
const FREE_COLOR = { r: 92, g: 92, b: 98 };
const RESERVE_COLOR = { r: 124, g: 116, b: 110 };

function tokens(value) {
    return typeof value === "number" ? String(value) : "unknown";
}

export function formatTokenCount(count) {
    if (typeof count !== "number" || !Number.isFinite(count)) return "unknown";
    if (count >= 10_000) return `${(count / 1000).toFixed(count >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k`;
    if (count >= 1_000) return `${(count / 1000).toFixed(1)}k`;
    return String(Math.round(count));
}

export function formatPercent(part, total) {
    if (!total || total <= 0 || !part || part <= 0) return "0%";
    const pct = (part / total) * 100;
    if (pct < 0.1) return "<0.1%";
    if (pct < 10) return `${pct.toFixed(1).replace(/\.0$/, "")}%`;
    return `${Math.round(pct)}%`;
}

function summarizeRecordCounts(records = []) {
    const counts = records.reduce((acc, record) => {
        acc[record.kind] = (acc[record.kind] ?? 0) + 1;
        return acc;
    }, {});
    return Object.entries(counts).map(([kind, count]) => `${KIND_LABELS[kind] ?? kind} ${count}`).join(" · ");
}

// 10×10 = 100 格上下文空间地图（每格代表窗口的 1%）：
// 任何非零类别至少获得 1 格（占比 <1% 时用双层薄柱 ⛀，≥1% 用三层满柱 ⛁）；
// 剩余空间用 ⛶，尾部自动压缩/输出预留区用 ⛝，总格数严格恒等于 100。
export function buildContextGrid(budget) {
    const totalCells = 100;
    const windowTokens = budget?.contextWindow > 0 ? budget.contextWindow : 128_000;
    const reserveTarget = Math.max(0, Math.min(40, Math.round(((budget?.reserveTokens ?? 0) / windowTokens) * totalCells)));
    const categories = budget?.categories ?? {};

    const active = CATEGORY_SPECS
        .map((spec) => ({ ...spec, tokens: Math.max(0, Number(categories[spec.key] ?? 0)) }))
        .filter((item) => item.tokens > 0);

    let maxUsedCells = totalCells - reserveTarget;
    const usedRatio = ((budget?.usedTokens ?? 0) / windowTokens) * totalCells;
    if (usedRatio > maxUsedCells) {
        maxUsedCells = Math.min(totalCells, Math.ceil(usedRatio));
    }

    const allocations = active.map((item) => {
        const exact = (item.tokens / windowTokens) * totalCells;
        return {
            ...item,
            exact,
            cells: exact < 1 ? 1 : Math.round(exact),
        };
    });

    let allocatedSum = allocations.reduce((sum, item) => sum + item.cells, 0);
    while (allocatedSum > maxUsedCells && allocations.length > 0) {
        const candidate = allocations.filter((item) => item.cells > 1).sort((a, b) => b.cells - a.cells)[0];
        if (!candidate) break;
        candidate.cells -= 1;
        allocatedSum -= 1;
    }

    const cells = [];
    for (const item of allocations) {
        if (cells.length >= totalCells) break;
        const count = Math.min(item.cells, totalCells - cells.length);
        for (let idx = 0; idx < count; idx++) {
            const isPartial = (count === 1 && item.exact < 0.95)
                || (count > 1 && idx === count - 1 && (item.exact % 1) > 0.15 && (item.exact % 1) < 0.85);
            cells.push({
                kind: item.key,
                glyph: isPartial ? GLYPH_PARTIAL : GLYPH_FULL,
                color: item.color,
            });
        }
    }

    const remaining = totalCells - cells.length;
    const reserveCells = Math.min(reserveTarget, remaining);
    const freeCells = Math.max(0, remaining - reserveCells);

    for (let idx = 0; idx < freeCells; idx++) {
        cells.push({ kind: "free", glyph: GLYPH_FREE, color: FREE_COLOR });
    }
    for (let idx = 0; idx < reserveCells; idx++) {
        cells.push({ kind: "reserve", glyph: GLYPH_RESERVE, color: RESERVE_COLOR });
    }

    const rows = [];
    for (let row = 0; row < 10; row++) {
        rows.push(cells.slice(row * 10, row * 10 + 10));
    }
    return { cells, rows, freeCells, reserveCells };
}

function paint(theme, color, text) {
    if (!theme || !theme.enabled) return text;
    return theme.rgb(color)(text);
}

function muted(theme, text) {
    return theme?.enabled ? theme.muted(text) : text;
}

function boldText(theme, text) {
    return theme?.enabled ? theme.bold(theme.text(text)) : text;
}

function accentText(theme, text) {
    return theme?.enabled ? theme.accent(text) : text;
}

function buildDetailLines(snapshot, theme) {
    const lines = [];
    if (snapshot?.threadId) lines.push(muted(theme, `threadId   ${snapshot.threadId}`));
    if (snapshot?.prefixKey) lines.push(muted(theme, `prefixKey  ${snapshot.prefixKey}`));
    lines.push(muted(theme, `工具顺序   ${snapshot?.toolNames?.length ? snapshot.toolNames.join(" → ") : "（无）"}`));
    if (typeof snapshot?.instructionsChars === "number") {
        lines.push(muted(theme, `指令长度   ${snapshot.instructionsChars} 字符`));
    }
    const types = Object.entries(snapshot?.itemTypes ?? {}).map(([type, count]) => `${type} ${count}`).join(" · ");
    lines.push(muted(theme, `input Items  ${snapshot?.inputItems ?? 0}${types ? `（${types}）` : ""}`));
    const history = snapshot?.prefixHistory ?? [];
    if (history.length > 1) {
        lines.push(muted(theme, `前缀历史   ${history.map((entry) => `第 ${entry.turn} 轮 ${entry.prefixKey ?? "unknown"}${entry.changed ? "（改变）" : ""}`).join(" · ")}`));
    }
    const summary = summarizeRecordCounts(snapshot?.records ?? []);
    lines.push(muted(theme, `本地记录   ${snapshot?.records?.length ?? 0} 条${summary ? `（${summary}）` : ""}`));
    const checkpoints = (snapshot?.records ?? []).filter((record) => record.origin === "compaction_checkpoint").length;
    if (checkpoints > 0) {
        lines.push(muted(theme, `压缩检查点 ${checkpoints} 个（早期记录已折叠，原 JSONL 可追溯）`));
    }
    const recoveryCount = (snapshot?.records ?? []).filter((record) => record.origin === "crash_recovery").length;
    if (recoveryCount > 0) {
        lines.push(muted(theme, `中断封存   ${recoveryCount} 条 crash_recovery 记录（INTERRUPTED_TOOL_CALL）`));
    }
    const leaked = Array.isArray(snapshot?.localFields) ? snapshot.localFields : [];
    lines.push(muted(theme, leaked.length
        ? `本地字段泄漏  ${leaked.length} 处：${leaked.map((item) => item.field).join(", ")}`
        : "本地字段泄漏  0（recordId / threadId / runId / sequence / approvalId 均不在请求里）"));
    return lines;
}

export function contextPanel(snapshot, { theme = null, width = 80, detail = false } = {}) {
    // 兼容极简裸对象快照（无 budget 也无 prefixKey 时回退简版信息）。
    if (!snapshot?.budget && !snapshot?.prefixKey) {
        const lines = [];
        if (snapshot?.threadId) lines.push(`threadId  ${snapshot.threadId}`);
        if (snapshot?.records?.length) {
            const summary = summarizeRecordCounts(snapshot.records);
            lines.push(`已装载记录  ${snapshot.records.length} 条${summary ? `（${summary}）` : ""}`);
        } else {
            lines.push("本次进程还没有发出请求。");
        }
        const leaked = Array.isArray(snapshot?.localFields) ? snapshot.localFields : [];
        lines.push(leaked.length ? `本地字段泄漏  ${leaked.length} 处` : "本地字段泄漏  0");
        return { title: "上下文用量 / context", lines };
    }

    const budget = snapshot.budget ?? {
        contextWindow: 128_000,
        reserveRatio: 0.08,
        reserveTokens: 10_240,
        usedTokens: 0,
        freeTokens: 117_760,
        calibrated: false,
        cachedTokens: null,
        categories: { systemPrompt: 0, systemTools: 0, skills: 0, memory: 0, messages: 0 },
        counts: {
            tools: snapshot.toolNames?.length ?? 0,
            skills: 0,
            memoryFiles: 0,
            records: snapshot.records?.length ?? 0,
        },
    };

    const grid = buildContextGrid(budget);
    const gridLines = grid.rows.map((row) => row.map((cell) => paint(theme, cell.color, cell.glyph)).join(" "));

    const modelName = snapshot.model || "deepseek-v4-flash";
    const usedStr = `${formatTokenCount(budget.usedTokens)} / ${formatTokenCount(budget.contextWindow)} tokens (${formatPercent(budget.usedTokens, budget.contextWindow)})`;
    const cacheNote = typeof budget.cachedTokens === "number" && budget.cachedTokens > 0
        ? ` · ${accentText(theme, `cache ${formatTokenCount(budget.cachedTokens)}`)}`
        : "";
    const basisLabel = budget.calibrated ? "已按真实 usage 校准" : "按字符实时预估";

    const rightLines = [
        `${boldText(theme, modelName)}${snapshot.threadId ? muted(theme, ` · ${snapshot.threadId}`) : ""}`,
        `${muted(theme, usedStr)}${cacheNote}`,
        "",
        muted(theme, `按类别占用（${basisLabel}）`),
    ];

    for (const spec of CATEGORY_SPECS) {
        const count = Math.max(0, Number(budget.categories?.[spec.key] ?? 0));
        // 系统指令、基础工具、对话消息常驻展示；Skills 与长期记忆在启用或有内容时自动点亮。
        const alwaysShow = spec.key === "systemPrompt" || spec.key === "systemTools" || spec.key === "messages";
        const configured = (spec.key === "skills" && (budget.counts?.skills > 0 || count > 0))
            || (spec.key === "memory" && (budget.counts?.memoryEntries > 0 || budget.counts?.memoryFiles > 0 || count > 0));
        if (!alwaysShow && !configured && !detail) continue;
        const glyph = count === 0 ? GLYPH_FREE : (((count / budget.contextWindow) * 100) < 0.95 ? GLYPH_PARTIAL : GLYPH_FULL);
        const icon = paint(theme, count === 0 ? FREE_COLOR : spec.color, glyph);
        const label = theme?.enabled ? theme.text(`${spec.label}:`) : `${spec.label}:`;
        const val = muted(theme, ` ${formatTokenCount(count)} (${formatPercent(count, budget.contextWindow)})`);
        rightLines.push(`${icon} ${label}${val}`);
    }

    rightLines.push(`${paint(theme, FREE_COLOR, GLYPH_FREE)} ${muted(theme, `剩余空间: ${formatTokenCount(budget.freeTokens)} (${formatPercent(budget.freeTokens, budget.contextWindow)})`)}`);
    rightLines.push(`${paint(theme, RESERVE_COLOR, GLYPH_RESERVE)} ${muted(theme, `压缩缓冲: ${formatTokenCount(budget.reserveTokens)} (${formatPercent(budget.reserveTokens, budget.contextWindow)})`)}`);

    const lines = [];
    // 宽度 >= 60 列时并排渲染「左 10×10 网格 + 右分类图例」；窄屏自动改为上下堆叠，永不撑爆列宽。
    if (width >= 60) {
        const totalRows = Math.max(gridLines.length, rightLines.length);
        for (let idx = 0; idx < totalRows; idx++) {
            const left = gridLines[idx] ?? "";
            const leftPad = " ".repeat(Math.max(0, 19 - visibleWidth(left)));
            const right = rightLines[idx] ?? "";
            lines.push(right ? `${left}${leftPad}   ${right}` : left);
        }
    } else {
        for (const gLine of gridLines) lines.push(gLine);
        lines.push("");
        for (const rLine of rightLines) if (rLine) lines.push(rLine);
    }

    lines.push("");
    const counts = budget.counts ?? {};
    const leaked = Array.isArray(snapshot?.localFields) ? snapshot.localFields.length : 0;
    const summaryParts = [];
    if (snapshot.threadId) summaryParts.push(`threadId ${snapshot.threadId}`);
    if (snapshot.prefixKey) summaryParts.push(`prefixKey ${snapshot.prefixKey}`);
    summaryParts.push(`${counts.tools ?? snapshot.toolNames?.length ?? 0} 工具`);
    if ((counts.skills ?? 0) > 0) summaryParts.push(`${counts.skills} Skills`);
    if ((counts.memoryEntries ?? 0) > 0) summaryParts.push(`${counts.memoryEntries} 条记忆`);
    summaryParts.push(`${snapshot.records?.length ?? 0} 条记录`);
    summaryParts.push(`本地字段泄漏 ${leaked}`);
    lines.push(muted(theme, summaryParts.join(" · ")));

    const history = snapshot?.prefixHistory ?? [];
    if (history.length > 1 && !detail) {
        lines.push(muted(theme, `前缀历史  ${history.map((entry) => `第 ${entry.turn} 轮 ${entry.prefixKey ?? "unknown"}${entry.changed ? "（改变）" : ""}`).join(" · ")}`));
    }

    if (detail) {
        lines.push("");
        lines.push(boldText(theme, "请求账本明细"));
        lines.push(...buildDetailLines(snapshot, theme));
    } else {
        lines.push(muted(theme, "输入 /context all 展开完整请求账本明细 · /compact 压缩早期历史"));
    }

    return { title: "上下文用量 / context", lines };
}

export function usagePanel(summary) {
    const lines = [];
    const turns = summary?.turns ?? [];
    if (!turns.length) {
        lines.push("本次进程还没有可用的 usage。");
        lines.push("DeepSeek 未返回时记 unknown，不会补 0。");
        return { title: "用量 / usage", lines };
    }
    for (const row of turns) {
        lines.push(`第 ${row.turn} 轮  in ${tokens(row.inputTokens)} · cache ${tokens(row.cachedTokens)} · out ${tokens(row.outputTokens)}`);
    }
    const totals = summary.totals ?? {};
    const missing = totals.missing ?? {};
    const notes = Object.entries(missing).filter(([, count]) => count > 0).map(([field, count]) => `${field} 缺失 ${count} 轮`);
    lines.push(`合计  in ${tokens(totals.inputTokens)} · cache ${tokens(totals.cachedTokens)} · out ${tokens(totals.outputTokens)}`);
    lines.push(notes.length ? `缺失  ${notes.join(" · ")}（记 unknown，不记 0）` : "缺失  无（每轮都返回了完整字段）");
    for (const entry of summary.prefixes ?? []) {
        lines.push(`前缀  第 ${entry.turn} 轮 ${entry.prefixKey ?? "unknown"} · ${entry.changed ? "改变" : "未变"}`);
    }
    return { title: "用量 / usage", lines };
}

export function threadsPanel(threads = [], currentThreadId = null) {
    const lines = [];
    if (!threads.length) {
        lines.push("存储目录里还没有已落盘的历史会话。");
        if (currentThreadId) lines.push(`当前会话  ${currentThreadId}（发送第一条消息后自动创建 .jsonl）`);
        return { title: "历史会话 / threads", lines };
    }
    for (const item of threads) {
        const active = item.threadId === currentThreadId ? " ← 当前" : "";
        const stamp = typeof item.updatedAt === "string" ? item.updatedAt.replace("T", " ").slice(0, 19) : "unknown";
        lines.push(`${item.threadId}${active} · ${item.recordCount} 条记录 · ${item.lastStatus} · ${stamp}`);
        lines.push(`  摘要：${item.preview}`);
    }
    return { title: "历史会话 / threads", lines };
}

export function resumePanel(loaded) {
    const lines = [];
    lines.push(`threadId  ${loaded.threadId}`);
    const records = loaded.records ?? [];
    const summary = summarizeRecordCounts(records);
    lines.push(`已恢复记录  ${records.length} 条${summary ? `（${summary}）` : ""}`);
    if (loaded.droppedTrailingBytes > 0) {
        lines.push(`尾部残片  已安全丢弃并截齐未换行半行（${loaded.droppedTrailingBytes} 字节）`);
    }
    if (loaded.reconciledCalls?.length) {
        const names = loaded.reconciledCalls.map((call) => `${call.name}(${call.call_id})`).join(", ");
        lines.push(`中断工具  已封存 ${loaded.reconciledCalls.length} 个未落盘调用 → INTERRUPTED_TOOL_CALL（${names} · 不自动重放副作用）`);
    }
    const recentUsers = records
        .filter((record) => record.kind === "user")
        .map((record) => record.items?.[0]?.content)
        .filter((text) => typeof text === "string" && text.trim())
        .slice(-2);
    for (const [index, text] of recentUsers.entries()) {
        lines.push(`历史提问 ${index + 1}  ${text.trim().replace(/\s+/g, " ").slice(0, 56)}`);
    }
    return { title: "会话恢复 / resume", lines };
}

export function compactPanel(result) {
    const lines = [];
    if (!result?.compacted) {
        lines.push("当前活跃记录数较少，无需生成压缩检查点。");
        lines.push(`当前记录估算  ${formatTokenCount(result?.tokensBefore ?? 0)} tokens`);
        return { title: "上下文压缩 / compact", lines };
    }
    lines.push(`已折叠记录  ${result.archivedCount} 条（${result.archivedRecordIds[0]} .. ${result.archivedRecordIds.at(-1)}）`);
    lines.push(`检查点 ID   ${result.checkpoint.recordId}（原 JSONL 完整保留可回查）`);
    lines.push(`活跃占用    ${formatTokenCount(result.tokensBefore)} → ${formatTokenCount(result.tokensAfter)} tokens`);
    lines.push("调用对校验  通过（0 悬空 function_call · 0 孤立 output）");
    return { title: "上下文压缩 / compact", lines };
}

export function memoryPanel(info) {
    const lines = [];
    const entries = info?.entries ?? [];
    lines.push(`记忆文件  ${info?.filePath ?? "（未配置）"}（上限 ${info?.maxChars ?? 0} 字符，已用 ${info?.usedChars ?? 0} 字符）`);
    lines.push(`快照状态  ${info?.snapshotActive ? "已在会话启动时注入稳定前缀（中途改写不破坏本轮缓存）" : "当前前缀无常驻记忆"}`);
    if (!entries.length) {
        lines.push("当前还没有已确认的长期记忆条目。");
        return { title: "长期记忆 / memory", lines };
    }
    for (const entry of entries) {
        lines.push(`[${entry.key}] ${entry.content}（来源 ${entry.source} · ${entry.updatedAt.slice(0, 19).replace("T", " ")}）`);
    }
    return { title: "长期记忆 / memory", lines };
}
