# Lesson 08（第二季收官完全体）：持久会话、Skills、10×10 上下文仪表盘与长期记忆

对应系列第九篇（第二季收官长文），代码节点 `lesson-08-agent-complete`。基于 `lesson-07-context-ledger`（`a83d306`）一次性补齐可长期持续使用的单 Agent 四大核心模块（纯本地零新增第三方 npm 依赖）。

## 四大功能模块

1. **会话持久化与崩溃自愈（`src/runtime/thread-store.js`）**
   - 区分跨进程 `threadId` 与单次运行 `runId`，只落盘完整提交记录与 `run_end` / `compaction`，不存 `text_delta` 碎片（`0600` 权限懒创建）。
   - 在 `session.js` 主链路 4 个提交点显式 `await` 刷盘（不挂容错不等待的 `onEvent`）。
   - `openThread()` 自动 `truncate` 强杀留下的尾部未换行半行，并将崩溃窗口悬空的工具调用封存为 `INTERRUPTED_TOOL_CALL`（`status: "unknown"`），绝不自动重放副作用。
2. **Skills 按需装载（`src/skills/skills.js`）**
   - 启动扫描 `skills/*/SKILL.md`，校验 YAML frontmatter、拦截重名与 `realpath` 软链越界；只有按名称固定排序的轻量目录摘要进入稳定前缀。
   - 提供 `load_skill` 与 `read_skill_resource` 工具按需装载指南正文与附属资源；Skill 内容仅作参考资料，执行写操作或脚本仍须通过第五篇审批。
3. **Claude Code 同款 10×10 `/context` 网格与调用对安全压缩（`src/ui/context-view.js`、`src/runtime/compaction.js`）**
   - `/context` 渲染 `10×10` 空间占比网格（`⛁` / `⛀` / `⛶` / `⛝`），实时拆分系统指令、基础工具、Skills、长期记忆、对话消息、剩余空间与压缩缓冲，按最近一轮真实 `usage.inputTokens` 自动比例校准；支持 `/context all` 展开账本明细，窄屏自动单栏降级。
   - 超大工具输出自动外置到 `artifacts/`；`/compact` 与自动水位线严格按「原子调用组」生成摘要检查点，绝不劈断 `function_call` 与 `function_call_output`，原 JSONL 记录保留可查。
4. **Hermes 式有界长期记忆与 SQLite FTS5 跨会话检索（`src/memory/memory-store.js`、`src/memory/thread-search.js`）**
   - 有界纯文本 `MEMORY.md`（超限显式报错不静默丢数据，同 key 纠错覆盖旧事实）；会话启动拍冻结快照注入稳定前缀，中途经审批写入/删除只落盘不抖动本轮前缀缓存。
   - 懒加载 Node 22 内置 `node:sqlite` FTS5 全文索引，用中日韩双字切分（2-gram）补齐 `unicode61` 中文短词盲区；严格校验会话授权边界，删除源会话后派生 FTS5 索引同步清零。

## 运行与验证

```bash
npm test
npm run check

# 启动完整 Agent（自动发现 workspace/demo-project/skills、挂载会话存储与长期记忆）
npm run start:08 -- workspace/demo-project

# 关掉终端或强杀后一键续聊
npm run start:08 -- --resume workspace/demo-project

# 终端内常用命令
# /context       查看 10×10 上下文空间网格与各类别占比
# /context all   展开完整请求账本明细
# /compact       折叠早期历史生成调用对安全的摘要检查点
# /memory        查看当前有界长期记忆条目与快照状态
# /threads       列出已保存的历史会话
# /resume [id]   切换或恢复指定历史会话
# /usage         查看跨轮 Token 与前缀缓存命中账单

# 离线全模块验证（不联网）
npm run demo:08

# 真实 DeepSeek 四大模块跨会话端到端实测
npm run demo:08 -- --live
```
