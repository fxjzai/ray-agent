import { createHash, randomUUID } from "node:crypto";

// 会话记录与供应商请求的边界：
// 记录信封（recordId/createdAt/kind/turn/runId）只留在本地；
// 发给模型的 input 只由 Items 投影而来，稳定前缀由 instructions + 排序后的 tools 组成。

const PREFIX_DOMAIN = "ray-agent/prefix/v1";
const PREFIX_LENGTH = 12;
const RECORD_KINDS = new Set(["user", "assistant", "tool"]);

// 这些是本地/界面字段。投影时从 Item 顶层剔除，属于防御性清理；
// 真正的隔离靠信封：元数据本来就不在 items 里面。
const LOCAL_FIELDS = [
    "recordId", "createdAt", "kind", "origin", "turn", "runId", "sequence", "approvalId",
    "durationMs", "messageId", "callId", "prefixKey", "usage", "totals", "queued",
];

export function createRecord({ kind, origin, turn, runId, items, recordId = `r-${randomUUID()}`, createdAt = new Date().toISOString() }) {
    if (!RECORD_KINDS.has(kind)) throw new Error(`记录类型无效：${String(kind)}`);
    if (!Number.isInteger(turn) || turn < 0) throw new Error("记录 turn 必须是非负整数");
    if (typeof runId !== "string" || !runId) throw new Error("记录必须关联 runId");
    if (!Array.isArray(items)) throw new Error("记录 items 必须是数组");
    if (typeof recordId !== "string" || !recordId) throw new Error("记录必须有 recordId");
    if (typeof createdAt !== "string" || !createdAt) throw new Error("记录必须有 createdAt");
    return {
        recordId,
        createdAt,
        kind,
        ...(origin ? { origin } : {}),
        turn,
        runId,
        items: structuredClone(items),
    };
}

// 稳定前缀的规范化 JSON：对象键排序、数组保序。
// 同一组 instructions/tools 无论属性书写顺序如何，指纹都一样。
export function canonicalJson(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (value && typeof value === "object") {
        const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b));
        return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

export function prefixFingerprint({ instructions, tools }) {
    return createHash("sha256").update(`${PREFIX_DOMAIN}\n${canonicalJson({ instructions, tools })}`).digest("hex").slice(0, PREFIX_LENGTH);
}

// 工具按名称排序，注册顺序变化不会悄悄改变前缀；重名直接报错。
export function sortTools(tools = []) {
    const sorted = tools.map((tool) => {
        if (!tool || typeof tool !== "object" || typeof tool.name !== "string" || !tool.name) {
            throw new Error("工具定义必须有非空 name");
        }
        return structuredClone(tool);
    }).sort((a, b) => a.name.localeCompare(b.name));
    for (let index = 1; index < sorted.length; index++) {
        if (sorted[index].name === sorted[index - 1].name) throw new Error(`工具定义重复：${sorted[index].name}`);
    }
    return sorted;
}

function projectItem(item, counter) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("消息 Item 必须是对象");
    const copy = structuredClone(item);
    for (const field of LOCAL_FIELDS) {
        if (field in copy) {
            delete copy[field];
            counter.stripped += 1;
        }
    }
    const hasType = typeof copy.type === "string" && copy.type.length > 0;
    const hasRole = typeof copy.role === "string" && copy.role.length > 0;
    if (!hasType && !hasRole) throw new Error("消息 Item 缺少 type 或 role");
    return copy;
}

// 记录 → 供应商 input。信封元数据不参与；reasoning 等不透明 Items 原样保留。
export function projectRecords(records = []) {
    if (!Array.isArray(records)) throw new Error("records 必须是数组");
    const counter = { stripped: 0 };
    const input = [];
    const byKind = { user: 0, assistant: 0, tool: 0 };
    for (const record of records) {
        if (!record || typeof record !== "object" || !Array.isArray(record.items)) {
            throw new Error("会话记录必须包含 items 数组");
        }
        if (RECORD_KINDS.has(record.kind)) byKind[record.kind] += 1;
        for (const item of record.items) input.push(projectItem(item, counter));
    }
    return { input, byKind, stripped: counter.stripped };
}

function countItemTypes(input) {
    const types = {};
    for (const item of input) {
        const type = typeof item.type === "string" && item.type ? item.type : "message";
        types[type] = (types[type] ?? 0) + 1;
    }
    return types;
}

// 只读扫描：投影后仍在 Item 顶层的本地字段，应当永远是 0。
export function scanLocalFields(items = []) {
    const found = [];
    for (const [index, item] of items.entries()) {
        if (!item || typeof item !== "object") continue;
        for (const field of LOCAL_FIELDS) {
            if (field in item) found.push({ index, field });
        }
    }
    return found;
}

// 组请求：稳定前缀（instructions + 固定顺序 tools）和增量 input 分开计算。
// extraItems 是给直接传裸 Items 的旧调用方留的兼容口，同样会剔除本地字段。
export function assembleRequest({ instructions, tools = [], records = [], extraItems = [] } = {}) {
    if (typeof instructions !== "string" || !instructions.trim()) throw new Error("请求必须包含非空 instructions");
    const sortedTools = sortTools(tools);
    const projected = projectRecords(records);
    if (!Array.isArray(extraItems)) throw new Error("extraItems 必须是数组");
    const counter = { stripped: projected.stripped };
    const input = [...projected.input, ...extraItems.map((item) => projectItem(item, counter))];
    const prefixKey = prefixFingerprint({ instructions, tools: sortedTools });
    const summary = {
        prefixKey,
        toolNames: sortedTools.map((tool) => tool.name),
        instructionsChars: instructions.length,
        inputItems: input.length,
        itemTypes: countItemTypes(input),
        records: { count: records.length, byKind: projected.byKind },
        strippedFields: counter.stripped,
        localFields: scanLocalFields(input).length,
    };
    return { instructions, tools: sortedTools, input, prefixKey, summary };
}