# Lesson 06 番外：给 Agent 终端换张脸

对应系列番外篇（不占主线编号），代码节点 `lesson-06-extra`。上一篇是 `lesson-06-streaming`（`9528f27`）。

这一篇只动界面，不动 Agent 内核：

- `src/runtime/` 零改动，会话、审批、工具执行仍按第七篇的路径走；
- `--jsonl` 出口零污染，机器事件流不混入任何颜色码或装饰字符；
- 不新增第三方依赖，继续用 `@earendil-works/pi-tui@0.85.1`；
- 支持 `NO_COLOR` 与 20/40/80 列窄屏降级，原有 77 项测试全部保留通过。

## 运行

要求 Node.js ≥22.19.0。如果新 worktree 里没有依赖，可以复用已有安装：

```bash
# 软链已有依赖，或 npm install --ignore-scripts
ln -s /path/to/ray-agent/node_modules node_modules

npm test
npm run check

# 真实终端：启动卡、状态胶囊、审批 Diff
npm run start:06 -- workspace/demo-project

# 离线固定流截图存档，不联网
npm run demo:06-extra

# 20 / 40 列窄屏存档
npm run demo:06-extra -- --width=40 --scenario=approval
npm run demo:06-extra -- --width=20 --scenario=approval

# 真实 DeepSeek 两场景，消耗 API 用量
npm run demo:06-extra -- --live
```

## 六项视觉升级

| # | 位置 | 实现 |
|---|---|---|
| 1 | `src/ui/theme.js` | 真彩色 / 256 色 / `NO_COLOR` 三档；`fg/bg/bold/dim/reverse` 与胶囊 `pill/badge/code` |
| 2 | `src/ui/logo.js` | 5 行点阵 + 半块字符压缩成 3 行的 `RAY / AGENT` 块字符 Logo，纸白字配 `#FF3B3F` 信号红斜杠；40–63 列为 `RAY /`，<40 列退化成单行 |
| 3 | `src/ui/status-line.js` | 8 帧呼吸 Spinner；等待模型 / 流式生成 / 执行工具 / 等待审批四态胶囊；读秒与已收字符统计 |
| 4 | `src/ui/tool-summary.js` | `read/write/edit/bash` 折叠成单行徽章：路径或命令首行、`+N -M`、`durationMs`；成功绿 / 跳过黄 / 失败红 |
| 5 | `src/ui/approval-card.js` + `src/ui/diff.js` | `edit` 审批卡片 + 40 行 LCS 行级 Diff，红删绿增；`Ctrl+O` 切原始 JSON；底部固定显式票号 |
| 6 | `src/ui/tui.js` | 流式期间 `Text`，`message_end` 后换 `Markdown`；底部反显状态胶囊 + 快捷键栏 + OSC 8 路径链接 |

## 截图采集要点（给负责实跑的人）

1. 在 VS Code 集成终端或 iTerm2 里跑 `npm run start:06 -- workspace/demo-project`，确认 `TERM_PROGRAM=vscode` 或 `COLORTERM=truecolor`，否则只会看到 256 色。
2. 保留四张对比图：
   - 启动卡：80 列完整 Logo + 模型 + 工作区；
   - 审批卡：`edit` 的内联红绿 Diff 与 `/approve a1 y|n`；
   - 流式状态：`流式生成` 胶囊 + 实时字数 + 底部快捷键；
   - 窄屏降级：40 列（`RAY` 短 Logo）与 20 列（单行标识）。
3. 图注写清是「助手操控终端采集」，不是人工截图；固定流截图标注 `fixture`，真实模型截图标注 `DeepSeek`。

离线渲染存档在 `render-fixture.json`、`render-fixture-40.json`、`render-fixture-20.json`。它们是 Pi TUI 虚拟终端渲染结果，可断网核对布局，不替代真实终端截图。

## 验收

- `npm test`：106/106 通过（原有 77 + 新增 29）。
- `npm run check`：48 个 JavaScript 文件语法检查通过。
- `git diff --stat -- src/runtime/`：零改动。
- 真实 PTY 启动 `node src/streaming.js workspace/demo-project` 观察到 Logo、颜色码（`38;2;`）、启动卡、输入框。

## 边界

界面变好看了，审批的安全底线没有变：

- 审批仍需显式票号 `a1` 与 `y/n`，卡片只是把参数换个方式展示；
- `Ctrl+O` 只切换显示，不改变任何待审批状态；
- 审批失效、取消、插话的语义仍由 `src/runtime/approval-broker.js` 决定，UI 不参与判定；
- 非 TTY 输出强制降成无色，避免把 ANSI 写进日志或文件。

仍未实现：鼠标交互、多面板、工具 stdout 实时流、跨终端能力探测的完整矩阵。20/40/80 列之外更窄或更宽的布局没有逐一验收。