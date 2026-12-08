export function parseTerminalCommand(value) {
    const line = value.trim();
    if (!line) return;
    if (["/exit", "exit", "quit", "退出"].includes(line)) return { type: "exit" };
    if (line === "/cancel") return { type: "cancel" };
    if (line === "/context") return { type: "context" };
    if (/^\/context\s+all$/i.test(line)) return { type: "context", detail: true };
    if (line === "/usage") return { type: "usage" };
    if (line === "/compact") return { type: "compact" };
    if (line === "/memory") return { type: "memory" };
    if (line === "/threads") return { type: "threads" };
    const resume = /^\/resume(?:\s+(\S+))?$/.exec(line);
    if (resume) return resume[1] ? { type: "resume", threadId: resume[1] } : { type: "resume" };
    const approval = /^\/approve\s+(a\d+)\s+(y|yes|n|no)$/i.exec(line);
    if (approval) return { type: "approve", approvalId: approval[1], allow: /^(y|yes)$/i.test(approval[2]) };
    const message = /^\/(steer|follow)\s+([\s\S]+)$/.exec(line);
    if (message) return { type: message[1] === "steer" ? "steer" : "follow_up", content: message[2] };
    if (line.startsWith("/")) {
        throw new Error("命令：/steer 内容、/follow 内容、/approve a1 y|n、/context [all]、/compact、/memory、/threads、/resume [id]、/usage、/cancel、/exit");
    }
    return { type: "prompt", content: line };
}

export const SEND_MODES = ["follow_up", "steer"];

export function toggleSendMode(mode) {
    return mode === "steer" ? "follow_up" : "steer";
}

export function shortcutCommands(value, { pending = [], running = false, mode = "follow_up" } = {}) {
    const line = String(value ?? "").trim();
    if (!line) return [];
    if (line.startsWith("/")) return [line];
    const lower = line.toLowerCase();
    if (lower === "n!" || lower === "all n") {
        if (!pending.length) throw new Error("当前没有待审批项");
        return pending.map((approval) => `/approve ${approval.approvalId} n`);
    }
    if (pending.length && ["y", "yes", "n", "no"].includes(lower)) {
        return [`/approve ${pending[0].approvalId} ${lower === "y" || lower === "yes" ? "y" : "n"}`];
    }
    if (!running) return [line];
    return [mode === "steer" ? `/steer ${line}` : `/follow ${line}`];
}
