import { randomUUID } from "node:crypto";
import { createApprovalBroker } from "./approval-broker.js";
import { createRecord, projectRecords, scanLocalFields } from "./context.js";
import { sumUsage } from "./usage.js";

// 第四层边界：会话只持有结构化记录（信封 + Provider Items），
// 真正发给模型的请求由 runTurn 用 assembleRequest 从记录投影。
// runId、turn、recordId、createdAt 等本地元数据永远不进入 Items。

export function createAgentSession({ runTurn, executor, onEvent = () => {}, maxTurns = 8 }) {
    if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error("maxTurns 必须是正整数");
    if (typeof runTurn !== "function") throw new Error("会话必须提供 runTurn");
    const records = [];
    let controller;
    let running = false;
    let finishing = false;
    let steering = [];
    let followUps = [];
    let sequence = 0;
    let runId;
    let turn = 0;
    let usages = [];
    let prefixes = [];
    let journal = [];
    let lastRequest = null;
    const approvals = createApprovalBroker({ onEvent: (event) => emit(event.type, event) });

    function emit(type, data = {}) {
        try {
            const result = onEvent(structuredClone({ ...data, type, runId, turn, sequence: ++sequence }));
            Promise.resolve(result).catch(() => {});
        } catch { /* 观察者隔离；不等待异步订阅者 */ }
    }
    function addUser(content, kind) {
        records.push(createRecord({ kind: "user", origin: kind, turn, runId, items: [{ role: "user", content }] }));
        emit("message", { kind, content });
    }
    function enqueue(queue, content, kind) {
        if (!running || finishing || controller.signal.aborted) throw new Error("会话未运行或正在收尾");
        if (typeof content !== "string" || !content.trim()) throw new Error("消息不能为空");
        queue.push(content);
        // 先保存 Steering，再撤销审批；界面完全不订阅也能正确跳过调用。
        if (kind === "steer") approvals.invalidate("用户已插话，请重新判断");
        emit("queued", { kind, content });
    }
    // 历史 getter 保留旧语义：扁平 Provider Items，不是记录信封。
    const items = () => records.flatMap((record) => structuredClone(record.items));

    async function prompt(content) {
        if (running) throw new Error("运行中请使用 /steer 或 /follow");
        if (typeof content !== "string" || !content.trim()) throw new Error("消息不能为空");
        running = true;
        finishing = false;
        controller = new AbortController();
        runId = randomUUID();
        sequence = 0;
        turn = 0;
        usages = [];
        lastRequest = null;
        const { signal } = controller;
        let status = "completed";
        let turns = 0;
        let error;
        let text = "";
        emit("agent_start");
        addUser(content, "prompt");
        try {
            // 外层：当前任务结束后，才取一条 Follow-up。
            outer: while (true) {
                // 内层：工具结果或 Steering 让当前任务继续。
                while (true) {
                    signal.throwIfAborted();
                    if (turns >= maxTurns) { status = "max_turns"; break outer; }
                    for (const pending of steering.splice(0)) addUser(pending, "steer");
                    turn = ++turns;
                    emit("turn_start");
                    let turnStatus = "completed";
                    let calls;
                    try {
                        signal.throwIfAborted();
                        let streamed = false;
                        const response = await runTurn({
                            records: structuredClone(records), signal,
                            // 请求一发出就记账：即使网络失败，稳定前缀也确实组装过。
                            onRequest(summary) { noteRequest(summary); },
                            onEvent(event) {
                                streamed = true;
                                emit(event.type, { ...event, messageId: `${runId}:${turn}:${event.messageId}` });
                            },
                        });
                        // 取消期间收到但尚未采用的响应不加入历史，也不执行其调用。
                        signal.throwIfAborted();
                        records.push(createRecord({ kind: "assistant", turn, runId, items: response.output }));
                        calls = response.calls;
                        text = response.text;
                        noteUsage(response.usage);
                        if (text && !streamed) emit("answer", { text });
                        const results = await executor.executeToolCalls(calls, {
                            signal,
                            shouldSkip: () => steering.length > 0,
                            onToolEvent: (event) => emit(event.type, { ...event, callId: event.call_id }),
                        });
                        // 先补齐本批全部 call_id，再接收下一条用户消息。
                        // 没有工具调用时不写空记录，账本里不留噪声。
                        if (results.length) records.push(createRecord({ kind: "tool", turn, runId, items: results }));
                        signal.throwIfAborted();
                    } catch (cause) {
                        turnStatus = signal.aborted ? "cancelled" : "error";
                        throw cause;
                    } finally {
                        emit("turn_end", { turn: turns, status: turnStatus });
                    }
                    signal.throwIfAborted();
                    // 观察者在 turn_end 入队的消息也需要检查。
                    if (calls.length > 0 || steering.length > 0) continue;
                    break;
                }
                if (!followUps.length) break;
                if (turns >= maxTurns) { status = "max_turns"; break outer; }
                addUser(followUps.shift(), "follow_up");
            }
        } catch (cause) {
            status = signal.aborted ? "cancelled" : "error";
            error = String(cause.message ?? cause);
        } finally {
            finishing = true;
            approvals.invalidate("任务已结束");
            const discarded = { steering: steering.length, followUps: followUps.length };
            steering = [];
            followUps = [];
            emit("agent_end", { status, turns, discarded, ...(error ? { error } : {}) });
            running = false;
        }
        return { runId, status, turns, text, ...(error ? { error } : {}) };
    }

    // 跨 prompt 跟踪整段会话的稳定前缀；请求序号按会话递增，单次运行轮次存于 turnInRun。
    function noteRequest(summary) {
        if (!summary) return;
        const prefixKey = summary.prefixKey ?? null;
        lastRequest = { ...structuredClone(summary), prefixKey };
        const previous = prefixes.at(-1);
        prefixes.push({
            turn: prefixes.length + 1,
            turnInRun: turn,
            runId,
            prefixKey,
            changed: previous ? previous.prefixKey !== prefixKey : false,
        });
    }
    function noteUsage(usage) {
        if (!usage) return;
        usages.push(structuredClone(usage));
        const current = prefixes.at(-1);
        const prefixChanged = Boolean(current?.changed);
        // journal 跨 prompt 累计，/usage 看整段会话；usage 事件的 totals 只算本次运行。
        journal.push({
            runId,
            turn,
            usage: structuredClone(usage),
            prefixKey: current?.prefixKey ?? null,
            prefixChanged,
        });
        emit("usage", {
            usage,
            totals: sumUsage(usages),
            prefixKey: current?.prefixKey ?? null,
            prefixChanged,
        });
    }

    // 只读账本快照：/context、/usage 与外部诊断共用，不参与模型请求。
    // usageSummary 默认看整段会话（跨 prompt 累计）；传入 scope="run" 只看最近一次运行。
    function usageSummary({ scope = "session" } = {}) {
        const rows = scope === "run" ? journal.filter((row) => row.runId === runId) : journal;
        return structuredClone({
            runId,
            scope,
            turns: rows.map((row, index) => ({ turn: index + 1, turnInRun: row.turn, runId: row.runId, ...row.usage })),
            totals: sumUsage(rows.map((row) => row.usage)),
            prefixes: rows.map((row, index) => ({
                turn: index + 1,
                turnInRun: row.turn,
                runId: row.runId,
                prefixKey: row.prefixKey,
                changed: Boolean(row.prefixChanged),
            })),
        });
    }
    function inspectContext() {
        const projected = projectRecords(records);
        return structuredClone({
            runId,
            prefixKey: lastRequest?.prefixKey ?? null,
            prefixHistory: prefixes.map((entry) => ({ ...entry })),
            toolNames: lastRequest?.toolNames ?? [],
            instructionsChars: lastRequest?.instructionsChars ?? null,
            inputItems: lastRequest?.inputItems ?? projected.input.length,
            itemTypes: lastRequest?.itemTypes ?? countTypes(projected.input),
            records: records.map(({ recordId, createdAt, kind, origin, turn: recordTurn, runId: recordRun, items: recordItems }) => ({
                recordId, createdAt, kind, ...(origin ? { origin } : {}), turn: recordTurn, runId: recordRun, items: recordItems.length,
            })),
            // 投影后仍留在 Item 顶层的本地字段：正常应为 0，命令直接展示。
            localFields: scanLocalFields(projected.input),
        });
    }

    return {
        prompt,
        steer: (content) => enqueue(steering, content, "steer"),
        followUp: (content) => enqueue(followUps, content, "follow_up"),
        requestApproval(event) {
            if (!running || finishing) return { allow: false, reason: "会话未运行或正在收尾" };
            return approvals.request({ ...event, signal: controller.signal });
        },
        approve: (decision) => approvals.resolve(decision),
        get pendingApprovals() { return approvals.size; },
        get pendingApprovalIds() { return approvals.pendingIds; },
        abort() {
            if (running && !finishing && !controller.signal.aborted) {
                controller.abort();
                emit("cancel_requested");
            }
        },
        get running() { return running; },
        get runId() { return runId; },
        get history() { return items(); },
        inspectContext,
        usageSummary,
    };
}

function countTypes(input) {
    const types = {};
    for (const item of input) {
        const type = typeof item?.type === "string" && item.type ? item.type : "message";
        types[type] = (types[type] ?? 0) + 1;
    }
    return types;
}