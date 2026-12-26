# Provider 适配指南

Messages 按有效 model/provider type 选择 Anthropic、Chat、Responses 或 Gemini，修改分流查 `messages/handler.ts` 与 `resolveProviderConfigForModel()`；顶层 Chat 的 provider alias 复用 `chat-completions/handler.ts`。HTTP 挂载以 `src/server.ts` 为准，Messages 仅使用 `/:provider/v1/messages`。

## 请求与响应护栏

- 显式参数优先于 model defaults；先按模型解析有效 config，再交给协议 handler，不重复维护 defaults。
- Auth 与 header allowlist 在 `src/services/providers/provider-proxy.ts` 统一组装；不能把客户端 gateway bearer 混入上游认证，也不能在 route 中另拼 x-api-key 或 beta headers。Body 改写后的 headers 处理查 `src/lib/http/proxy-response.ts`。
- SSE 与非 SSE 的错误/usage 分别处理；只有请求需要 stream 且上游为 SSE 时读取事件，其他响应保留真实状态与内容。Anthropic native 非流式响应使用 `respondProviderMessagesJson()`，不能绕过用量与 headers 处理。
- 修改 `messages/count-tokens-handler.ts` 时保留本地 tokenizer 计算与 `skipOAuthSession: true`；不访问推理上游或建立 OAuth 会话；错误正常传播，不伪造 token 数。
- 修改 `models/route.ts` 时保留 Codex/local catalog 与 display name 增强；保留透传与 body 增强后的 headers 路径。

## 按任务读取

- Safeguards 查 `src/routes/messages/safeguards-route.ts` 与 `messages/handlers/anthropic.ts`，保留 native 能力判定与本地 review 分流。
- Responses/Codex 查 `responses/handler.ts`、`src/services/execution/responses/provider.ts` 与 `src/services/codex/`，保留 provider 协议和账户边界。
- 图片查 `images/route.ts` 与 `src/routes/images/`；search 查 `alpha-search/route.ts` 与 provider-proxy，保留认证、取消、错误与用量，不套用 Messages 流语义。
