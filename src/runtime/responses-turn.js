import { parseResponsesOutput } from "./responses-output.js";
import { consumeResponsesStream } from "./responses-stream.js";
import { assembleRequest } from "./context.js";

// 默认保留 lesson-05 非流式行为；新入口显式打开 stream。
// records → assembleRequest 是唯一投影入口：稳定前缀（instructions + Skills 目录摘要 + 冻结记忆快照 + 排序 tools）
// 与追加 input 在此确定，prefixKey 与摘要随结果交回会话账本。
export function createResponsesTurn({
    client,
    model,
    workspaceRoot,
    tools = [],
    stream = false,
    instructions,
    skillsCatalog = "",
    memorySnapshot = "",
}) {
    const fallback = [
        "你是 Coding Agent，可以读取、创建、精确修改文件，并运行命令验证结果。",
        `当前工作区是 ${workspaceRoot}。文件工具只能访问该目录；bash 的 cwd 限制不是安全沙箱。`,
        "修改前先读取，修改后用真实测试验证。write、edit、bash 及记忆写入/删除需要逐次审批。",
        "TOOL_DENIED 表示拒绝，不要重试或换工具绕过。STEERING_SKIPPED 表示调用未开始，请按随后用户的新要求重新判断。",
        "INTERRUPTED_TOOL_CALL 表示上一进程在工具落盘前中断，恢复时不会自动重放副作用，请先核实当前状态。",
        "CANCELLED 表示取消，已发生的副作用不会回滚。只依据实际工具结果报告。",
    ].join("\n");

    const resolvePart = (part) => (typeof part === "function" ? part() : (part ?? ""));
    const resolveInstructions = () => {
        const base = typeof instructions === "function" ? instructions() : (instructions ?? fallback);
        const skillsBlock = resolvePart(skillsCatalog).trim();
        const memoryBlock = resolvePart(memorySnapshot).trim();
        return [base, skillsBlock, memoryBlock].filter(Boolean).join("\n\n");
    };

    const runTurn = async ({ records = [], input = [], signal, onEvent, onRequest }) => {
        const request = assembleRequest({ instructions: resolveInstructions(), tools, records, extraItems: input });
        const body = {
            model,
            instructions: request.instructions,
            tools: request.tools,
            input: request.input,
            ...(stream ? { stream: true } : {}),
        };
        // 摘要来自本次真正发出的请求，不是事后重新推算；先交账再等网络。
        onRequest?.(request.summary);
        const response = await client.responses.create(body, { signal });
        const result = stream
            ? await consumeResponsesStream(response, { input: request.input, signal, onEvent })
            : parseResponsesOutput(response, request.input);
        return { ...result, prefixKey: request.prefixKey, summary: request.summary };
    };

    runTurn.describeBaseline = () => ({
        model,
        instructions: resolveInstructions(),
        tools: structuredClone(tools),
    });

    return runTurn;
}
