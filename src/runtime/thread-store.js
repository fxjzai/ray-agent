import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, stat, truncate, unlink } from "node:fs/promises";
import path from "node:path";
import { createRecord } from "./context.js";

// 第九篇（lesson-08）：纯文本 JSONL 会话持久化（ThreadStore）。
// 只持久化已到提交点的完整记录与运行收尾标记，绝不写入流式 text_delta 碎片；
// 读取时容忍并自愈进程强杀留下的尾部未换行半行；
// 恢复时封存未落盘的工具调用（INTERRUPTED_TOOL_CALL），绝不自动重放副作用。

export const THREAD_SCHEMA_VERSION = 1;
const THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export function createThreadId() {
    return `t-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

export function validateThreadId(threadId) {
    if (typeof threadId !== "string" || !THREAD_ID_PATTERN.test(threadId)) {
        throw new Error(`无效的 threadId：${String(threadId)}（只允许字母、数字、_ 与 -，长度 1–64）`);
    }
    return threadId;
}

// 解析原始字节缓冲：只容忍「文件末尾尚未写出换行符 \n」的最后半行；
// 中间任何已换行的完整行一旦 JSON 非法或版本不匹配，立即显式报错，绝不静默吞掉损坏。
export function parseThreadBuffer(buffer, { label = "thread.jsonl" } = {}) {
    if (!Buffer.isBuffer(buffer)) throw new Error("parseThreadBuffer 需要 Buffer");
    if (buffer.length === 0) {
        return { entries: [], validByteLength: 0, droppedTrailingBytes: 0, droppedPreview: null };
    }
    let validSlice = buffer;
    let droppedTrailingBytes = 0;
    let droppedPreview = null;
    if (buffer[buffer.length - 1] !== 0x0a) {
        const lastNewline = buffer.lastIndexOf(0x0a);
        validSlice = lastNewline >= 0 ? buffer.subarray(0, lastNewline + 1) : Buffer.alloc(0);
        const tornSlice = lastNewline >= 0 ? buffer.subarray(lastNewline + 1) : buffer;
        droppedTrailingBytes = tornSlice.length;
        droppedPreview = tornSlice.toString("utf8").slice(0, 48);
    }
    const entries = [];
    if (validSlice.length > 0) {
        const lines = validSlice.toString("utf8").split("\n");
        // validSlice 末尾必为 \n，split 最后一项是空串。
        lines.pop();
        for (const [index, rawLine] of lines.entries()) {
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            if (!line.trim()) throw new Error(`${label} 第 ${index + 1} 行是空行`);
            let parsed;
            try {
                parsed = JSON.parse(line);
            } catch (cause) {
                throw new Error(`${label} 第 ${index + 1} 行 JSON 损坏：${cause.message}`);
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new Error(`${label} 第 ${index + 1} 行不是 JSON 对象`);
            }
            if (parsed.schemaVersion !== THREAD_SCHEMA_VERSION) {
                throw new Error(`${label} 第 ${index + 1} 行 schemaVersion 不支持：${String(parsed.schemaVersion)}`);
            }
            entries.push(parsed);
        }
    }
    return { entries, validByteLength: validSlice.length, droppedTrailingBytes, droppedPreview };
}

// 扫描已提交的 assistant function_call 与已落盘的 function_call_output：
// 若进程在「提交点 2（模型请求工具）」与「提交点 3（工具结果落盘）」之间崩溃或被强杀，
// 恢复时既不能留着悬空 call_id 让下一轮 API 报 400，也绝不能自动重跑 edit/write/bash。
// 唯一安全的做法是补齐一条结构化 unknown/INTERRUPTED_TOOL_CALL 记录，交由模型与用户核实现场。
export function findDanglingToolCalls(records = []) {
    const requested = [];
    const resolved = new Set();
    for (const record of records) {
        for (const item of record?.items ?? []) {
            if (item?.type === "function_call" && typeof item.call_id === "string" && item.call_id) {
                requested.push({
                    call_id: item.call_id,
                    name: typeof item.name === "string" ? item.name : "unknown",
                    arguments: typeof item.arguments === "string" ? item.arguments : "{}",
                    turn: record.turn ?? 0,
                    runId: record.runId ?? "recovery",
                });
            } else if (item?.type === "function_call_output" && typeof item.call_id === "string" && item.call_id) {
                resolved.add(item.call_id);
            }
        }
    }
    return requested.filter((call) => !resolved.has(call.call_id));
}

export function reconcileInterruptedToolCalls(records = [], { now } = {}) {
    const cloned = structuredClone(records);
    const danglingCalls = findDanglingToolCalls(cloned);
    if (!danglingCalls.length) {
        return { records: cloned, danglingCalls: [], recoveryRecord: null };
    }
    const anchor = danglingCalls.at(-1);
    const recoveryRecord = createRecord({
        kind: "tool",
        origin: "crash_recovery",
        turn: Number.isInteger(anchor.turn) && anchor.turn >= 0 ? anchor.turn : 0,
        runId: anchor.runId || "recovery",
        ...(now ? { createdAt: now } : {}),
        items: danglingCalls.map((call) => ({
            type: "function_call_output",
            call_id: call.call_id,
            output: JSON.stringify({
                ok: false,
                status: "unknown",
                tool: call.name,
                error: {
                    code: "INTERRUPTED_TOOL_CALL",
                    message: "上一进程在工具结果落盘前中断；为避免重复副作用，恢复时未自动重放，请先检查工作区当前状态。",
                },
            }),
        })),
    });
    cloned.push(recoveryRecord);
    return { records: cloned, danglingCalls, recoveryRecord };
}

export function createThreadStore({ directory } = {}) {
    if (typeof directory !== "string" || !directory.trim()) {
        throw new Error("ThreadStore 必须提供存储目录 directory");
    }
    const rootDir = path.resolve(directory);
    const seqByThread = new Map();

    function filePathFor(threadId) {
        validateThreadId(threadId);
        const target = path.resolve(rootDir, `${threadId}.jsonl`);
        if (path.dirname(target) !== rootDir) throw new Error(`会话路径越界：${threadId}`);
        return target;
    }

    async function readRaw(threadId) {
        const filePath = filePathFor(threadId);
        let buffer;
        try {
            buffer = await readFile(filePath);
        } catch (cause) {
            if (cause?.code === "ENOENT") {
                return {
                    exists: false, filePath, entries: [], records: [], allRecords: [], runs: [], seq: 0,
                    validByteLength: 0, droppedTrailingBytes: 0, droppedPreview: null,
                    createdAt: null, updatedAt: null,
                };
            }
            throw cause;
        }
        const parsed = parseThreadBuffer(buffer, { label: `${threadId}.jsonl` });
        const records = [];
        const allRecords = [];
        const runs = [];
        let maxSeq = 0;
        let createdAt = null;
        let updatedAt = null;
        for (const entry of parsed.entries) {
            if (entry.threadId !== threadId) {
                throw new Error(`${threadId}.jsonl 混入了其他 threadId：${String(entry.threadId)}`);
            }
            if (Number.isInteger(entry.seq) && entry.seq > maxSeq) maxSeq = entry.seq;
            if (!createdAt && typeof entry.ts === "string") createdAt = entry.ts;
            if (typeof entry.ts === "string") updatedAt = entry.ts;
            if (entry.entryType === "record" && entry.record) {
                const rec = entry.record;
                const validated = createRecord({
                    recordId: rec.recordId,
                    createdAt: rec.createdAt,
                    kind: rec.kind,
                    origin: rec.origin,
                    turn: rec.turn,
                    runId: rec.runId,
                    items: rec.items,
                });
                records.push(validated);
                allRecords.push(structuredClone(validated));
            } else if (entry.entryType === "compaction" && entry.checkpoint) {
                const cp = createRecord({
                    recordId: entry.checkpoint.recordId,
                    createdAt: entry.checkpoint.createdAt,
                    kind: entry.checkpoint.kind,
                    origin: entry.checkpoint.origin ?? "compaction_checkpoint",
                    turn: entry.checkpoint.turn ?? 0,
                    runId: entry.checkpoint.runId ?? "compaction",
                    items: entry.checkpoint.items,
                });
                const archivedSet = new Set(Array.isArray(entry.archivedRecordIds) ? entry.archivedRecordIds : []);
                const remaining = records.filter((item) => !archivedSet.has(item.recordId));
                records.length = 0;
                records.push(cp, ...remaining);
            } else if (entry.entryType === "run_end") {
                runs.push(structuredClone(entry));
            }
        }
        return {
            exists: true,
            filePath,
            entries: parsed.entries,
            records,
            allRecords,
            runs,
            seq: maxSeq,
            validByteLength: parsed.validByteLength,
            droppedTrailingBytes: parsed.droppedTrailingBytes,
            droppedPreview: parsed.droppedPreview,
            createdAt,
            updatedAt,
        };
    }

    // 首次向已有文件追加前，同步最新 seq；若上次崩溃留下未换行半行，先截齐到最后一个 \n，
    // 防止新追加的 JSON 拼在残片后面污染下一行。
    async function prepareAppend(threadId) {
        const filePath = filePathFor(threadId);
        await mkdir(rootDir, { recursive: true, mode: DIR_MODE });
        if (!seqByThread.has(threadId)) {
            const current = await readRaw(threadId);
            if (current.exists && current.droppedTrailingBytes > 0) {
                await truncate(filePath, current.validByteLength);
            }
            seqByThread.set(threadId, current.seq);
        }
        const nextSeq = (seqByThread.get(threadId) ?? 0) + 1;
        return { filePath, nextSeq };
    }

    async function appendEntry(threadId, payload) {
        const { filePath, nextSeq } = await prepareAppend(threadId);
        const entry = {
            schemaVersion: THREAD_SCHEMA_VERSION,
            ...payload,
            threadId,
            seq: nextSeq,
            ts: payload.ts ?? new Date().toISOString(),
        };
        const line = `${JSON.stringify(entry)}\n`;
        const handle = await open(filePath, "a", FILE_MODE);
        try {
            await handle.write(Buffer.from(line, "utf8"));
            await handle.sync();
        } finally {
            await handle.close();
        }
        await chmod(filePath, FILE_MODE).catch(() => {});
        seqByThread.set(threadId, nextSeq);
        return structuredClone(entry);
    }

    async function appendRecord(threadId, record) {
        const validated = createRecord({
            recordId: record.recordId,
            createdAt: record.createdAt,
            kind: record.kind,
            origin: record.origin,
            turn: record.turn,
            runId: record.runId,
            items: record.items,
        });
        return appendEntry(threadId, { entryType: "record", record: validated });
    }

    async function appendRunEnd(threadId, { runId, status, turns, totals = null, prefixKey = null, error } = {}) {
        if (typeof runId !== "string" || !runId) throw new Error("run_end 必须包含 runId");
        if (typeof status !== "string" || !status) throw new Error("run_end 必须包含 status");
        return appendEntry(threadId, {
            entryType: "run_end",
            runId,
            status,
            turns: Number.isInteger(turns) ? turns : 0,
            ...(totals ? { totals: structuredClone(totals) } : {}),
            ...(prefixKey ? { prefixKey } : {}),
            ...(error ? { error: String(error) } : {}),
        });
    }

    async function appendCompaction(threadId, { checkpoint, archivedRecordIds = [] } = {}) {
        const validated = createRecord({
            recordId: checkpoint.recordId,
            createdAt: checkpoint.createdAt,
            kind: checkpoint.kind,
            origin: checkpoint.origin ?? "compaction_checkpoint",
            turn: checkpoint.turn ?? 0,
            runId: checkpoint.runId ?? "compaction",
            items: checkpoint.items,
        });
        return appendEntry(threadId, {
            entryType: "compaction",
            archivedRecordIds: [...archivedRecordIds],
            checkpoint: validated,
        });
    }

    async function readThread(threadId, { includeArchived = false } = {}) {
        const raw = await readRaw(threadId);
        const targetRecords = includeArchived ? raw.allRecords : raw.records;
        const danglingCalls = findDanglingToolCalls(raw.records);
        return {
            exists: raw.exists,
            threadId,
            filePath: raw.filePath,
            records: structuredClone(targetRecords),
            allRecords: structuredClone(raw.allRecords),
            runs: structuredClone(raw.runs),
            seq: raw.seq,
            createdAt: raw.createdAt,
            updatedAt: raw.updatedAt,
            droppedTrailingBytes: raw.droppedTrailingBytes,
            droppedPreview: raw.droppedPreview,
            danglingCalls,
        };
    }

    async function listThreads() {
        let names;
        try {
            names = await readdir(rootDir);
        } catch (cause) {
            if (cause?.code === "ENOENT") return [];
            throw cause;
        }
        const summaries = [];
        for (const name of names) {
            if (!name.endsWith(".jsonl")) continue;
            const threadId = name.slice(0, -".jsonl".length);
            if (!THREAD_ID_PATTERN.test(threadId)) continue;
            const info = await readRaw(threadId);
            if (!info.exists || (info.records.length === 0 && info.runs.length === 0 && info.droppedTrailingBytes === 0)) continue;
            const fileStat = await stat(info.filePath);
            const updatedAt = info.updatedAt ?? fileStat.mtime.toISOString();
            const createdAt = info.createdAt ?? fileStat.birthtime.toISOString();
            summaries.push({
                threadId,
                recordCount: info.records.length,
                runCount: info.runs.length,
                lastStatus: info.runs.at(-1)?.status ?? (findDanglingToolCalls(info.records).length ? "interrupted" : "unknown"),
                createdAt,
                updatedAt,
                preview: summarizePreview(info.records),
                droppedTrailingBytes: info.droppedTrailingBytes,
                danglingCalls: findDanglingToolCalls(info.records).length,
            });
        }
        return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.threadId.localeCompare(b.threadId));
    }

    // 打开或恢复会话：
    // - resume=true 且未指定 threadId：自动选最近更新的一条历史会话；
    // - 若发现尾部未换行半行：截齐文件尾部；
    // - 若发现悬空工具调用：立即补写一条 crash_recovery 记录落盘封存，保证绝不重放副作用。
    async function openThread({ threadId, resume = false } = {}) {
        let targetId = threadId;
        if (!targetId) {
            if (!resume) {
                const freshId = createThreadId();
                return {
                    threadId: freshId,
                    resumed: false,
                    records: [],
                    runs: [],
                    droppedTrailingBytes: 0,
                    droppedPreview: null,
                    reconciledCalls: [],
                    recoveryRecord: null,
                };
            }
            const existing = await listThreads();
            if (!existing.length) throw new Error("没有可恢复的历史会话");
            targetId = existing[0].threadId;
        } else {
            validateThreadId(targetId);
        }

        const raw = await readRaw(targetId);
        if (resume && !raw.exists) {
            throw new Error(`未找到历史会话：${targetId}`);
        }
        if (!raw.exists) {
            return {
                threadId: targetId,
                resumed: false,
                records: [],
                runs: [],
                droppedTrailingBytes: 0,
                droppedPreview: null,
                reconciledCalls: [],
                recoveryRecord: null,
            };
        }

        if (raw.droppedTrailingBytes > 0) {
            await truncate(raw.filePath, raw.validByteLength);
        }
        seqByThread.set(targetId, raw.seq);

        const reconciled = reconcileInterruptedToolCalls(raw.records);
        if (reconciled.recoveryRecord) {
            await appendRecord(targetId, reconciled.recoveryRecord);
        }

        return {
            threadId: targetId,
            resumed: true,
            records: reconciled.records,
            runs: structuredClone(raw.runs),
            droppedTrailingBytes: raw.droppedTrailingBytes,
            droppedPreview: raw.droppedPreview,
            reconciledCalls: reconciled.danglingCalls,
            recoveryRecord: reconciled.recoveryRecord,
        };
    }

    async function deleteThread(threadId) {
        const filePath = filePathFor(threadId);
        seqByThread.delete(threadId);
        try {
            await unlink(filePath);
            return { deleted: true, threadId };
        } catch (cause) {
            if (cause?.code === "ENOENT") return { deleted: false, threadId };
            throw cause;
        }
    }

    return {
        directory: rootDir,
        filePathFor,
        appendRecord,
        appendCompaction,
        appendRunEnd,
        readThread,
        listThreads,
        openThread,
        deleteThread,
    };
}

function summarizePreview(records) {
    for (let index = records.length - 1; index >= 0; index--) {
        const record = records[index];
        if (record.kind !== "user") continue;
        const first = record.items?.[0];
        const text = typeof first?.content === "string" ? first.content : "";
        if (text.trim()) return text.trim().replace(/\s+/g, " ").slice(0, 36);
    }
    return "（无用户提问摘要）";
}
