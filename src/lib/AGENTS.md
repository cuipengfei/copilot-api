# 网关共享基础设施

## 按变更场景读取

- 修改配置默认值或读写时，读取 `@copilot-api/runtime/config` 与 `packages/runtime/src/config/config-store.ts`；默认配置会合并写回用户文件，须保留用户设置及已有文件的兼容性。修改数据目录时读取 `@copilot-api/runtime/storage/paths`，保留 `COPILOT_API_HOME` 与 Windows/WSL 路径行为。
- 修改账户、token、请求头或 compact 标记时，读取 `@copilot-api/runtime` 的 `state`、`auth/token`、`providers/api-config`、`providers/opencode`、`providers/copilot-rate-limit` 与 `http/compact` 对应入口。runtime 暴露 token hooks，网关由 `src/services/copilot/token-rotation.ts` 注册；Auto/Fusion 的生命周期与重试规则见 `src/services/copilot/AGENTS.md`。
- 修改认证与调用额度时，读取 `auth/request-auth.ts`、`auth/api-key-policy.ts` 与 `http/request-context.ts`；PostgreSQL ledger admission 与 API key spending quota 均须 fail-closed，读取或写入不可用时不得放行计费请求。
- 修改图片流或中间件包装时，读取 `auth/api-key-policy.ts` 与 `token-usage/images.ts`；`RequestContext.deferRateLimitRelease` 必须穿透上下文包装，使租约延续到流结束、取消或失败，并清除延迟释放标记。
- 修改诊断记录时，区分 `http/trace.ts` 的 trace ID 与 `http/request-trace.ts` 的脱敏持久化 request trace；后者经 usage worker 保存调度、耗时和失败信息，不得写入凭据、提示词或响应正文。
- 修改 zstd 请求处理时，读取 `http/zstd-request.ts`；保留解压上限、删除旧 `content-encoding`/`content-length`、清空 Hono `bodyCache` 与原请求 signal。已有 `Uint8Array<ArrayBuffer>` 直接复用，避免额外复制。
- 修改用量唯一索引时，读取 `token-usage/db.ts`；迁移在 `BEGIN IMMEDIATE` 事务内将重复行的 `upstream_request_id` 置为 `NULL`，保留历史账目与最早记录的去重 ID；失败回滚，不得删除历史行。
- 修改响应元数据时，读取 `response-headers.ts` 与 `http/proxy-response.ts`；premium info 与 upstream headers 分别传递，service 附着原始 headers，回包前经对应 helper 过滤。JSON 与 SSE 使用各自回包路径。
- 修改模型目录或本地计数时，读取 `catalog/models.ts` 与 `catalog/tokenizer.ts`；修改设备身份时读取 `providers/deviceid.ts`；修改请求上下文或代理时读取 `http/request-context.ts` 与 `http/proxy.ts`。
- 修改 plugins 时，读取 `plugins/gateway-plugins.ts` 与 `http/request-events.ts`；请求不等待 plugin I/O，事件只携带允许公开的请求信息。修改 usage worker 或退出流程时，读取 `token-usage/runtime.ts` 与 `process-cleanup.ts`；先停止接收请求并等待结算、写入完成，再关闭数据库与 worker。
