export function parseTerminalCommand(value) {
    const line = value.trim();
    if (!line) return;
    if (["/exit", "exit", "quit", "退出"].includes(line)) return { type: "exit" };
    if (line === "/cancel") return { type: "cancel" };
    if (line === "/context") return { type: "context" };
    if (line === "/usage") return { type: "usage" };
    const approval = /^\/approve\s+(a\d+)\s+(y|yes|n|no)$/i.exec(line);
    if (approval) return { type: "approve", approvalId: approval[1], allow: /^(y|yes)$/i.test(approval[2]) };
    const message = /^\/(steer|follow)\s+([\s\S]+)$/.exec(line);
    if (message) return { type: message[1] === "steer" ? "steer" : "follow_up", content: message[2] };
    if (line.startsWith("/")) throw new Error("命令：/steer 内容、/follow 内容、/approve a1 y|n、/context、/usage、/cancel、/exit");
    return { type: "prompt", content: line };
}

// TUI 懒人快捷键 → 显式命令。只做字符串归一，不改变任何审批语义：
// 单次 y/n 展开成带票号的 /approve，批量拒绝按当前队列顺序逐条展开；
// 运行中直接回车按当前模式（排队 / 插话）入队。显式斜杠命令永远原样优先。
export const SEND_MODES = ["follow_up", "steer"];

export function toggleSendMode(mode) {
    return mode === "steer" ? "follow_up" : "steer";
}

export function shortcutCommands(value, { pending = [], running = false, mode = "follow_up" } = {}) {
    const line = String(value ?? "").trim();
    if (!line) return [];
    if (line.startsWith("/")) return [line];
    const lower = line.toLowerCase();
    // 批量拒绝：按当前待审批队列顺序逐张拒绝，每张仍是一次显式 resolve。
    if (lower === "n!" || lower === "all n") {
        if (!pending.length) throw new Error("当前没有待审批项");
        return pending.map((approval) => `/approve ${approval.approvalId} n`);
    }
    // 待审批时 y/n 只映射到队首；带其他文字的输入不会被吞掉。
    if (pending.length && ["y", "yes", "n", "no"].includes(lower)) {
        return [`/approve ${pending[0].approvalId} ${lower === "y" || lower === "yes" ? "y" : "n"}`];
    }
    if (!running) return [line];
    // 运行中：无需斜杠，按当前模式入队。显式 /steer、/follow 仍走原解析。
    return [mode === "steer" ? `/steer ${line}` : `/follow ${line}`];
}