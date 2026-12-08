// 纯状态投影：同一份事件可测试、导出，或由任意界面消费。
// 老的 string status / entries / approvals / queued 字段保持不变，
// 新字段（phase、characters、usage、totals、kind=tool 的条目）只增不改，避免破坏既有消费者。
// 这里不读时钟：同一组事件必须投影出完全相同的结果，计时交给界面层。
export function createViewState() {
    const entries = [];
    const messages = new Map();
    const approvals = new Map();
    const tools = new Set();
    let status = "空闲";
    let phase = "idle";
    let queued = 0;
    let cancelling = false;
    let characters = 0;
    let usage = null;
    let totals = null;
    let prefixKey = null;
    let prefixChanged = false;
    let outcome;
    function update(event) {
        switch (event.type) {
            case "agent_start":
                status = "正在运行"; queued = 0; cancelling = false; phase = "waiting";
                characters = 0; outcome = undefined; usage = null; totals = null;
                prefixKey = null; prefixChanged = false;
                // 新任务另起一条记录：历史、消息索引与工具状态都从零开始。
                entries.length = 0; messages.clear(); approvals.clear(); tools.clear(); break;
            case "turn_start": status = "等待模型"; phase = "waiting"; break;
            case "message":
                if (event.kind !== "prompt") queued = Math.max(0, queued - 1);
                entries.push({ kind: "user", text: event.content });
                break;
            case "queued": queued++; break;
            case "message_start": {
                const entry = { kind: "assistant", messageId: event.messageId, text: "", status: "streaming", parts: new Map() };
                messages.set(event.messageId, entry); entries.push(entry); phase = "streaming"; break;
            }
            case "text_delta": {
                const entry = messages.get(event.messageId);
                characters += [...String(event.delta ?? "")].length;
                if (!entry) break;
                entry.parts.set(event.partIndex, (entry.parts.get(event.partIndex) ?? "") + event.delta);
                entry.text = [...entry.parts].sort(([a], [b]) => a - b).map(([, text]) => text).join("");
                status = "正在生成"; phase = "streaming"; break;
            }
            case "message_end": {
                const entry = messages.get(event.messageId);
                if (entry) { entry.text = event.text; entry.status = event.status; entry.parts.clear(); }
                status = "正在运行"; phase = "waiting"; break;
            }
            case "answer": entries.push({ kind: "assistant", text: event.text, status: "completed" }); break;
            case "usage":
                usage = event.usage ?? null;
                totals = event.totals ?? null;
                prefixKey = event.prefixKey ?? null;
                prefixChanged = Boolean(event.prefixChanged);
                break;
            case "approval_requested": approvals.set(event.approvalId, event); status = "等待审批"; phase = "approval"; break;
            case "approval_resolved":
                approvals.delete(event.approvalId);
                entries.push({ kind: "notice", text: `审批 ${event.approvalId}：${event.outcome} · ${event.reason}` });
                status = "正在运行"; phase = "tool"; break;
            case "tool_start": {
                tools.add(event.callId);
                // 工具按调用顺序进入条目流，而不是另开一个总在末尾的列表。
                entries.push({ kind: "tool", callId: event.callId, name: event.name, args: event.args, status: "running" });
                status = `执行 ${event.name}`; phase = "tool"; break;
            }
            case "tool_end": case "tool_skipped": {
                tools.delete(event.callId);
                // 被拒绝、参数非法、未知工具或 STEERING_SKIPPED 时执行器不会发 tool_start，
                // 这里补一条已完成条目，否则界面会完全看不到这次调用。
                let record = entries.find((item) => item.kind === "tool" && item.callId === event.callId);
                if (!record) {
                    record = { kind: "tool", callId: event.callId, name: event.name, args: event.args, status: "running" };
                    entries.push(record);
                }
                record.status = event.type === "tool_skipped" ? "skipped" : (event.result?.error ? "failed" : "ok");
                record.result = event.result;
                record.durationMs = event.durationMs;
                status = tools.size ? "执行工具" : "正在运行"; phase = tools.size ? "tool" : "waiting"; break;
            }
            case "cancel_requested": cancelling = true; phase = "cancelling"; break;
            case "agent_end":
                status = `任务结束：${event.status}`; queued = 0; cancelling = false; tools.clear(); approvals.clear();
                phase = "done"; outcome = event.status;
                if (event.error) entries.push({ kind: "notice", text: event.error });
                break;
        }
    }
    return {
        update,
        notice(text) { entries.push({ kind: "notice", text }); },
        // 多行报告（/context、/usage）：标题一行 + 正文若干行（可选携带按宽度动态重排函数 renderLines），随条目流一起滚动。
        report(title, lines, renderLines = null) {
            entries.push({ kind: "panel", title, lines: [...lines], ...(typeof renderLines === "function" ? { renderLines } : {}) });
        },
        rawEntries() { return entries; },
        snapshot() {
            // structuredClone 不能克隆函数属性，导出快照时剥离 renderLines，保留纯数据条目。
            const plainEntries = entries.map(({ renderLines: _omit, ...rest }) => rest);
            return structuredClone({
                entries: plainEntries,
                approvals: [...approvals.values()],
                status: cancelling ? "正在取消，等待底层结束" : status,
                queued,
                phase: cancelling ? "cancelling" : phase,
                characters,
                usage,
                totals,
                prefixKey,
                prefixChanged,
                outcome,
            });
        },
    };
}