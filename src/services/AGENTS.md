# 上游服务边界

## 调用职责

- HTTP 绑定在 `src/routes/`，负责客户端输入与回包；`execution/` 编排协议执行，`routing/dispatch.ts` 选择模型目标，`routing/translate-request.ts` 绑定本次尝试的配置与账户信息，`src/protocols/` 负责格式转换。Copilot、Codex、xAI 与外部 provider 的通信分别经对应 service。
- 修改模型或 key failover 时，读取 `upstream-failover.ts` 与 `execution/attempts.ts`；嵌套调用共享 attempts budget，模型与凭据 cooldown 使用独立 scope。切换候选前清理前次响应流，保留取消与失败分类；备用模型不继承前次候选已修改的消息、工具或 compact 状态。
- 修改 HTTP transport 时，读取 `upstream-http.ts`；请求头超时、流空闲超时与客户端取消覆盖完整响应生命周期，结束、失败和取消均清理 reader、timer 与监听器。已有有界重试不允许扩展为盲目重试。
- 修改 Responses WebSocket 时，读取 `responses-websocket*.ts` 及 `copilot/`、`codex/` 的调用方；在创建流、消费响应前捕获请求、凭据与会话上下文，续传和中断不得读取已经变化的当前账户或会话。

## 按变更场景读取

- 修改具体后端时，读取 `copilot/AGENTS.md`、`providers/AGENTS.md` 或 `telemetry/AGENTS.md`；外部多协议 provider 主入口为 `providers/provider-proxy.ts`。Codex、xAI 的执行入口在 `codex/` 与 `xai/`，网关 OAuth 编排在 `auth/`；GitHub auth/usage 的请求边界见 `packages/runtime/src/auth/github/AGENTS.md`。
- 修改共享 OAuth、配置或 usage 持久化时，读取 `packages/runtime/src/auth/shared-oauth.ts`、`packages/runtime/src/config/shared-config-context.ts`、`src/lib/token-usage/configured-operations.ts` 与 `packages/cluster/src/` 下 `auth/`、`config/`、`usage/` 的对应 store。PostgreSQL ledger admission 与 API key spending quota 必须 fail-closed；只有 telemetry 发送失败不阻塞业务请求。
- 修改客户端版本或身份初始化时，读取 `vscode-env.ts`；`cacheVSCodeVersion()` 在此调用 `get-vscode-version.ts`，版本来自 runtime 配置。修改模块依赖或语法时，遵循 `tests/architecture-boundaries.test.ts` 与 `eslint.config.js` 的自动检查。
