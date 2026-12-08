import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRecord, estimateTokens, projectRecords } from "./context.js";

// 模块三（上下文管理）：
// 1. 超大工具输出先外置到受控 artifacts 目录（0600），活跃上下文只保留头尾摘要与回读路径；
// 2. 长会话摘要检查点严格按「原子调用组」切分，绝不从中间劈开成对的 function_call 与 function_call_output；
// 3. 检查点携带被折叠的 recordId 范围指针，磁盘原 JSONL 记录完整保留可回查。

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
export const DEFAULT_MAX_INLINE_CHARS = 4_000;
const HEAD_CHARS = 1_200;
const TAIL_CHARS = 600;

function sanitizeFileToken(value) {
    return String(value ?? "call").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "call";
}

export async function offloadLargeToolResults(results = [], {
    artifactDir = null,
    maxInlineChars = DEFAULT_MAX_INLINE_CHARS,
} = {}) {
    if (!Array.isArray(results) || !results.length) return [];
    const limit = Number.isInteger(maxInlineChars) && maxInlineChars > 200 ? maxInlineChars : DEFAULT_MAX_INLINE_CHARS;
    const processed = [];

    for (const item of results) {
        const copy = structuredClone(item);
        const rawOutput = typeof copy?.output === "string" ? copy.output : "";
        if (copy?.type !== "function_call_output" || rawOutput.length <= limit) {
            processed.push(copy);
            continue;
        }
        let savedPath = null;
        if (artifactDir) {
            await mkdir(artifactDir, { recursive: true, mode: DIR_MODE });
            const fileName = `${sanitizeFileToken(copy.call_id)}-${Date.now().toString(36)}.txt`;
            savedPath = path.resolve(artifactDir, fileName);
            await writeFile(savedPath, rawOutput, { encoding: "utf8", mode: FILE_MODE });
            await chmod(savedPath, FILE_MODE).catch(() => {});
        }
        const head = rawOutput.slice(0, HEAD_CHARS);
        const tail = rawOutput.slice(-TAIL_CHARS);
        copy.output = JSON.stringify({
            offloaded: true,
            originalChars: rawOutput.length,
            omittedChars: Math.max(0, rawOutput.length - HEAD_CHARS - TAIL_CHARS),
            ...(savedPath ? { artifactPath: savedPath } : {}),
            note: "工具输出超过活跃窗口单条阈值已自动外置；如需细节可按路径分段读取。",
            headPreview: head,
            tailPreview: tail,
        });
        processed.push(copy);
    }

    return processed;
}

// 将扁平 records 聚合成不可拆散的协议原子单元：
// 若某条 assistant 记录发出了 function_call，后续消费这些 call_id 的 tool 记录必须与它绑在同一单元。
export function groupAtomicRecordUnits(records = []) {
    const units = [];
    let index = 0;
    while (index < records.length) {
        const current = records[index];
        const unit = [current];
        const pendingCallIds = new Set();
        for (const item of current?.items ?? []) {
            if (item?.type === "function_call" && typeof item.call_id === "string" && item.call_id) {
                pendingCallIds.add(item.call_id);
            }
        }
        index += 1;
        while (pendingCallIds.size > 0 && index < records.length) {
            const next = records[index];
            let matched = false;
            for (const item of next?.items ?? []) {
                if (item?.type === "function_call_output" && pendingCallIds.has(item.call_id)) {
                    pendingCallIds.delete(item.call_id);
                    matched = true;
                }
            }
            if (!matched && next?.kind !== "tool") break;
            unit.push(next);
            index += 1;
        }
        units.push(unit);
    }
    return units;
}

// 验证任意记录序列在投影后既无悬空 function_call，也无孤立 function_call_output。
export function verifyCallPairIntegrity(records = []) {
    const seenCalls = new Set();
    const unresolvedCalls = new Set();
    const orphanOutputs = [];

    for (const record of records) {
        for (const item of record?.items ?? []) {
            if (item?.type === "function_call" && typeof item.call_id === "string" && item.call_id) {
                seenCalls.add(item.call_id);
                unresolvedCalls.add(item.call_id);
            } else if (item?.type === "function_call_output" && typeof item.call_id === "string" && item.call_id) {
                if (!seenCalls.has(item.call_id)) {
                    orphanOutputs.push(item.call_id);
                } else {
                    unresolvedCalls.delete(item.call_id);
                }
            }
        }
    }
    return {
        ok: unresolvedCalls.size === 0 && orphanOutputs.length === 0,
        danglingCalls: [...unresolvedCalls],
        orphanOutputs,
    };
}

