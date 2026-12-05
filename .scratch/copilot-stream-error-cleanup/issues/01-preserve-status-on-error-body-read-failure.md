# 01: 错误正文读取失败时的状态码保留与结构化转发

Status: ready-for-agent

Blocked by: None

**What to build:** 当上游已经返回明确的 HTTP 错误状态码与响应头，但后续读取错误正文时发生超时、传输失败或客户端取消，让共享错误转发层按实际异常类型输出准确响应，保留已收到的状态码与允许透传的响应头，不再退化成通用纯文本 500；同时支持在 `HTTPError` 上携带预读阶段已经发生的正文读取异常，供兼容层直接移交。

**Spec:** [Copilot 流式错误转发、失败收尾期限与提前退出连接清理](../spec.md)

## 行为要求

- 共享错误转发层在处理 `HTTPError` 时，先写入现有允许透传的响应头（`Retry-After`、`x-request-id`、`x-oai-request-id` 以及 429 场景下的 `x-*` 响应头），再在明确的异常捕获边界内读取错误正文。
- 若读取错误正文时发生异常，或 `HTTPError` 已经携带来自上游兼容层的正文读取异常，按以下优先级返回响应：
  1. 客户端信号已中止，或异常属于客户端取消（`AbortError`）：返回 `499 Client Closed Request`。
  2. 异常属于上游超时（`UpstreamStreamInactivityTimeoutError` 或 `UpstreamHeadersTimeoutError`）：保留原 `HTTPError` 的 HTTP 状态码与允许透传的响应头，返回结构化 JSON `{ error: { type: "upstream_timeout", message } }`。
  3. 其他传输或流读取异常：保留原 `HTTPError` 的 HTTP 状态码与允许透传的响应头，返回结构化 JSON `{ error: { type: "error", message } }`，消息内容如实说明读取上游错误正文失败的原因。
- 绝不把不完整的半截正文当作有效上游 JSON 错误，也不把非超时读取失败统一写成超时。
- 当 `HTTPError` 已经携带正文读取异常时，共享错误转发层直接使用该异常进入上述分类，不再对响应体发起二次读取。
- 完整的 400、401、403、429、500、502、503 响应维持现有状态码、结构化错误正文、非 JSON 兜底包装与透传响应头策略；响应头尚未到达前触发的超时维持现有 `504` 与 `upstream_timeout` 行为。

## Acceptance criteria

- [ ] 上游返回完整 400、429、500 等错误响应时，原状态码、结构化错误体、兜底错误体与允许透传的响应头全部保持不变，私有响应头仍被过滤。
- [ ] 上游返回 429 响应头（含 `Retry-After` 与请求标识）后正文读取触发 `UpstreamStreamInactivityTimeoutError`，客户端收到 429 状态码、原透传响应头与 `{ error: { type: "upstream_timeout", message } }`，不再出现通用纯文本 500。
- [ ] 上游返回 400 或 500 响应头后正文读取发生普通传输或流损坏异常，客户端收到原状态码、原透传响应头与 `{ error: { type: "error", message } }`，消息如实说明读取失败，且类型为 `error`。
- [ ] 在上游返回错误响应头后读取正文期间客户端主动取消请求，客户端收到 `499 Client Closed Request`，且响应头前取消仍返回 `499`。
- [ ] 上游在返回响应头前触发超时，继续返回 `504` 与 `upstream_timeout`。
- [ ] 当 `HTTPError` 已附带预读阶段捕获的超时、传输或取消异常时，错误转发层不再次读取响应流，直接按上述三条规则输出对应响应。

## Verification

- 扩展共享错误转发测试套件，覆盖完整错误透传、429/400/500 正文读取超时、普通传输读取失败、读取期间客户端取消、预附带读取异常跳过重读以及响应头前超时。
- 运行完整共享错误转发测试模块与类型检查，确认零回归。
