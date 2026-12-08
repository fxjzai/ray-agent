import { randomUUID } from "node:crypto";
import path from "node:path";
import { createApprovalBroker } from "./approval-broker.js";
import { compactRecords, offloadLargeToolResults } from "./compaction.js";
import {
    DEFAULT_CONTEXT_WINDOW, DEFAULT_RESERVE_RATIO, createRecord,
    estimateContextCategories, projectRecords, scanLocalFields, sortTools,
} from "./context.js";
import { createThreadId, validateThreadId } from "./thread-store.js";
import { sumUsage } from "./usage.js";

// 第四层边界：会话持有持久 threadId 与结构化记录，
// 在四个明确提交点 await ThreadStore 落盘，并协调大结果外置、调用对安全压缩与 10×10 上下文预算透视。

export function createAgentSession({
    runTurn,
    executor,
    onEvent = () => {},
    maxTurns = 8,
    store = null,
    threadId = createThreadId(),
    initialRecords = [],
    model = null,
    contextWindow = DEFAULT_CONTEXT_WINDOW,
    reserveRatio = DEFAULT_RESERVE_RATIO,
    autoCompact = true,
    keepRecentUnits = 2,
    maxInlineToolChars = 8_000,
    artifactDir = store?.directory ? path.join(store.directory, "artifacts") : null,
    getMetaCounts = null,
}) {
    if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error("maxTurns 必须是正整数");
    if (typeof runTurn !== "function") throw new Error("会话必须提供 runTurn");
    validateThreadId(threadId);
    if (!Array.isArray(initialRecords)) throw new Error("initialRecords 必须是数组");

    let currentThreadId = threadId;
    const records = structuredClone(initialRecords);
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
    let lastUsage = null;
    let lastResponseItems = 0;
    const approvals = createApprovalBroker({ onEvent: (event) => emit(event.type, event) });

    function emit(type, data = {}) {
        try {
            const result = onEvent(structuredClone({ ...data, type, threadId: currentThreadId, runId, turn, sequence: ++sequence }));
            Promise.resolve(result).catch(() => {});
        } catch { /* 观察者隔离；不等待异步订阅者，可靠落盘必须走主链路 await store */ }
    }

    async function commitRecord(record) {
        if (store) await store.appendRecord(currentThreadId, record);
        records.push(record);
        return record;
    }

    async function applyCompaction({ keep = keepRecentUnits, trigger = "manual" } = {}) {
        const compacted = compactRecords(records, {
            keepRecentUnits: keep,
            runId: runId || "compaction",
            threadId: currentThreadId,
        });
        if (!compacted.compacted) return { ...compacted, trigger };
        if (store?.appendCompaction) {
            await store.appendCompaction(currentThreadId, {
                checkpoint: compacted.checkpoint,
                archivedRecordIds: compacted.archivedRecordIds,
            });
        }
        records.length = 0;
        records.push(...compacted.records);
        emit("context_compacted", {
            trigger,
            archivedCount: compacted.archivedCount,
            checkpointId: compacted.checkpoint.recordId,
            tokensBefore: compacted.tokensBefore,
            tokensAfter: compacted.tokensAfter,
        });
        return { ...compacted, trigger };
    }

    async function maybeAutoCompact() {
        if (!autoCompact) return null;
        const snapshot = computeBudgetSnapshot();
        const threshold = Math.max(200, snapshot.contextWindow - snapshot.reserveTokens);
        if (snapshot.usedTokens < threshold) return null;
        return applyCompaction({ keep: keepRecentUnits, trigger: "auto" });
    }

    async function addUser(content, kind) {
        const record = createRecord({ kind: "user", origin: kind, turn, runId, items: [{ role: "user", content }] });
        await commitRecord(record);
        emit("message", { kind, content });
    }

    function enqueue(queue, content, kind) {
        if (!running || finishing || controller.signal.aborted) throw new Error("会话未运行或正在收尾");
        if (typeof content !== "string" || !content.trim()) throw new Error("消息不能为空");
        queue.push(content);
        if (kind === "steer") approvals.invalidate("用户已插话，请重新判断");
        emit("queued", { kind, content });
    }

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
        lastUsage = null;
        lastResponseItems = 0;
        const { signal } = controller;
        let status = "completed";
        let turns = 0;
        let error;
        let text = "";
        emit("agent_start");
        try {
            // 提交点 1：用户消息进入历史。
            await addUser(content, "prompt");
            outer: while (true) {
                while (true) {
                    signal.throwIfAborted();
                    if (turns >= maxTurns) { status = "max_turns"; break outer; }
                    for (const pending of steering.splice(0)) await addUser(pending, "steer");
                    // 若活跃上下文逼近压缩水位线，在发请求前按原子调用对折叠早期历史。
                    await maybeAutoCompact();
                    turn = ++turns;
                    emit("turn_start");
                    let turnStatus = "completed";
                    let calls;
                    try {
                        signal.throwIfAborted();
                        let streamed = false;
                        const response = await runTurn({
                            records: structuredClone(records), signal,
                            onRequest(summary) { noteRequest(summary); },
                            onEvent(event) {
                                streamed = true;
                                emit(event.type, { ...event, messageId: `${runId}:${turn}:${event.messageId}` });
                            },
                        });
                        signal.throwIfAborted();
                        // 提交点 2：完整模型响应先落盘，再启动工具执行。
                        await commitRecord(createRecord({ kind: "assistant", turn, runId, items: response.output }));
                        lastResponseItems = Array.isArray(response.output) ? response.output.length : 0;
                        calls = response.calls;
                        text = response.text;
                        noteUsage(response.usage);
                        if (text && !streamed) emit("answer", { text });
                        const rawResults = await executor.executeToolCalls(calls, {
                            signal,
                            shouldSkip: () => steering.length > 0,
                            onToolEvent: (event) => emit(event.type, { ...event, callId: event.call_id }),
                        });
                        // 超大工具结果先外置到受控 artifacts 目录，避免单次大读取直接灌满窗口。
                        const results = await offloadLargeToolResults(rawResults, {
                            artifactDir,
                            maxInlineChars: maxInlineToolChars,
                        });
                        // 提交点 3：本批工具结果全部就绪后一次性落盘。
                        if (results.length) await commitRecord(createRecord({ kind: "tool", turn, runId, items: results }));
                        signal.throwIfAborted();
                    } catch (cause) {
                        turnStatus = signal.aborted ? "cancelled" : "error";
                        throw cause;
                    } finally {
                        emit("turn_end", { turn: turns, status: turnStatus });
                    }
                    signal.throwIfAborted();
                    if (calls.length > 0 || steering.length > 0) continue;
                    break;
                }
                if (!followUps.length) break;
                if (turns >= maxTurns) { status = "max_turns"; break outer; }
                await addUser(followUps.shift(), "follow_up");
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
            // 提交点 4：记录本次 run_end 收尾状态。
            if (store) {
                try {
                    await store.appendRunEnd(currentThreadId, {
                        runId,
                        status,
                        turns,
                        totals: sumUsage(usages),
                        prefixKey: lastRequest?.prefixKey ?? null,
                        ...(error ? { error } : {}),
                    });
                } catch (storeCause) {
                    status = "error";
                    const message = String(storeCause.message ?? storeCause);
                    error = error && error !== message ? `${error}（收尾落盘失败：${message}）` : message;
                }
            }
            emit("agent_end", { status, turns, discarded, ...(error ? { error } : {}) });
            running = false;
        }
        return { threadId: currentThreadId, runId, status, turns, text, ...(error ? { error } : {}) };
    }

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
        lastUsage = structuredClone(usage);
        usages.push(structuredClone(usage));
        const current = prefixes.at(-1);
        const prefixChanged = Boolean(current?.changed);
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

    function usageSummary({ scope = "session" } = {}) {
        const rows = scope === "run" ? journal.filter((row) => row.runId === runId) : journal;
        return structuredClone({
            threadId: currentThreadId,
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

    function computeBudgetSnapshot() {
        const projected = projectRecords(records);
        const baseline = typeof runTurn.describeBaseline === "function" ? runTurn.describeBaseline() : null;
        const baselineTools = baseline?.tools?.length ? sortTools(baseline.tools) : [];
        const baselineInstructions = typeof baseline?.instructions === "string" ? baseline.instructions : "";
        const instructionsChars = lastRequest?.instructionsChars ?? (baselineInstructions ? baselineInstructions.length : null);
        const exactMatch = Boolean(lastRequest && typeof lastUsage?.inputTokens === "number" && projected.input.length === lastRequest.inputItems);
        const postAnswerMatch = Boolean(
            lastRequest
            && typeof lastUsage?.inputTokens === "number"
            && lastResponseItems > 0
            && projected.input.length === lastRequest.inputItems + lastResponseItems,
        );
        const canCalibrate = exactMatch || postAnswerMatch;
        const calibratedTotal = exactMatch
            ? lastUsage.inputTokens
            : postAnswerMatch
                ? lastUsage.inputTokens + (typeof lastUsage.outputTokens === "number" ? lastUsage.outputTokens : 0)
                : null;
        const budget = estimateContextCategories({
            instructions: baselineInstructions || (instructionsChars ? "x".repeat(instructionsChars) : ""),
            tools: baselineTools,
            input: projected.input,
            actualInputTokens: calibratedTotal,
            contextWindow,
            reserveRatio,
        });
        return { projected, baseline, baselineTools, instructionsChars, canCalibrate, ...budget };
    }

    function inspectContext() {
        const snap = computeBudgetSnapshot();
        const toolNames = lastRequest?.toolNames ?? snap.baselineTools.map((tool) => tool.name);
        const resolvedModel = model ?? snap.baseline?.model ?? null;
        const extraCounts = typeof getMetaCounts === "function" ? (getMetaCounts() ?? {}) : {};
        return structuredClone({
            threadId: currentThreadId,
            runId,
            model: resolvedModel,
            hasSentRequest: Boolean(lastRequest),
            prefixKey: lastRequest?.prefixKey ?? null,
            prefixHistory: prefixes.map((entry) => ({ ...entry })),
            toolNames,
            instructionsChars: snap.instructionsChars,
            inputItems: lastRequest?.inputItems ?? snap.projected.input.length,
            itemTypes: lastRequest?.itemTypes ?? countTypes(snap.projected.input),
            records: records.map(({ recordId, createdAt, kind, origin, turn: recordTurn, runId: recordRun, items: recordItems }) => ({
                recordId, createdAt, kind, ...(origin ? { origin } : {}), turn: recordTurn, runId: recordRun, items: recordItems.length,
            })),
            localFields: scanLocalFields(snap.projected.input),
            lastUsage,
            budget: {
                contextWindow: snap.contextWindow,
                reserveRatio: snap.reserveRatio,
                reserveTokens: snap.reserveTokens,
                usedTokens: snap.usedTokens,
                freeTokens: snap.freeTokens,
                estimatedTotal: snap.estimatedTotal,
                calibrated: snap.calibrated,
                cachedTokens: snap.canCalibrate ? (lastUsage?.cachedTokens ?? null) : null,
                categories: snap.categories,
                counts: {
                    tools: toolNames.length,
                    skills: extraCounts.skills ?? 0,
                    memoryEntries: extraCounts.memoryEntries ?? 0,
                    records: records.length,
                    inputItems: snap.projected.input.length,
                },
            },
        });
    }

    async function compact({ keepRecentUnits: customKeep } = {}) {
        if (running) throw new Error("运行中不能手动执行压缩");
        return applyCompaction({ keep: customKeep ?? keepRecentUnits, trigger: "manual" });
    }

    function replaceThread({ threadId: nextThreadId, records: nextRecords = [] } = {}) {
        if (running) throw new Error("运行中不能切换会话");
        validateThreadId(nextThreadId);
        if (!Array.isArray(nextRecords)) throw new Error("records 必须是数组");
        currentThreadId = nextThreadId;
        records.length = 0;
        records.push(...structuredClone(nextRecords));
        runId = undefined;
        turn = 0;
        sequence = 0;
        usages = [];
        prefixes = [];
        journal = [];
        lastRequest = null;
        lastUsage = null;
        lastResponseItems = 0;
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
        get threadId() { return currentThreadId; },
        get runId() { return runId; },
        get history() { return items(); },
        get records() { return structuredClone(records); },
        inspectContext,
        usageSummary,
        compact,
        replaceThread,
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