function defaultDigest(archivedRecords) {
    const bullets = [];
    for (const record of archivedRecords) {
        if (record.origin === "compaction_checkpoint") {
            const text = String(record.items?.[0]?.content ?? "").trim();
            if (text) bullets.push(`- [既有检查点 ${record.recordId}] ${text.replace(/\s+/g, " ").slice(0, 140)}`);
            continue;
        }
        for (const item of record.items ?? []) {
            if (item?.role === "user" && typeof item.content === "string") {
                bullets.push(`- [用户 ${record.recordId}] ${item.content.replace(/\s+/g, " ").slice(0, 90)}`);
            } else if (item?.type === "message" && item.role === "assistant") {
                const text = (item.content ?? []).map((part) => part?.text ?? "").join("").trim();
                if (text) bullets.push(`- [结论 ${record.recordId}] ${text.replace(/\s+/g, " ").slice(0, 110)}`);
            } else if (item?.type === "function_call") {
                bullets.push(`- [调用 ${record.recordId}] ${item.name}(${String(item.arguments ?? "").slice(0, 60)})`);
            }
        }
    }
    return bullets.slice(-12).join("\n");
}

export function compactRecords(records = [], {
    keepRecentUnits = 2,
    runId = "compaction",
    threadId = null,
    summarize = defaultDigest,
} = {}) {
    if (!Array.isArray(records)) throw new Error("records 必须是数组");
    const units = groupAtomicRecordUnits(records);
    const keep = Math.max(1, Number.isInteger(keepRecentUnits) ? keepRecentUnits : 2);
    if (units.length <= keep) {
        const currentTokens = estimateTokens(projectRecords(records).input);
        return {
            compacted: false,
            records: structuredClone(records),
            checkpoint: null,
            archivedCount: 0,
            archivedRecordIds: [],
            tokensBefore: currentTokens,
            tokensAfter: currentTokens,
        };
    }

    const archivedUnits = units.slice(0, units.length - keep);
    const recentUnits = units.slice(units.length - keep);
    const archived = archivedUnits.flat();
    const recent = recentUnits.flat();
    const archivedRecordIds = archived.map((record) => record.recordId);
    const firstId = archivedRecordIds[0];
    const lastId = archivedRecordIds.at(-1);
    const digest = summarize(archived);

    const checkpointText = [
        `<context_checkpoint${threadId ? ` thread="${threadId}"` : ""} archived_records="${archived.length}" range="${firstId}..${lastId}">`,
        `以下为早期 ${archived.length} 条对话记录（${firstId} 至 ${lastId}）的压缩检查点摘要；原始完整记录仍保留在会话 JSONL 中可按 ID 追溯：`,
        digest || "- （早期记录无文本摘要）",
        "</context_checkpoint>",
    ].join("\n");

    const checkpoint = createRecord({
        kind: "user",
        origin: "compaction_checkpoint",
        turn: 0,
        runId: runId || "compaction",
        items: [{ role: "user", content: checkpointText }],
    });

    const nextRecords = [checkpoint, ...structuredClone(recent)];
    const integrity = verifyCallPairIntegrity(nextRecords);
    if (!integrity.ok) {
        throw new Error(`压缩检查点破坏了工具调用配对：dangling=${integrity.danglingCalls.join(",")}, orphan=${integrity.orphanOutputs.join(",")}`);
    }

    const tokensBefore = estimateTokens(projectRecords(records).input);
    const tokensAfter = estimateTokens(projectRecords(nextRecords).input);

    return {
        compacted: true,
        records: nextRecords,
        checkpoint,
        archivedCount: archived.length,
        archivedRecordIds,
        tokensBefore,
        tokensAfter,
    };
}
