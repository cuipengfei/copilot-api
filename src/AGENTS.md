# 运行时代码指南

## 边界

运行时按四类职责分层：`routes/` 绑定 HTTP 与输出；`services/execution/` 与 `services/routing/` 负责编排、模型选择与 failover；`protocols/` 负责纯转换；`services/{copilot,providers,codex,xai,telemetry}/` 访问上游。各请求按路径按需组合，不保证经过每一层（例如原生 Chat 路径准备后直接调用 Copilot service）。修改协议查 `protocols/`；修改模型选择、failover 或发送顺序查 `services/execution/` 与 `services/routing/`，不在 HTTP 层复制上游兼容处理。

共享 state/config/paths/token/API headers 属于 `packages/runtime/`，共享类型属于 `packages/core/`，修改时读对应指南。请求、账户、Auto/Fusion 与 transport scoped caches 各有生命周期，不得将隔离数据复制到全局缓存。修改导入或语法边界时查 `tests/architecture-boundaries.test.ts` 与 `eslint.config.js`。

## 护栏

- 修改启动查 `main.ts` 与 `start.ts`：环境变量先设置，再动态加载依赖模块。`mcp` 的独立 fast path 不加载 citty 或网关；命令以 `main.ts` 为准。
- 修改挂载查 `server.ts`，保留 Messages 的 `/v1` 要求。Provider Chat 由顶层 Chat 的 provider alias 分流复用，挂载以该文件为准。
- 上游原始 response headers、客户端可转发 headers、premium metadata 分别维护：service 附着原始数据，`lib/response-headers.ts` 过滤 headers，HTTP 层决定 JSON/SSE。Body 改写保留 quota/rate-limit headers；JSON helper 不用于 SSE headers。
- 流式输出区分终态、错误与取消，保留 reader、iterator、计时器和 stream 的 `finally` 清理；错误或取消不生成成功日志。新业务日志使用 `consola` 或项目 logger，保留 `server.ts` 的 Hono logger 输出适配。

## 按任务读取

- Decisions/SystemOne 能力与转换：查 `lib/catalog/decision-models.ts`、`protocols/decisions/` 与对应 Copilot service，不能只凭 chat 能力判断。
- Request trace、准入与实际目标：查 `lib/http/request-trace.ts`、`lib/http/request-context.ts` 与 `services/routing/dispatch.ts`；真实上游尝试须执行 `prepareUpstreamAttempt()`，保留模型与计费权限，不记录明文凭据。
- Safeguards：查 `routes/messages/safeguards-route.ts` 与 `lib/http/messages-safeguards.ts`，保留 native/local review 分流与 reviewer 隔离。
- `/console/usage`：查 `routes/console/route.ts`、`routes/token-usage/route.ts` 与 `lib/token-usage/`；公开页面不代表用量和 trace 免鉴权，保留 API key 隔离与隐私过滤。
- 图片流或下载：查 `routes/images/` 与 `lib/auth/api-key-policy.ts`；非 SSE body 也可能通过 `deferRateLimitRelease` 持有并发租约，完成、错误或取消后才能释放。
