# Responses 路由指南

## 执行入口

`handler.ts` 通过 `http-execution.ts` 绑定 HTTP，实际编排在 `src/services/execution/responses/execute.ts`。Native/provider 与本地行为/task title 分别查同目录的 `native.ts` / `provider.ts` / `local-behavior.ts` / `task-title.ts`。

`preflight.ts` 不在生产调用链。生产工具变更位于 `execute.ts`，仅改 preflight 不改变生产行为。模型不支持原生 Responses 时先选 Chat/Messages fallback，仅 endpoint plan 为 unsupported 时返回 400；Messages fallback 的协议转换位于 `src/protocols/messages-responses/`。

## 流式与 continuation 边界

- 流输出/失败查 `src/services/execution/responses/stream.ts` 与 `src/services/execution/responses/stream-failure.ts`。单次终态不可重复，错误不可被后续成功覆盖；缺少终态或本地异常为失败，取消与完成分别清理。
- Copilot 的下游 JSON 经 `src/services/execution/responses/stream-id-sync.ts` 的 `createCopilotResponsesSseMessage()` 同步 ID；`fixStreamIds` 为内部函数。Provider/Codex 不套用该处理。
- ID 同步只修改 downstream JSON。WebSocket continuation 保留上游原始 `response.completed` ID，供 `previous_response_id` 使用；查 `src/lib/responses-continuation/` 与 `src/services/responses-websocket-continuation.ts`，不能将客户端展示 ID 写入 continuation 状态。
- 已完成 compaction item 的 ciphertext 不得被后续 completed snapshot 的另一份密文覆盖，保持客户端 checkpoint 连续。
- Chat fallback 查 `chat-handler.ts`、`messages-handler.ts` 与 `src/routes/messages/api-flows.ts`。`renderChatMessagesStream` 桥接允许普通 stop 及时关闭客户端 SSE，并继续收集上游 usage；直接 Messages→Chat 流仍须等待上游排空。
- Attached headers 与 premium metadata 分别维护；JSON/SSE 保留过滤后的 quota/rate-limit headers，包装或读取首帧不能丢失附着数据。保留 iterator、计时器与 stream 的 `finally` 清理。

## 输入与准入

- Reasoning replay 查 `src/services/copilot/responses-compat.ts`；HTTP belong-4xx 的单次重试与已学习的首发处理按明确身份、模型、上游 URL 和认证 token 隔离，不能跨账户复用。Normalize 保留 reasoning 的 id/type/summary，不能把此策略推广到 WebSocket。
- Compact/context-management 查 `src/services/execution/responses/utils.ts`，并同步检查 Messages 的调用入口；保留原生路径的启用条件与 fallback 的 replay 处理，不能对所有路径统一裁剪。
- 压缩输入查 `src/lib/http/zstd-request.ts`：在 JSON 解析前处理 zstd，保留解压大小限制、无效输入错误和客户端取消；不能将压缩 body 当作普通 JSON 转发。
- 每次上游发送前执行 `src/lib/http/request-context.ts` 的 `prepareUpstreamAttempt()`，保留模型、计费准入与实际目标记录；没有 plugin observer 也不能跳过。
