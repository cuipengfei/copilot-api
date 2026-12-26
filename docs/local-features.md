# 本地功能与上游接入

本文记录同步上游时需要保留的功能与运行护栏。源码决定参数、字段和默认值；修改相关能力时按本节指针读取对应模块，验证公开入口与消费者可见结果。

## 1. 共用 HTTP 与折扣会话

Chat、Messages、Responses 的 HTTP 请求共用 [request.ts](../src/services/copilot/request.ts) 与 [upstream-http.ts](../src/services/upstream-http.ts)。取消原因传播到当前上游；发送前已取消时不访问上游，等待 headers 与读取 body 时均响应取消。正常完成、异常和取消都释放监听器、计时器及 body；已收到的用量继续记录。TLS 错误由 [tls-retry.ts](../src/services/tls-retry.ts) 判定，最多重试一次。

[auto-session-retry.ts](../src/services/copilot/auto-session-retry.ts) 管理 Fusion → Auto → 原价的有限发送链。仅当前模型、端点与凭据身份匹配的有效候选可附加 `Copilot-Session-Token`；明确的 session 拒绝只使实际发送来源的候选失效，普通参数错误不改变配对。后台刷新失败不阻断其他来源或原价发送，成功生成不重放。协议兼容重试使用当前 payload 与 headers；413 图片处理可重新进入生成链，各链分别计数。Responses WebSocket 不附折扣 token，也不因配对存在而切换传输。

[auto-session.ts](../src/services/copilot/auto-session.ts) 管理双来源探测、刷新和身份切换：有效 Fusion 优先，已有 Auto 时不等待 Fusion；无配对时只作有界等待。每个来源独立维护轮次、冷却与权限拒绝状态，身份异常暂停探测；凭据切换等待 token 和账号元数据就绪，迟到结果不能登记到新身份或覆盖更新候选。配对到期依据上游 expiry，不使用促销日期控制启停。普通 Auto 与 Fusion Standard 使用 [get-auto-selection.ts](../src/services/copilot/get-auto-selection.ts)，High 使用 [get-fusion-selection.ts](../src/services/copilot/get-fusion-selection.ts)。

探测题面与身份由 [auto-probe-prompts.ts](../src/services/copilot/auto-probe-prompts.ts) 管理；[auto-probe-source-prompts.ts](../src/services/copilot/auto-probe-source-prompts.ts) 提供共享源码任务与采样，[auto-probe-sample.json](../src/services/copilot/auto-probe-sample.json) 保存源码样本。[auto-probe-history.ts](../src/services/copilot/auto-probe-history.ts) 按端口与 writer 保存历史：不写凭据或 session token，writer 只修改自己的文件；末尾未完成记录可恢复，中间损坏仍报错。历史命中需要重新取得当前 token。

逐请求 `logAutoSessionSelection` 记录模型、source、expected_discount，以及适用的 endpoint/transport；字段安全转义为单行，不输出 token、题面、源码或原始错误。配对取得与预期折扣不等于账单确认，费用以第 5 节为准。

**验收重点**：公开 service 的取消传播、有限降级、双来源及身份隔离；参考 [auto-session-retry.test.ts](../tests/auto-session-retry.test.ts)、[auto-session-discovery.test.ts](../tests/auto-session-discovery.test.ts)、[upstream-http-lifecycle.test.ts](../tests/upstream-http-lifecycle.test.ts) 与 [auto-session-websocket-local.test.ts](../tests/auto-session-websocket-local.test.ts)。

## 2. Native Messages 与 Chat 兼容

[messages-compat.ts](../src/services/copilot/messages-compat.ts) 处理原生 Messages：直接图像与 `tool_result` 图像都保留 vision 标记；仅模型支持 adaptive thinking 且工具选择允许时补 effort，并保留 `output_config.format`。调整 text/tool_use 顺序时保留 thinking/redacted_thinking 的位置。首次请求保留完整 thinking，仅匹配的 400 effort/thinking 错误执行对应单次重试。

完整 Claude metadata 的 Messages proxy 使用 GitHub token 与每请求的新 request ID，Telemetry 使用同一 ID。末条 user 包含非工具结果内容时默认来源为 user，工具结果或 assistant 续写为 agent；显式选项优先。compact 与子 agent header 按请求信息处理，不按账号额度改写来源。

[chat-completions-compat.ts](../src/services/copilot/chat-completions-compat.ts) 仅在 400 signature/cannot-be-modified 错误时移除 assistant 的 reasoning 字段并重试一次；保留工具调用和原始 payload。显式 `reasoning_effort` 保留，缺省值按模型能力收敛；直接 Chat 与 Responses → Chat 共用该行为。

