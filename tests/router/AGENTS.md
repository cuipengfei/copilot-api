# Router 测试指南

继承 `tests/AGENTS.md` 的隔离与资源清理要求；router 的运行护栏见 `router/AGENTS.md`。

## 按任务读取

| 修改范围 | 先读测试 |
|---|---|
| parser、binding key、usage/header 输入 | `lib.test.ts` |
| 选点、状态与 status 展示 | `state.test.ts` |
| 转发、冷却、重试与 SSE | `proxy.test.ts`、`integration.test.ts` |
| 实例开关与 PATCH 校验 | `disabled-ports.test.ts`、`instance-toggle.test.ts`、`patch-endpoint.test.ts` |
| dashboard 静态资源 | `dashboard-static.test.ts` |
| dashboard/PiP 展示与生命周期 | `dashboard-session-visuals.test.ts` |

## 编写与验证

- 直接调用 handler/state helpers，复用 `createFetchStub()`，注入 `fetchImpl` 与 `now`，不启动真实 Router 监听端口，也不把全局 fetch 变成跨用例共享依赖。
- least-loaded 平局含随机性，使用候选集合或 sticky 复用的相等性断言，不固定端口顺序。
- 改转发或配额时，跨 parser、state/status、proxy/SSE 检查完整行为；连接/fetch 失败的 502 与 402/429、SSE `quota_exceeded` 的冷却重试分别验证。
- 修改 session 来源或 binding key 时，同时检查 `lib.test.ts` 与 `integration.test.ts` 的会话 header 和 `prompt_cache_key` fallback 用例。
- dashboard 用例动态读取 HTML/JS，修改资源后显式运行读取它们的测试，不只依靠 `test:changed`。
- 临时 HTML 文件、SSE reader、订阅者与共享 routing state 都由用例清理，避免其他用例继承状态。

完成标准：受影响的状态、转发或资源用例通过；随机选择使用稳定的语义断言，PiP/stream 用例结束后无刷新任务、reader 或临时文件残留。
