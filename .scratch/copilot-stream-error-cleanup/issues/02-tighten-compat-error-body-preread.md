# 02: Copilot 兼容层错误预读边界收口与 429 断流端到端验证

Status: ready-for-agent

Blocked by: 01 (错误正文读取失败时的状态码保留与结构化转发)

**What to build:** 收口 Copilot 侧四处兼容层与重试层的错误正文预读逻辑，让不可重试状态码跳过多余读取、可重试状态码严格区分 JSON 格式错误与传输/超时/取消异常，并在真实 Chat 路由的本地 loopback 场景下验证 429 半截正文超时不再退化为通用纯文本 500。

**Spec:** [Copilot 流式错误转发、失败收尾期限与提前退出连接清理](../spec.md)

## 行为要求

- 统一 Copilot 侧四处非 2xx 错误正文预读的前置门槛，仅在命中各自可重试条件时读取错误正文：
  - Chat 兼容层仅在状态码为 400 时预读正文，判断是否为 thinking block 错误。
  - Messages 兼容层仅在状态码为 400 时预读正文，判断是否为 invalid reasoning effort 或 thinking block 错误。
  - Responses 兼容层仅在状态码为 4xx 且请求包含可剥离 reasoning item 时预读正文。
  - Auto Session 重试层仅在状态码为 400 或 401 且当前请求携带有效 session token 时预读正文。
- 未命中上述可重试条件的状态码（例如 Chat 与 Messages 的 429、500）直接跳过兼容层预读并抛出 `HTTPError`，把正文读取留给错误转发层单次完成。
- 四处兼容预读共用同一套安全读取与错误分类规则：
  - 正文完整读出且解析为有效 JSON 时，按既有条件决定是否重试。
  - 正文完整读出但内容不是合法 JSON（如纯文本、空正文或 JSON 解析 `SyntaxError`）时，按 spec 中各兼容层既有规则继续判定：需要匹配正文的重试分支视为未命中，保留原响应供错误转发；Auto Session 的 401 保留现有换源重试行为。合法 JSON 中的 "belong" 错误继续交由既有兼容层处理。
  - 读取正文过程中遇到上游超时、连接中断或客户端取消等非语法异常时，不再静默吞成空值，立刻终止重试判断，把已收到的原响应与该读取异常通过 `HTTPError` 一并向上抛出，同时保持既有的错误遥测记录；后续共享错误转发层直接按原状态码或 499 返回，不触发第二次超时等待。
- 当预读成功但未命中重试条件时，错误转发层仍能完整读到原错误正文，不破坏现有 400 非重试错误的转发结果。

## Acceptance criteria

- [ ] Chat 与 Messages 兼容层收到 429 或 500 响应时不触发预读克隆，直接抛出 `HTTPError`。
- [ ] Chat、Messages、Responses 与 Auto Session 在命中可重试状态码且正文为合法可重试错误 JSON 时，原有重试行为全部保持不变。
- [ ] Chat、Messages、Responses 中需要匹配正文的重试分支，以及 Auto Session 的 400 分支，遇完整非 JSON 文本、空正文或畸形 JSON 时不触发重试，下游仍能完整转发原正文。
- [ ] Auto Session 的 401 在正文完整读出但为纯文本、空正文或畸形 JSON 时，仍按现有规则换源重试；Chat、Messages、Responses 三条链路与 Fusion → Auto → 不携带 session token 的既有恢复测试继续通过，合法 JSON 中的 "belong" 错误保持现有兼容行为。
- [ ] 四处兼容层在命中可重试状态码但正文读取触发超时、网络断开或客户端取消时，不再静默吞错，向上抛出携带该读取异常的 `HTTPError`，由共享错误转发层直接返回原状态码下的结构化读取错误或 `499`，且不发生二次读取等待。
- [ ] 在真实 Chat 路由配合本地随机 loopback 模拟上游的端到端测试中，上游返回 429 响应头（带 `Retry-After` 与请求标识）和半截 JSON 后停发字节直至超时，真实路由返回 429、原透传头与结构化 `upstream_timeout` 错误，不再返回通用纯文本 500。
- [ ] 在同一端到端测试环境中，上游返回 400 响应头加半截 JSON 后超时，真实路由在单次超时窗口内返回 400 与结构化 `upstream_timeout` 错误；客户端在正文读取期间取消时返回 `499`。

## Verification

- 扩展并完整运行 Chat 兼容层、Messages 兼容层、Responses 兼容层与 Auto Session 重试测试模块，覆盖非可重试状态码跳过预读、需要匹配正文时的非 JSON 错误转发，以及超时/传输/取消异常传递；运行 `tests/auto-session-chains.test.ts`，保留既有纯文本 401 恢复断言，并补充完整空正文与畸形 JSON 的 401 恢复用例。
- 增加并运行真实 Chat 路由 + 本地随机 loopback 模拟上游的端到端测试，验证 429 与 400 断流超时、普通传输读取失败及客户端取消。
- 运行共享错误转发测试与类型检查，确认全链路一致。