接入保留在 [create-messages.ts](../src/services/copilot/create-messages.ts) 与 [create-chat-completions.ts](../src/services/copilot/create-chat-completions.ts)。**验收重点**：图像、工具、格式、thinking 与显式参数均不被无关重试改变；参考 [messages-compat.test.ts](../tests/messages-compat.test.ts)、[chat-completions-compat.test.ts](../tests/chat-completions-compat.test.ts) 与 [messages-api-flows.test.ts](../tests/messages-api-flows.test.ts)。

## 3. Responses replay 与 fallback

[responses-compat.ts](../src/services/copilot/responses-compat.ts) 处理 HTTP reasoning replay。首次发送保留 `reasoning.encrypted_content`；仅含字符串 `error.message` 的 4xx `belong` 错误且存在可处理 reasoning 时重试一次。学到失败后按同一身份、模型和认证范围处理后续请求，移除 encrypted content 时保留 id/type/summary；没有明确身份不学习。身份来源见 [reasoning-replay.ts](../src/lib/reasoning-replay.ts)，WebSocket 不使用学习缓存。

[Responses execute](../src/services/execution/responses/execute.ts) 与 [HTTP binding](../src/routes/responses/http-execution.ts) 通过 [local-behavior.ts](../src/services/execution/responses/local-behavior.ts) 选择 Chat fallback。转换由 [chat-handler.ts](../src/routes/responses/chat-handler.ts) 与 [responses-from-chat.ts](../src/routes/responses/responses-from-chat.ts) 处理，保留工具调用、output item 生命周期与有序事件。JSON/SSE、错误和用量仍由公开 [create-responses.ts](../src/services/copilot/create-responses.ts) 及对应执行链处理。

Copilot `/responses` 的正整数输出上限在 1–15 tokens 时提高到 16。原生请求显式 `reasoning.effort` 优先，缺省值使用配置并按能力收敛。

**验收重点**：受限 replay 不清除无关历史，fallback 保留内容、工具与失败前输出；参考 [responses-compat.test.ts](../tests/responses-compat.test.ts)、[responses-handler.test.ts](../tests/responses-handler.test.ts) 与 [responses-local-http.test.ts](../tests/responses-local-http.test.ts)。终态策略归第 6 节。

## 4. Messages 预处理与协议保真

[执行层 Messages](../src/services/execution/messages.ts) 根据 compact/auto-continue 与 `compactUseSmallModel` 选择小模型；compact 请求来源为 agent，非 OpenCode OAuth 的 compact 同时保留 conversation-compaction/conversation-agent header。模型策略与配置分别位于 [model-policy.ts](../packages/runtime/src/config/model-policy.ts) 和 [config-store.ts](../packages/runtime/src/config/config-store.ts)。

[messages-preprocess.ts](../src/services/execution/messages-preprocess.ts) 通过 `normalizeSystemMessages` 归一化 Claude Code billing header 的 `cch=`。prompt-cache 设置跳过 thinking 与 redacted thinking；类型与缓存内容不因预处理丢失。

[Messages → Responses request](../src/protocols/messages-responses/responses-adapter/request.ts) 仅重放 signature 有效且 reasoning ID 不超过 64 字符的 thinking。显式 effort 优先，`max` 映射为 `xhigh`；Grok 保留 concise summary、内容与 phase。GPT-6 及更新模型将 system 提示置于对话输入开头，保留可缓存前缀；压缩摘要恢复为普通对话输入，工具返回图片也启用 vision 标记。

其他转换入口：[Messages → Chat](../src/protocols/messages-chat/translation.ts)、[Chat → Messages stream](../src/protocols/messages-chat/stream.ts)、[Responses → Messages request](../src/protocols/messages-responses/messages-adapter/to-messages.ts) 与 [Messages → Responses stream](../src/protocols/messages-responses/messages-stream-to-responses.ts)。修改时一起核对工具、图像、thinking、phase 和缓存内容，避免只验证文本回答。

**验收重点**：compact 路由、稳定化预处理与双向 replay；参考 [messages-handler.test.ts](../tests/messages-handler.test.ts)、[messages-preprocess.test.ts](../tests/messages-preprocess.test.ts)、[responses-translation.test.ts](../tests/responses-translation.test.ts) 与 [responses-messages-compaction-replay.test.ts](../tests/responses-messages-compaction-replay.test.ts)。

## 5. 用量与 AI Credits

Copilot AI Credits 按 token 计费，`X-Initiator: agent` 不代表免扣费；策略理由见 [ADR](adr/0001-retire-smart-agent-under-ai-credits.md)。`-F`/`--force-agent` 是退役兼容空操作，只在启用时输出一次弃用告警，不改变 initiator 或 compact 行为。当前 warmup/消息整理仍有 `tokenBasedBilling` 门控的兼容分支，不能将其理解为所有 premium 逻辑已移除。

