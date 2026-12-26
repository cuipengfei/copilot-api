# Router 指南

本文件补充根 `AGENTS.md`；测试入口与写法见 `tests/router/AGENTS.md`。

## 分层

独立 `router/` 不在 `tests/architecture-boundaries.test.ts` 的扫描范围内，修改时保留以下职责边界：

- `lib.ts` 负责无状态的解析、计算与格式化；状态和 I/O 由 `state.ts` 管理。
- `state.ts` 管理 `StickyRouterState`、路由决策、代理、SSE 与 dashboard handler；`sticky-router.ts` 负责读取配置、发现实例模型和启动监听。
- classic 与 v2 dashboard 共用后端 API；前端展示不自行解析或修复上游 quota。新增业务状态不放入启动入口或页面。

## 启动与安全

- 多实例启动使用 `bash router/start.sh`；单独启动入口为 `router/sticky-router.ts`。配置与参数从脚本和 `TOKENS_PATH` 读取，token 不进入代码、文档、日志或 fixture。
- `start.sh` 保留“校验配置与端口 → 启动实例 → 等实例就绪 → 启动 Router → 等 router/dashboard 两个监听就绪”的顺序。usage 预取不阻塞监听，单个实例的预取失败不影响 Router/dashboard 或其他实例服务。
- 修改实例注册与启动参数时，同时检查 `parseInstances` 和 `start.sh`：router 使用 `allowedModels` 限制模型范围，禁用状态由 `disabledPorts` 管理；实例凭据与账户参数经 `start.sh` 交给实例。

## 路由与统计护栏

- 修改 binding key 或选点时，检查会话 header、`prompt_cache_key` fallback、模型可用性、实例禁用与冷却。`x-oc-provider` 用于观测，不改变会话归属；无 model 时先排除禁用与冷却端口，再选点；该路径不套用有 model 路径的 sticky 与候选重试。
- 连接失败或未知模型的 502，与配额冷却分别处理。402/429 与 SSE `quota_exceeded` 会冷却实例；有 model 的请求可尝试其他候选，全部冷却时可返回 503 与 `Retry-After`，保留这些失败语义。
- 辅助路径按 URL pathname 判定，包含 `/health`；与 `src/server.ts` 注册路由的对应关系由 `tests/router/state.test.ts` 核对。它们照常转发，但不参与真实 LLM 调用统计；有 model 的请求仍按对应分支处理 sticky、重试与 snapshot，无 model 的请求走无模型分支。改过滤时同步检查 history、SSE、计数、费用及隐藏 binding；同一会话随后出现 LLM 请求时恢复展示。
- usage 可在初始 route record 之后通过 `history_update` 补充。`totalNanoAiuSinceStart` 是启动以来累计费用，清 history 不清该累计值；路由历史不能当作永久账单。
- 请求费用来自 `copilot_usage.total_nano_aiu`，按 `10^9 nano AIU = 1 AI Credit = 0.01 USD` 展示，不用请求次数估算。排查账单使用实例 API 与当前数据源配置，不假设固定本地 SQLite 文件。
- quota/header snapshot 按字段合并 last-known-good，缺失不等于零，不完整响应不能抹去已知数值。usage 解析优先使用 `credits_used`；启动预取与 `POST /api/usage/refresh` 手动刷新都复用 `lib.ts` parser，修改时检查两条路径。

## Dashboard 与 PiP

- 修改页面行为时检查 classic 与 v2；Document PiP 需能力检测，由用户操作打开，并独立刷新 status/history，不能只依赖主页面 SSE。
- PiP 关闭时清除刷新 interval；保留双列网格与折叠/展开布局。resize 成功后才同时更新展开状态与 CSS class，失败保留原尺寸和状态，避免页面与窗口尺寸不一致。
- quota 不完整时，不把部分实例之和显示为精确总额或预算；负剩余额度不显示为负预算。
- PiP 的 “today used” 读取启动以来累计费用，不代表按自然日查询的账单。Top requests 与当前 history 窗口有关，不代表全部历史请求。

修改转发或观测时同步检查 parser、state、SSE 与 classic/v2 dashboard；从仓库根目录经 `bun run test <测试路径>` 运行受影响用例，按 `tests/router/AGENTS.md` 的完整任务地图选择入口；PiP 入口为 `tests/router/dashboard-session-visuals.test.ts`，静态分发入口为 `tests/router/dashboard-static.test.ts`。

完成标准：受影响用例覆盖路由与观测口径；涉及启动时 readiness 均通过，涉及页面时 classic/v2 与 PiP 的刷新、关闭、resize 失败及缺数据展示均保持上述行为。
