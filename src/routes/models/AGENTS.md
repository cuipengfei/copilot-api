# 模型发现指南

聚合与 public ID 查 `model-discovery.ts`，客户端展示查相应 shaping handler，Copilot 缓存查 `src/services/copilot/models-cache.ts`。Discovery、shaping 与 cache 职责分离；其他路由直接复用 `getAggregatedModels()` / `getAgentModels()`，不经 HTTP 调用自身的 models 路由。

## 目录与账户边界

- Provider、local 与 builtin catalog 可以共同提供模型。区分 public ID 与上游 ID，不能用增强展示 ID 请求上游。
- Agent catalog 查 `getAgentModels()` 与 `default-models.ts`；DeepSeek 客户端同样使用 agent catalog。
- Decisions/SystemOne 识别复用 `src/lib/catalog/decision-models.ts` 的 `isDecisionModel()`，它同时识别 type 与仅含 Decisions/SystemOne 的 endpoint 集合；保留这类模型的 catalog 可见性。
- 全局 Copilot catalog 预热仅适用于 `!usesSharedOAuth()`、Copilot 已启用、没有其他 enabled provider 且缓存未加载的情况。Shared OAuth 下，模型发现经无参 `loadSharedCopilotRuntime()` 使用配置选定的共享账户（`providers.github-copilot.accountId`，未配置时要求共享账户唯一），不按生成请求的会话账户解析，也不回退到全局凭据。
- 刷新或账户切换保留 `models-cache.ts` 的 generation 隔离：旧账户或已停止刷新返回的结果不能覆盖新 catalog，也不能重新启动旧刷新循环。
- 上游 limits 可能在运行时缺失，保留对应处理；不伪造发布日期。排序、limits 与展示格式以 shaping 源码为准。
