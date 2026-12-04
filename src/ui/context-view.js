// /context 与 /usage 的纯文本报告。这里只把只读快照翻译成人话，
// 不读时钟、不重新组装请求；宽度裁剪由界面层在渲染时完成。

const KIND_LABELS = { user: "用户", assistant: "模型", tool: "工具" };

// 报告里缺失字段写 unknown：与状态栏的 ? 一样，不把没返回的字段写成 0。
function tokens(value) {
    return typeof value === "number" ? String(value) : "unknown";
}

export function contextPanel(snapshot) {
    const lines = [];
    if (!snapshot?.prefixKey) {
        lines.push("本次进程还没有发出请求。");
        lines.push("敲一条任务后，这里会显示真正发出去的稳定前缀与 input Items。");
        return { title: "上下文 / context", lines };
    }
    lines.push(`prefixKey  ${snapshot.prefixKey}`);
    lines.push(`工具顺序  ${snapshot.toolNames?.length ? snapshot.toolNames.join(" → ") : "（无）"}`);
    if (typeof snapshot.instructionsChars === "number") {
        lines.push(`指令长度  ${snapshot.instructionsChars} 字符`);
    }
    const types = Object.entries(snapshot.itemTypes ?? {}).map(([type, count]) => `${type} ${count}`).join(" · ");
    lines.push(`input Items  ${snapshot.inputItems}${types ? `（${types}）` : ""}`);
    // 前缀历史按轮列出，方便对照「连续追加不变 / 改前部立刻变」。
    const history = snapshot.prefixHistory ?? [];
    if (history.length > 1) {
        lines.push(`前缀历史  ${history.map((entry) => `第 ${entry.turn} 轮 ${entry.prefixKey ?? "unknown"}${entry.changed ? "（改变）" : ""}`).join(" · ")}`);
    }
    const counts = (snapshot.records ?? []).reduce((acc, record) => {
        acc[record.kind] = (acc[record.kind] ?? 0) + 1;
        return acc;
    }, {});
    const summary = Object.entries(counts).map(([kind, count]) => `${KIND_LABELS[kind] ?? kind} ${count}`).join(" · ");
    lines.push(`本地记录  ${snapshot.records?.length ?? 0} 条${summary ? `（${summary}）` : ""}`);
    const leaked = Array.isArray(snapshot.localFields) ? snapshot.localFields : [];
    lines.push(leaked.length
        ? `本地字段泄漏  ${leaked.length} 处：${leaked.map((item) => item.field).join(", ")}`
        : "本地字段泄漏  0（recordId / runId / sequence / approvalId / durationMs 均不在请求里）");
    return { title: "上下文 / context", lines };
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
