// edit / write / bash 的审批卡片。渲染是纯函数，宽度、行数上限都由参数决定；
// 默认给出可读的完整参数，Ctrl+O 切换原始 JSON——两种视图都不能代替显式票号审批。
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { collapseDiff, diffStats, lcsDiff } from "./diff.js";
import { countLines, firstLine } from "./tool-summary.js";

const BAR = "│";
const RULE = "─";

function fit(text, width) {
    return visibleWidth(text) > width ? truncateToWidth(text, width, "…") : text;
}

function bodyLines({ theme, approval, width, expanded }) {
    const args = approval.args ?? {};
    if (expanded) {
        return JSON.stringify(args, null, 2).split("\n").map((line) => theme.dim(fit(line, Math.max(1, width - 4))));
    }
    switch (approval.name) {
        case "edit": {
            const entries = lcsDiff(args.oldText ?? "", args.newText ?? "");
            const { added, removed } = diffStats(entries);
            // 增减统计是这个卡片的核心，先保它；路径放不下就截路径。
            const stats = `${theme.success(`+${added}`)} ${theme.danger(`-${removed}`)}`;
            const statsWidth = visibleWidth(`+${added} -${removed}`);
            const pathBudget = Math.max(4, width - 4 - statsWidth - 2);
            const header = `${truncateToWidth(theme.text(String(args.path ?? "")), pathBudget, "…")}  ${stats}`;
            const keep = [];
            const collapsed = collapseDiff(entries, 2);
            for (const entry of collapsed) {
                if (entry.type === "skip") { keep.push(theme.dim(`⋯ ${entry.text}`)); continue; }
                const ink = entry.type === "add" ? theme.success : entry.type === "del" ? theme.danger : theme.muted;
                const sign = entry.type === "add" ? "+" : entry.type === "del" ? "-" : " ";
                keep.push(`${ink(sign)} ${ink(entry.text === "" ? "(空行)" : entry.text)}`);
            }
            return [header, ...keep];
        }
        case "bash": {
            const command = String(args.command ?? "");
            return [theme.muted("命令"), ...command.split(/\r?\n/).map((line) => theme.text(`$ ${line}`))];
        }
        case "write": {
            const content = String(args.content ?? "");
            return [
                theme.text(`${firstLine(args.path, 80)}  ${theme.success(`+${countLines(content)}`)} 行`),
                ...content.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").map((line) => theme.muted(`  ${line}`)),
            ];
        }
        default: {
            const summary = args.path ? firstLine(args.path, 80) : firstLine(args.command ?? args.file ?? "", 80);
            return summary ? [theme.text(summary)] : [];
        }
    }
}

// 卡片行数上限：默认参数全展开，超长内容截断并明确提示，不静默省略。
export function approvalCardLines({ theme, approval, width, expanded = false, maxRows = 24, pendingCount = 0 }) {
    const lines = [];
    const label = `${theme.warning("审批")} ${theme.bold(theme.text(approval.approvalId))} ${theme.muted("·")} ${theme.info(approval.name)}`;
    const header = `${label} ${theme.dim(RULE.repeat(Math.max(0, width - visibleWidth(`${approval.approvalId} 审批 · ${approval.name}`) - 6)))}`;
    lines.push(fit(header, width));

    // 卡片行数预算：表头 1 行 + 正文 + 底线 + 收尾横线，总行数不超过 maxRows。
    const compact = width < 56;
    const footerRows = compact ? 3 : 1;
    const body = bodyLines({ theme, approval, width, expanded });
    const room = Math.max(1, maxRows - 2 - footerRows);
    const bodyWidth = Math.max(1, width - 4);
    for (const [index, line] of body.entries()) {
        if (index >= room - 1) {
            lines.push(fit(`${theme.dim(BAR)} ${theme.dim(`⋯ 还有 ${body.length - index} 行（Ctrl+O 查看完整 JSON）`)}`, width));
            break;
        }
        lines.push(fit(`${theme.dim(BAR)} ${truncateToWidth(line, bodyWidth, "…")}`, width));
    }

    // 审批底线：票号仍然是最可靠的无歧义表达，但不再逼人每次敲一长串。
    // 20 列这种极窄屏一行放不下快捷提示，就分行；宁可多占一行也不隐藏票号。
    const approve = theme.bold(`/approve ${approval.approvalId} y`);
    const reject = theme.bold(`/approve ${approval.approvalId} n`);
    const quick = `${theme.bold(theme.success("y"))} 批准 ${theme.muted("·")} ${theme.bold(theme.danger("n"))} 拒绝`;
    // 队列多于一张时给出批量拒绝的提示；单张时不必占地方。
    const batch = pendingCount > 1 ? `${theme.muted("·")} ${theme.bold(theme.danger("n!"))} 全部拒绝` : "";
    const hint = expanded ? "Ctrl+O 收起" : "Ctrl+O JSON";
    if (compact) {
        lines.push(fit(`${theme.dim(BAR)} ${quick}${batch}`, width));
        lines.push(fit(`${theme.dim(BAR)} ${approve}`, width));
        lines.push(fit(`${theme.dim(BAR)} ${reject}  ${hint}`, width));
    } else {
        lines.push(fit(`${theme.dim(BAR)} ${quick}${batch} ${theme.muted("（或")} ${approve} ${theme.muted("/")} ${reject}${theme.muted("）")}  ${theme.dim(hint)}`, width));
    }
    lines.push(theme.dim(RULE.repeat(Math.max(0, width))));
    return lines;
}