# GitHub 认证与用量边界

- 修改 GitHub 请求或鉴权时，读取 `../../providers/api-config.ts`；token exchange 与 usage 使用 `githubHeaders()`，`get-user.ts` 使用 `githubUserHeaders()`，device flow 使用 `getOauthAppConfig()` 的 OAuth app headers。OAuth 与 enterprise URL 从 `getOauthUrls()`、GitHub API 配置推导，不固定单一 app 或域名。
- 修改失败处理时，读取 `get-copilot-token.ts` 与 `get-copilot-usage.ts`；默认保留携带原始 status/headers/body 的 `HTTPError`。`omitErrorBodyLog` 仅省略 token 错误正文日志，仍保留原响应；`getCopilotUsage(..., redactError=true)` 在非成功响应时抛脱敏普通 `Error`，不得恢复正文日志或将原响应带入对外错误。
- 修改 usage 返回值时，检查 `/usage` 与 `/console/usage` 的消费者；无可用 GitHub token 时 `getCopilotUsage()` 返回 `null`。issued token 的 `endpoints.api` 是账户上游 host 的权威来源，保留 `endpoints.telemetry` 与 `token_based_billing` 计费标识。
- 修改 `poll-access-token.ts` 时，保持首次立即请求，后续等待 `(interval + 1) * 1000`；遵守服务端 interval 与 `slow_down`，到期、授权拒绝或取消即停止。网络错误与非成功响应等待后重试，不使用 tight polling。
- 修改 token 生命周期时，读取 `../token.ts`；本目录只负责外部请求，不另建 refresh/state 生命周期。网关的 `src/services/copilot/token-rotation.ts` 注册轮换 hooks，协调 telemetry 与会话失效。
