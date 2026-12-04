# Lesson 07：请求账本、消息三分账与 KV 缓存观测

对应系列第八篇（第二季第 2 篇），代码节点 `lesson-07-context-ledger`。基于 `lesson-06-extra`（`b90828d`）继续演进。

## 本篇新增

1. **消息三分账与稳定前缀组装（`src/runtime/context.js`）**
   - 会话内部保存结构化记录信封（`recordId`、`createdAt`、`kind`、`origin`、`turn`、`runId` + `items`），为下一篇 JSONL 持久化铺平契约。
   - `assembleRequest()` 将稳定前缀（`instructions` + 按名称排序的 `tools`）与增量 `input` 分开计算，生成 SHA-256 短指纹 `prefixKey`。
   - 严格隔离本地与界面元数据（`runId`、`sequence`、`approvalId`、`durationMs`、`recordId` 等绝不进入请求体），同时原样保留 DeepSeek 续轮所需的 `reasoning` 等供应商字段。
2. **接回流式 `usage` 与缺失值诚实表达（`src/runtime/usage.js`）**
   - 归一化 `inputTokens`、`outputTokens`、`totalTokens` 与 `cachedTokens`（兼容 `input_tokens_details.cached_tokens` 及 `prompt_cache_hit_tokens`）。
   - **缺失 ≠ 0**：供应商未返回的字段保留为 `null`（状态栏显示 `?`，`/usage` 面板显示 `unknown`），绝不在适配层伪造 `0`。
3. **状态栏实时账本与 `/context`、`/usage` 透视面板**
   - 兑现上一篇番外预告：状态栏实时显示 `in · cache · out`，窄屏按优先级自动折叠。
   - `/context` 在终端打印当前请求的 `prefixKey`、工具顺序、`input` 条目构成与本地字段泄漏扫描结果（应恒为 `0`）。
   - `/usage` 列出整段会话每轮与累计的 Token 及缓存命中明细。
4. **顺手补齐的终端懒人快捷交互（仅在 `src/ui/`，不降级内核契约）**
   - 待审批卡片激活时：输入框直接敲 `y` / `n` 回车即批准/拒绝队首调用，敲 `n!` 一键按序拒绝全部待审批（底层 `approval-broker` 仍强制显式 `approvalId`，JSONL 不受影响）。
   - 运行中免斜杠输入：直接打字回车即可追加，按 **`Tab`** 键一键在 `[排队 ⇥切插话]` 与 `[插话 ⇥切排队]` 之间切换（原有 `/steer`、`/follow`、`/approve` 100% 兼容）。

## 运行与验证

```bash
npm test
npm run check

# 交互终端（体验状态栏 Token 账本、/context、/usage、y/n 与 Tab 切换）
npm run start:07 -- workspace/demo-project

# 离线规则与固定流验证（不联网）
npm run demo:07

# 真实 DeepSeek 稳定前缀 vs 动态时间戳前缀对照实验
npm run demo:07 -- --live
```

## 能力边界

- 客户端只能保证请求前缀组装稳定，服务端 KV 缓存属于 best-effort，受缓存单元阈值与服务端调度影响，不能承诺“相同前缀 100% 命中”。
- 当前记录仍保存在进程内存中，退出即清空；下一篇（`lesson-08`）在此记录结构上实现 JSONL `ThreadStore` 持久化与恢复。
