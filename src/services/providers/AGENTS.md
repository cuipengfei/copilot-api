# 外部 provider 转发

- 修改协议、端点或请求头时，读取 `provider-proxy.ts`；Google 原生请求见 `google.ts`。端点按协议与 provider 推导，Google 使用 v1beta，OpenCode、models.dev 与 DeepSeek native `alpha/search` 各有专用规则，不统一追加 `/v1`。
- 修改鉴权时，读取 `buildProviderUpstreamHeaders()` 与 `@copilot-api/runtime/config` 的 provider 配置解析；Anthropic 使用 `x-api-key` 或配置指定的 Bearer，Google 使用 `x-goog-api-key`，OpenAI-compatible 使用 Bearer。client key、Copilot/GitHub token 与 provider key 不得混用；仅转发协议允许的客户端 headers。
- 修改回包时，读取 `src/lib/http/proxy-response.ts`；保留上游 body/stream、status 与过滤后的 headers，沿用对应 helper 删除传输相关 headers，客户端回包再按 helper 处理 cookie 等信息，不透传原始 headers。
- 修改 provider key failover 时，读取 `../upstream-failover.ts` 与 `../execution/attempts.ts`；重建当前 key 的鉴权头，使用共享 attempts budget 与凭据 cooldown，并保留客户端取消、失败响应流清理及 quota 观察。
- 修改会话关联时，读取 `applyOpencodeSessionHeader()` 与 xAI Grok OAuth header 处理；OpenCode 与 xAI 使用各自的 vendor session headers，不套用 Copilot telemetry 或 interaction headers。xAI OAuth Responses 必须提供 `prompt_cache_key` 或 session affinity，缺少时拒绝请求。