Chat、Messages、Responses、web-search 转换传递 `copilot_usage`；费用使用上游 `total_nano_aiu` 与输入、输出、缓存读取、缓存写入分项，不按请求次数补算，不再次套 Fusion/Auto 折扣。流式累计最新有效用量，空 `copilot_usage` 不覆盖已有数据或污染终态。

[token-usage/index.ts](../src/lib/token-usage/index.ts) 创建记录器时捕获 API key、trace 与 session，迟到回调继续归属原请求；[store.ts](../src/lib/token-usage/store.ts) 通过后台 Worker 读写 SQLite。按上游请求 ID 去重，摘要、每日、模型、session 和事件查询均保留 AIU 成本。[db.ts](../src/lib/token-usage/db.ts) 的去重索引升级在事务内完成，保留历史行与费用；旧 SQLite 快照导入 PostgreSQL 时兼容旧摘要且重复导入幂等。

`/console/usage` 与 [Desktop UsageConsole](../desktop/src/pages/UsageConsole.tsx) 共用用量/AIU 面板，名称与费用提示按文本显示。关停先等待请求收尾，再清理存储。

**验收重点**：费用不重复计算、迟到数据归属正确、历史数据无损；参考 [token-usage.test.ts](../tests/token-usage.test.ts)、[token-usage-modules.test.ts](../tests/token-usage-modules.test.ts)、[start-shutdown.test.ts](../tests/start-shutdown.test.ts) 与 [Web Console UI](../desktop/tests/web-console-ui.test.ts)。共享结算见第 11 节。

## 6. 响应头、流式终态与日志

[response-headers.ts](../src/lib/response-headers.ts) 统一筛选可转发上游 headers，覆盖 JSON、SSE、错误、fallback、provider、web-search 与 [Codex Responses](../src/services/codex/create-responses-local.ts)。失败和兼容重试仍保留对应响应附加信息。

[api-flows.ts](../src/routes/messages/api-flows.ts) 的直接 `/v1/messages` Chat 流等待上游读取完毕再发送终态，保留 finish 后错误、中断与迟到用量。`renderStream` Responses bridge 可在普通 stop 时及时关闭客户端 SSE，同时继续读取并结算用量；tool_use 终态继续等待。失败先关闭已打开的内容块，再返回错误事件，不追加成功终态。Responses → Messages 的终态入口为 [terminal.ts](../src/protocols/messages-responses/responses-stream-to-messages/terminal.ts)。

Responses 的 Chat fallback 在上游流结束时生成 completed/incomplete；错误生成 failed，保留错误前输出与已收集用量，错误后内容不继续发送。取消仍执行用量与资源清理；成功日志只在上游成功且客户端仍有效时写 `✓`。[logger.ts](../src/lib/logger.ts) 的进度输出失败不影响响应，日志使用实际模型、effort 与附带配额，不用日志重新计算费用。

**验收重点**：直接 Messages 与 bridge 的终态时机分别验证，失败/取消不误报成功，空用量不改变终态；参考 [messages-api-flows.test.ts](../tests/messages-api-flows.test.ts)、[logger-local.test.ts](../tests/logger-local.test.ts)、[responses-local-http.test.ts](../tests/responses-local-http.test.ts) 与 [chat-completions-headers.test.ts](../tests/chat-completions-headers.test.ts)。

## 7. 请求 runtime 与凭据更新

[token.ts](../packages/runtime/src/auth/token.ts) 应用 token exchange，更新 endpoint、账号/组织元数据与 Auto-session，再初始化 Telemetry。token 请求入口为 [get-copilot-token.ts](../packages/runtime/src/auth/github/get-copilot-token.ts)，支持取消与有界超时；账号用量读取位于 [get-copilot-usage.ts](../packages/runtime/src/auth/github/get-copilot-usage.ts)。

发布请求 runtime 时同步 `vsCodeVersion` 等当前身份元数据，不能把另一账号的状态用于该请求。[state.ts](../packages/runtime/src/state.ts)、[api-config.ts](../packages/runtime/src/providers/api-config.ts) 与 [copilot-rate-limit.ts](../packages/runtime/src/providers/copilot-rate-limit.ts) 分别承载状态、header 与配额观测；缺失 headers 的 WebSocket 结果无需构造替代 headers。

**验收重点**：身份更新后折扣与请求元数据一致；参考 [token-lifecycle.test.ts](../tests/token-lifecycle.test.ts) 与 [token-copilot-url.test.ts](../packages/runtime/tests/token-copilot-url.test.ts)。

