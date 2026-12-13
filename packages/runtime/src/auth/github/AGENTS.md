# GitHub Service Guide

## Overview

这里是 GitHub / Copilot 认证边界层：只负责向 GitHub 端点发请求、返回原始业务数据或保留原响应的 `HTTPError`，不负责刷新循环与全局状态编排。

## Where To Look

| Task | Location | Notes |
|------|----------|-------|
| Device code start | `get-device-code.ts` | 申请 OAuth device code |
| Device flow polling | `poll-access-token.ts` | 按服务端 interval 轮询 access token |
| Copilot token fetch | `get-copilot-token.ts` | `/copilot_internal/v2/token` |
| Usage / 暗渡门下之输入 | `get-copilot-usage.ts` | 配额查询与 forceAgent 决策 |
| Identity lookup | `get-user.ts` | 登录后打印 `login` |

## Critical Invariants

- 这里是原始 fetch 边界层；刷新循环、token 持久化与 token metadata 的编排在 `packages/runtime/src/auth/token.ts`，telemetry 与轮换钩子的网关补充编排位于 `src/services/copilot/token-rotation.ts`，不要回流到本目录
- `get-copilot-token.ts` 失败时必须抛带原始 status / headers / body 的 `HTTPError`，不能退化成普通 `Error`
- `pollAccessToken()` 从 device code 的 `interval + 1s` 开始轮询；`slow_down` 每次至少增加 5 秒并尊重服务端 interval；到期、拒绝授权或取消时停止，网络错误和非 2xx 响应等待后重试。
- `getSmartAgentDecision()` 取数不遂时，返主 `forceAgent: true` 以守配额之限；不可默默当作“预算无恕”

## Project-Specific Rules

- GitHub API 请求头优先走 `packages/runtime/src/providers/api-config.ts` 的 `githubHeaders(state)`；不要在每个 service 里复制 Authorization 与 editor headers。
- `getDeviceCode()` / `pollAccessToken()` 使用 `getOauthAppConfig()` 与 `getOauthUrls()` 选择 OAuth client、headers 和端点，不硬编码单一 GitHub app 或域名。
- 共享 runtime 的 `packages/runtime/src/auth/token.ts` 负责在 token exchange 后补充元数据，网关的 `src/services/copilot/token-rotation.ts` 注册轮换钩子以调用 `initTelemetry()` 与 `trackAuthNewToken()`；改返回 shape 时别漏 `endpoints.telemetry`，共享 runtime 不导入网关 telemetry。
- `getCopilotUsage()` 同时为 usage viewer 与暗渡之门之数据源；改返回接口时须一同检查 `quota_snapshots.premium_interactions`

## Anti-Patterns

- 在本目录里维护 `state.githubToken` / `state.copilotToken` 的并行副本；共享状态唯一来源是 `packages/runtime/src/state.ts`
- 为了省事，丢弃 GitHub 错误响应体，只保留字符串消息
- 修改 OAuth 轮询节奏却不考虑 `deviceCode.interval`
- 把暗渡门下之预算判别塞回 handler 或 route 层，绕开 `get-copilot-usage.ts`
