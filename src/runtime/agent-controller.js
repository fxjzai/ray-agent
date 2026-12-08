// 结构化控制入口；CLI/JSONL 只负责解析，不管理审批、消息调度或会话切换。
export function createAgentController(session, { store = null, memoryStore = null } = {}) {
    let active;
    let closed = false;
    function dispatch(command) {
        if (closed) throw new Error("输入已关闭");
        if (!command || typeof command !== "object" || Array.isArray(command)) throw new Error("命令必须是对象");
        const { type, content } = command;
        if (["prompt", "steer", "follow_up"].includes(type) && (typeof content !== "string" || !content.trim())) {
            throw new Error("消息不能为空");
        }
        switch (type) {
            case "prompt":
                if (session.running) throw new Error("正在运行：请使用 steer 或 follow_up");
                active = session.prompt(content);
                break;
            case "steer": session.steer(content); break;
            case "follow_up": session.followUp(content); break;
            case "approve": session.approve(command); break;
            case "cancel": session.abort(); break;
            // 只读透视：/context 与 /context all 返回同一快照并附带 detail 标记。
            case "context": return { accepted: true, detail: Boolean(command.detail), context: session.inspectContext() };
            case "usage": return { accepted: true, usage: session.usageSummary() };
            case "compact":
                if (session.running) throw new Error("正在运行：请等待本轮结束后再执行 /compact");
                return { accepted: true, action: session.compact().then((compacted) => ({ compacted })) };
            case "memory":
                if (!memoryStore) throw new Error("当前会话未挂载 MemoryStore");
                return { accepted: true, action: memoryStore.inspect().then((memory) => ({ memory })) };
            case "threads":
                if (!store) throw new Error("当前会话未挂载 ThreadStore");
                return { accepted: true, action: store.listThreads().then((threads) => ({ threads, currentThreadId: session.threadId })) };
            case "resume": {
                if (!store) throw new Error("当前会话未挂载 ThreadStore");
                if (session.running) throw new Error("正在运行：请先等待结束或 /cancel 后再恢复会话");
                const targetId = typeof command.threadId === "string" && command.threadId.trim() ? command.threadId.trim() : undefined;
                return {
                    accepted: true,
                    action: store.openThread({ threadId: targetId, resume: true }).then(async (loaded) => {
                        if (memoryStore) await memoryStore.refreshSnapshot();
                        session.replaceThread({ threadId: loaded.threadId, records: loaded.records });
                        return { resumed: loaded };
                    }),
                };
            }
            case "exit": close(); break;
            default: throw new Error(`未知命令：${String(type)}`);
        }
        return { accepted: true, threadId: session.threadId, runId: session.runId };
    }
    function close() { if (!closed) { closed = true; session.abort(); } }
    return { dispatch, close, get closed() { return closed; }, async wait() { return active; } };
}