## 8. 请求 Telemetry

[services/telemetry](../src/services/telemetry/) 使用开关与 [types.ts](../src/services/telemetry/types.ts) 的 `TELEMETRY_SAMPLE_RATE` 常量进行 **5%** 采样；请求共享 context 与独立事件均使用此采样率。一次请求及其后续事件共用采样决定和关联 ID，上游有效 request ID 用于后续关联，缺失时沿用客户端 ID。模型统计优先实际响应模型。

事件只使用合成的语言、字符、token、编辑及采纳统计，不读取真实 prompt、回复、代码或原始客户端 session ID，也不发送 OS、内核、架构、CPU 与主机名。遥测失败不阻断生成。真实 GitHub 验收必须得到明确授权，使用指定实例账号；通过完整事件确认接收结果，报表在刷新后核对，不能以合成统计推断真实用户活动。

**验收重点**：采样关联、隐私与业务独立性；参考 [telemetry-integration.test.ts](../tests/telemetry-integration.test.ts) 与 [telemetry-post-response-events.test.ts](../tests/telemetry-post-response-events.test.ts)。

## 9. 模型目录与 Gemini 缓存

[model-discovery.ts](../src/routes/models/model-discovery.ts) 提供模型能力、限额、billing 与账号信息；[route.ts](../src/routes/models/route.ts) 按客户端生成模型展示，类型来自 [models.ts](../packages/core/src/types/models.ts)。普通客户端排序在 [default-models.ts](../src/routes/models/default-models.ts)，Claude Code、Codex 与 OpenCode 使用各自格式。

[context-cache.ts](../src/services/copilot/context-cache.ts) 根据最终模型的 `capabilities.family` 启用 Copilot Gemini 的 Chat 四标记策略，名称或别名包含 Gemini 不作为依据。已有标记占用预算且保留原值与引用，重复处理不继续增加标记，消息、工具和 reasoning 保持原样。直接 Chat、Messages → Chat、Responses → Chat 使用同一判定；非 Gemini 的 Messages 使用 legacy 策略，其他原生协议维持各自流程。缓存标记不保证命中率或费用节省。

**验收重点**：客户端目录及真实 family metadata 判定；参考 [models-route.test.ts](../tests/models-route.test.ts) 与 [copilot-context-cache-local-http.test.ts](../tests/copilot-context-cache-local-http.test.ts)。

## 10. router 与 Decisions/SystemOne

[router](../router/) 是独立多实例入口，负责 session 粘性、实例选择、启停、冷却与 dashboard；它与第 11 节共享集群是不同部署能力。

公开 `/decisions`、`/v1/decisions`、`/systemone`、`/v1/systemone` 保留各自协议。Decisions 按模型能力选择原生发送或 SystemOne 转换，不支持流式；[SystemOne 转换](../src/protocols/decisions/systemone.ts) 拒绝图像输入，保留答案、概率、用量与响应头。服务入口见 [create-decisions.ts](../src/services/copilot/create-decisions.ts)。router 对这类辅助请求仍选点与转发，但不计入普通历史和请求计数。

**验收重点**：多实例 session 绑定与辅助请求边界；参考 [router tests](../tests/router/) 与 [decisions.test.ts](../tests/decisions.test.ts)。

## 11. PostgreSQL/Redis 集群与限流

单机使用本地配置与 SQLite；集群将配置、密钥、用量、额度及相关状态共享到 PostgreSQL，Redis 承载限流、冷却、缓存与通知。共享 OAuth 需要显式启用，共享后端失败不能静默使用本地替代。部署及构建限制见 [集群指南](guides/zh-CN/cluster.md)。

PostgreSQL v4 去重索引升级保留历史行、兼容 NULL provider 并检查索引有效性；SQLite 导入与去重索引升级的数据保留规则见第 5 节。Redis settlement 重试幂等，使用原时间桶；待结算队列达到上限时 fail-closed，不能以放行请求消除错误。

图片流通过 `deferRateLimitRelease` 延迟释放 lease，直到 body 消费结束；跨 middleware 和延迟回调仍归属原请求。**验收重点**：存储升级和重复导入无损，共享结算不重复扣费，流结束前不释放限流占用，后端失败不伪装成功。

## 12. Responses zstd 解压

[zstd-request.ts](../src/lib/http/zstd-request.ts) 仅注册到 Responses 与 provider Responses 入口。解压受输出上限约束，损坏或超限输入返回 400；保留取消信号并清理压缩 headers。已经可用的解压 buffer 直接用于新请求，不额外复制。

**验收重点**：正常压缩请求可生成，损坏/超限请求被拒绝，取消语义保持，普通未压缩请求不受影响。
