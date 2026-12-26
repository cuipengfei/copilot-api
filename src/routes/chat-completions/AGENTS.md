# Chat Completions 路由指南

修改 HTTP/payload 查 `handler.ts`；修改 failover 查 `src/services/routing/dispatch.ts`；修改上游兼容查 `src/services/copilot/chat-completions-compat.ts`。`dispatchGeneration()` 逐候选尝试，payload 改写不得污染后续候选，已提交客户端流后不能重新开始响应。

## 请求护栏

- `resolveCopilotRequestRuntime()` 提供请求所属账户的 runtime，模型映射与上游调用不能改用全局账户状态。
- 修改输出上限查 `prepareChatCompletionsPayload()` / `normalizeGptMaxTokens()`：尊重 `max_tokens` / `max_completion_tokens`，保留 GPT 出站字段迁移；defaults 与转换由 handler 维护。
- Thinking/signature retry 由 `chat-completions-compat.ts` 维护；读取错误正文失败时保留原 response 与读取异常的 `cause`，不能伪造 signature 判断。
- Service 维护 request ID、initiator 与 vision headers，route 消费结果，不复制 compat/retry/header 计算或手工覆盖 request ID/initiator；Messages 的 subagent 处理不能直接套用。

## 输出护栏

`streamSSE()` 保留终态与 `[DONE]`，区分错误、取消和上游中断。只有无错、无取消且完整完成时才输出成功日志；失败后的 usage 收集不改变失败状态。

JSON/SSE 共用 `src/lib/response-headers.ts` 过滤 headers，premium metadata 单独统计。保留晚到 usage 与 `finally` 清理，不能直接返回原始上游 stream。
