# Copilot 上游边界

## 协议与重试

- 修改 native Messages 兼容时，读取 `messages-compat.ts` 与 `../execution/messages-preprocess.ts`。常规 reorder 仅调整 `text`/`tool_use`，保留 `thinking`/`redacted_thinking` 原位；只有已判定 signature 拒绝后的显式 retry 才清除 thinking。adaptive thinking 按 capability 启用，并保留 `output_config.format`；`anthropic-beta` 经 allowlist 过滤。
- 修改错误重试时，区分 `messages-compat.ts` 的 native Messages `invalid_reasoning_effort` 降级与 `chat-completions-compat.ts` 的 signature/reasoning-field retry；transport、session 与模型/key failover 分别遵循 `request.ts`、`auto-session-retry.ts`、`../execution/attempts.ts` 的次数边界，不添加通用盲目重试。
- 修改请求头时，读取 `@copilot-api/runtime/providers/api-config` 与各协议 header builder；`X-Initiator` 由请求角色或显式 initiator 决定，用量查询不参与决策。一次请求固定凭据、host 与 model 快照，重试不得混用轮换后的账户数据。
- 修改回包时，保留 service 附着的 upstream headers 与 premium info 两条独立数据链，由 route 使用过滤后的 headers；成功、失败与后置 telemetry 使用同次请求 context 和实际响应模型。

## 会话与账户

- 修改 Auto/Fusion 时，读取 `auto-session.ts`、`auto-session-retry.ts` 与 `auto-probe-*` 对应入口；配对按账户身份、实际模型与 supported endpoints 选择，保持客户端 model。仅适用的 HTTP 请求附加 `Copilot-Session-Token`，Responses WebSocket 不附加；有效 Fusion 优先，已有 Auto 命中不等待后台 Fusion 探测。
- session token 被拒绝时，每条 HTTP 链每个来源最多尝试一次，来源用尽后去掉 token；Auto-first 链不在请求中途升级到 Fusion，connection-bound 错误交给协议兼容 retry。凭据轮换须使旧配对失效，旧身份的迟到响应不得登记或学习；探测历史不得代替当前身份的有效 token。
- 修改账户发布或缓存时，读取 `runtime.ts`、`token-rotation.ts` 与 `models-cache.ts`；`applyCopilotRuntime()` 同步凭据、host、计费信息、`vsCodeVersion` 与模型缓存。runtime token hooks 由网关注册，以协调 Auto/Fusion 失效、恢复探测及 telemetry 初始化。

## 特殊上游通路

- 修改 Decisions、SystemOne 或图片时，读取 `agent-host.ts`、`create-decisions.ts` 与 `create-systemone.ts`；`/v1/decisions`（含 SystemOne 转换）及 `/v1/images/*` 使用 GitHub bearer 与 agent-host headers，独立 `/v1/systemone` 使用 Copilot token。保留账户 host 推导与 override 规则，不可互换认证通路。
- 修改图片附件时，读取 `chat-attachments.ts`；上传缓存按 account/credential/host 隔离，不向不可信或 override host 上传。上游明确拒绝附件后仅清理本次实际发送的附件，不得删除同账户其他请求或其他账户的记录。
