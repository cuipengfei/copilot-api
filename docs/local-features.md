# 本地功能与上游接入

- 上游基准为 `czy-all` 的 `3b2147d`（`2.9.19`），本地功能基准为 `dev` 的 `8eba831`。
- 内部模块采用按职责分类的目录；功能行为与必要的上游接入分别列在各节。
- 本地策略由独立文件承载，共用入口保留上游的请求组织、JSON/SSE 结果处理和必要的策略调用。
- 同步上游时，按以下行为检查受影响的接入位置，并执行完整回归验证。
- 独有文档、图谱和测试文件通常没有同路径的上游修改；双方新增同名文件仍可能发生文本冲突，测试也需要跟随实际行为更新。

## 1. 共用请求发送与折扣会话

**使用场景**：三个 Copilot API 入口需要一致的 HTTP 生命周期、TLS 重试和 Fusion/Auto 折扣会话处理。

**必须保留的行为**：

- 继续使用上游的 `fetchUpstreamWithLifecycle` 管理取消、headers 超时、流读取超时和响应体清理。
- 发送前已经取消的请求不访问上游；请求发出后客户端取消会将原取消原因传递给当前 HTTP 上游，等待 headers 和读取响应体时均会终止。保留调用方 init.signal、headers 超时与流读取超时；正常结束或出错后释放取消监听器和计时器，各请求互不影响。用量记录使用取消前已收到的数据。
- 每次实际发送时序列化当前 payload，保留同一 headers 对象与调用方的 `AbortSignal`。
- TLS 重试继续由既有 `retryAfterTlsCertificateVerificationFailure` 判定，最多重试一次。
- [auto-session-retry.test.ts](../tests/auto-session-retry.test.ts) 验证共享折扣降级链每次最多三次业务发送，依次为 Fusion、Auto、无 token。携带 token 的明确 session 拒绝 `400` 或 `401` 会定向失效并进入下一来源，普通参数错误 `400` 保留原响应与配对，`belong` 拒绝沿用既有处理。配对刷新失败不阻止使用另一来源或原价发送。原价生成失败、`429`、`5xx`、取消及流开始后的错误沿用原路径。`413` 图片处理可能重新进入生成链，signature、effort 与 `belong` 修正各有既有兼容发送，TLS 重试独立计数，各类发送分别记录。
- 仅当最终上游模型在所选来源（有效 Fusion 优先，其次 Auto）有有效配对、凭据身份一致且该配对支持请求端点时，在真实 HTTP 生成分支附加 `Copilot-Session-Token`。Fusion 候选只适用于已验证的 `/responses` 端点，模型目录不能扩大该端点集合。Responses WebSocket 分支不附会话 token，也不因存在配对而切换传输。
- 带 token 请求被拒绝时只失效实际发送的 token 对应来源候选，并在后台按同一来源重获，不阻塞当前请求链，也不重放已经成功的生成。Responses 的 reasoning 重放，以及 Messages 的 effort 调整和 thinking 剥离重试，也通过同一折扣降级入口发送。每次兼容重试保留当前 headers，并在 session token 被拒时继续尝试另一折扣来源或原价。
- Auto 与 Fusion 共用完整 `ProbeCondition` 记录，条件保留实际选择路由、请求参数和已验证的预期折扣，完整题面 SHA-256 参与身份确定。已有历史条件保留原 ID 和重放语义。启动选择互不阻断，共享既有 30 秒等待上限；同一凭据身份下相同的完整种子条件最多执行一次。
- 两个折扣来源分别覆盖 `autoDiscovery.models`。普通 Auto 每档每轮最多十次；Fusion 每轮按当前去重、筛除已执行条件后的候选集合数量决定补采上限。轮内不重复条件，冷却后的下一轮从后续条件开始，取得全部缺失目标模型后立即结束，整轮候选结束后仍有缺失才进入 90 秒冷却并自动继续。续期请求计入所属轮次预算。Fusion 保留完整有序 steps 和 role，按实际模型分别登记配对。额外有效模型可以被请求使用并保存至历史，主动目标仅包含配置目标与明确请求续期的模型。相邻探测继续保持至少 3 秒间隔。
- runtime 与 tester 共用四个基于当前完整源码的任务题面；启动及每轮补采时，Auto 和 Fusion 均重新采样连续 100 行 TypeScript 片段并配合 `HARD_QUESTION`。打包部署中缺失的源码文件记录日志并跳过，其他读取失败仍须可见；日志不输出源码或题面正文。
- Fusion Standard 通过 `/auto` 携带 `fusion: true` 选择 balance、intelligence、fast；普通 Auto 保留包含 efficiency 在内的全部四档。High（`hydrafusion` v1/v2）候选通过 `/model/fusion` 选择；运行时不再生成、补采或重放 `hydrafusion-max`，历史读取保持对已有 `hydrafusion-max` 条件向后兼容。每个条件保存的已验证预期折扣决定配对归入 fusion（30%）还是 auto（10%）；实际费用仍使用上游 `copilot_usage`。
- 每个监听端口拥有独立历史目录，每个 runtime 或 tester writer 拥有各自的 `conditions.json` 与按 UTC 日期记录的 JSONL。条件保存完整题面，观察记录只保存条件 ID、实际模型、评分和授权生成结果。历史不保存凭据与 session token。拥有者 writer 默认保留最近 14 个 UTC 日历日（通过 `openProbeHistory({ retentionDays })` 参数调整，传 `null` 关闭），在启动加载及跨 UTC 零点后的首次写入时先删除过期运行日志，再原子裁剪 `conditions.json` 中不再被引用的旧条件，非 Windows 平台在裁剪前同步日志目录的删除操作，绝不改动其他 writer 的文件。读取运行日志时容忍末尾未写完的截断半行或 NUL 尾块，拥有者 writer 自动原子截断修复，非拥有者只读跳过；文件中间损坏或业务非法记录仍直接报错。重启后重新发送保存的条件取得当前 token，历史命中不计为当前有效覆盖。
- 各来源独立判定探测失败：429 与 Fusion 5xx 的有效 `Retry-After` 优先于退避，网络失败与其余 5xx 按 1 秒起步 30 秒封顶随机退避，持续请求格式类 400 记为待处理。Fusion 的退避截止在有界轮次结束后仍保留，后续请求不得早于该时间发送。401 视为身份异常并暂停两个来源的探测，待凭据变化恢复。403、`model_pool_not_eligible` 或端点不支持等权限拒绝只暂停当前凭据下被拒绝的选择路由；High 某个版本被拒绝不阻止其他版本、Standard 或普通 Auto。
- 每个模型分别缓存 Fusion 与 Auto 候选；有效 Fusion 始终优先。已有有效 Auto 而 Fusion 正在取得或续期时，前台立即使用 10%，不等待 30%；新的有效 Fusion 登记后下一请求立即优先，无需重启。无任何配对时，配置目标共享补采最多等待 2 秒，之后按原价发送。
- 每条候选按各自上游 `expires_at` 在到期前 5 分钟刷新（同来源同点共享在途）。Fusion 到期时删除过期候选并按保存的成功题面重新取得，即使 Auto 仍有效也不跳过；Auto 到期后按来源补采。Copilot 凭据变化立即使旧配对失效，并在 token 与账号元数据全部落位后按来源重新补采；种子、在途探测、共享轮次及轮次结束后的重启都等待该就绪条件，旧身份下启动的结果和迟到响应不能登记到新身份或覆盖较新候选。折扣查表直接依据当前身份的有效配对。
- 持续取得、刷新与补采 Fusion 配对，不使用促销日期常量、日期开关或按日期失效缓存；官方公布的优惠日期仅作参考，不参与运行时启停，缓存有效期只取服务端 token expiry。
- 启动汇总输出一次 `wanted`，`obtained` 是当前身份下至少有一个有效候选的模型并集，`missing` 是 `wanted` 中没有有效候选的模型；另输出 `fusion_obtained`、`auto_obtained`、`fusion_missing`、`auto_missing` 展示各来源覆盖。等待预算到期输出快照，最终列表未变化时不重复输出；启动结果与快照保留完整双来源列表。单来源轮次开始时只输出 source、reason 与该来源 missing，结束时只输出 source、该来源本轮新增的 added 与 missing，added 不包含另一来源。两个来源分别判断目标是否完成。
- 首次取得某模型与来源的有效候选、10% 升至 30%、失效、过期或拒绝后的重新取得、定时器或显式刷新成功使用 `consola.info`；后台补采重复覆盖尚有效的同来源候选只记 `consola.debug`，仍更新 token、到期时间与刷新定时器，有效候选登记成功后才输出续期 INFO。逐请求日志由 HTTP 与 WebSocket 共用的 `logAutoSessionSelection` 输出，字段限于模型 ID、source（`fusion`/`auto`/`none`）、expected_discount、升级时的 previous_discount、endpoint、transport 与固定 reason；WebSocket 不传 selection，记录 `transport=websocket`。常规模型 ID 去除外围双引号，异常模型 ID 保留 JSON 引号与安全转义，控制字符按 JSON 转义保持单行；仅在 TTY 且启用颜色时正常模型 ID 与 IN 同色、命中绿色、未命中黄色，`NO_COLOR` 或非 TTY 为纯文本。取得日志表示候选已登记，逐请求日志表示本次携带 token 的预期折扣，不宣称账单已确认。真实费用直接使用上游 `copilot_usage`，不按 30%/10% 二次计算。日志不输出 token、header 对象、题面、源码、原始响应或原始错误消息。

**本地实现**：

- [request.ts](../src/services/copilot/request.ts)：HTTP/TLS 发送与折扣降级链首次请求的公共入口。
- [auto-session-retry.ts](../src/services/copilot/auto-session-retry.ts)：按选中候选附加会话 header、拒绝后的来源定向失效与有限降级。
- [auto-session.ts](../src/lib/auto-session.ts) 管理双来源候选、条件轮换、冷却恢复、到期刷新与身份轮换。[get-auto-selection.ts](../src/services/copilot/get-auto-selection.ts) 调用 `/auto` 选择普通 Auto 与 Fusion Standard。[get-fusion-selection.ts](../src/services/copilot/get-fusion-selection.ts) 调用 `/model/fusion` 选择 High（底层类型保留历史兼容），并验证有序 steps、role 与评分。
- [auto-probe-prompts.ts](../src/lib/auto-probe-prompts.ts) 提供共享条件、完整题面身份与唯一 wanted 读取。[auto-probe-history.ts](../src/lib/auto-probe-history.ts) 保存每实例与 writer 的条件和观察记录。[auto-probe-sample.json](../src/lib/auto-probe-sample.json) 保存冻结源码样本及原始文件、零起点行号和行数。
- [tls-retry.ts](../src/services/tls-retry.ts)：既有 TLS 错误判定、等待与单次重试。

**必要的上游接入**：三个 `create-*` service 的发送位置；启动和 token 更新位置保留会话预热、失效处理。[upstream-http.ts](../src/services/upstream-http.ts) 在原 RequestLifecycle 中转发客户端取消，保留公开签名、调用方 init.signal 和既有超时及清理路径；同步上游时保留该传播行为。

**验证入口**：

- [copilot-request.test.ts](../tests/copilot-request.test.ts)：本地真实 HTTP 请求、headers、原始错误和预取消行为。
- [responses-local-http.test.ts](../tests/responses-local-http.test.ts)：默认 handler 与 service 使用本地真实 HTTP 验证 JSON/SSE、413、发送前取消，以及发送后取消的上游终止、失败终态与用量处理。
- [upstream-http-lifecycle.test.ts](../tests/upstream-http-lifecycle.test.ts)：覆盖等待 headers 和读取响应体时的客户端与 init 取消、原取消原因传播、监听器与计时器清理、独立生命周期，以及既有超时和周期输出；通过真实本地 Bun.serve 上游观察取消。
- Responses 本地 HTTP 验证通过 `traceIdMiddleware` 建立请求上下文，检查根 Session 在上游请求头、413 重试和用量记录中的一致性；会话优先级测试使用具备 Responses 能力的模型。
- 共享 Web Console 入口为 `/console/usage`，复用桌面端的用量与 Copilot AIU 面板；模型与 Session 明细以及历史记录的 AIU 费用继续与通用费用一起显示，名称与费用提示以文本渲染，不作为 HTML 解析。
- [auto-session-chains.test.ts](../tests/auto-session-chains.test.ts)：三个公开 service 的折扣会话注入链路。
- [auto-session-retry.test.ts](../tests/auto-session-retry.test.ts)：Fusion→Auto→原价每链最多三次业务发送、刷新失败不阻断原价、`belong` 交回兼容路径，以及 413 重新进入的独立计数。
- [auto-session-discovery.test.ts](../tests/auto-session-discovery.test.ts)、[auto-session.test.ts](../tests/auto-session.test.ts)：双来源启动探测、升级、退避分类、逐候选到期刷新、凭据轮换、预算与冷却。
- [auto-session-logs.test.ts](../tests/auto-session-logs.test.ts)：info 安全字段与日志隐私。
- [get-fusion-selection.test.ts](../tests/get-fusion-selection.test.ts)：Fusion 网络边界的 v1/v2 计划、步骤、token、expiry 与端点校验。
- [fusion-discount-local-http.test.ts](../tests/fusion-discount-local-http.test.ts)：Standard 30% 与保存为 10% 的条件都能经真实本机 HTTP 取得配对并成功生成；High 权限拒绝处理。
- [compat-discount-recovery.test.ts](../tests/compat-discount-recovery.test.ts)：Responses reasoning 重发、Messages effort 调整与 thinking 剥离后遇到 session 拒绝时，保留修正后的请求体并按可用配对恢复。
- [auto-session-websocket-local.test.ts](../tests/auto-session-websocket-local.test.ts)：本机真实 WebSocket 握手头验证不附会话 token；[create-responses-websocket-pool.test.ts](../tests/create-responses-websocket-pool.test.ts)：Responses WebSocket 池化行为。
- [tls-retry.test.ts](../tests/tls-retry.test.ts)。
- [start-auto-session-prewarm.test.ts](../tests/start-auto-session-prewarm.test.ts)、[token-metadata.test.ts](../tests/token-metadata.test.ts)、[token-metadata-apply.test.ts](../tests/token-metadata-apply.test.ts)。
- [start-mode.test.ts](../tests/start-mode.test.ts)：GitHub 凭据来源优先级、provider-only 启动、交互配置完成后的启动与无可用 provider 时拒绝开放服务。

## 2. Native Messages 兼容

**使用场景**：通过 Copilot 原生 Messages API 发送 thinking、工具调用、图像及 adaptive thinking 请求。

**必须保留的行为**：

- 识别直接图像和 `tool_result` 中的图像，保留 vision header。
- 根据模型 capability 启用 adaptive thinking；强制工具选择时保持既有禁用条件。
- 仅模型 capability 支持 `adaptive_thinking` 且 `tool_choice` 不是 `any`/`tool` 时写入 effort：请求显式 `output_config.effort` 优先，缺省用 `getReasoningEffortForModel` 的配置默认值，再按模型 `reasoning_effort` 能力收敛。
- 保留 beta 过滤、`top_p` 移除和 `temperature=1`。
- 调整 assistant 的 text/tool_use 顺序时，保持 thinking 与 redacted_thinking 的原位置。
- 仅匹配已有 `400` effort 或 thinking 错误时执行对应的单次兼容重试；首次请求保留完整 thinking 内容。
- 保留模型专属 header 条件、请求标识、错误响应以及 Telemetry 的调用顺序。
- 完整 Claude metadata 的 Messages proxy 使用 GitHub token、客户端 API version 和每次请求的新 request ID；该 ID 同时用于 Telemetry。图像标记、请求来源、interaction/compact 信息与匹配的 Auto session token 在身份准备后保留。
- 最后一条 user 消息包含非 `tool_result` 内容时，默认请求来源为 `user`；仅含工具结果的 user 消息与 assistant 续写默认为 `agent`，显式 initiator 选项优先。随后按既有规则处理 compact 与子 agent 请求头，不根据账号配额覆盖 initiator。

**本地实现**：[messages-compat.ts](../src/services/copilot/messages-compat.ts) 承载 headers、payload 准备与协议错误重试。

**必要的上游接入**：[create-messages.ts](../src/services/copilot/create-messages.ts) 调用本地准备与发送函数，保留公开 API、请求组织和结果处理。

**验证入口**：

- [create-messages.test.ts](../tests/create-messages.test.ts)：公开 service 行为。
- [messages-compat.test.ts](../tests/messages-compat.test.ts)：纯数据变换与本地真实 HTTP 重试。
- [create-messages-headers.test.ts](../tests/create-messages-headers.test.ts)：本机真实 HTTP header casing、proxy 认证、API version、图像工具结果及 compact 信息。
- [auto-session-chains.test.ts](../tests/auto-session-chains.test.ts)。

## 3. Chat Completions 兼容

**使用场景**：通过 Copilot Chat Completions API 保留工具、reasoning、流式结果与响应附加信息。

**必须保留的行为**：

- 最后一条消息为 assistant 或 tool 时，默认 initiator 为 `agent`，其他情况为 `user`；compact 与子 agent 请求头按既有规则处理，不根据账号配额覆盖 initiator。
- 首次发送保持请求内容；仅 `400` 且错误内容包含 `signature` 或 `cannot be modified` 时触发兼容重试，匹配不区分大小写。
- 重试只移除 assistant 的 `reasoning_opaque`、`reasoning_text`，保留工具调用与其他消息；不修改原始 payload 对象。
- 成功、失败及重试后的 Telemetry、premium 信息、原始响应 headers、HTTPError 和 JSON/SSE 返回形式保持一致。
- 请求携带 `reasoning_effort` 时原样保留；缺省时共享 Chat service 按 `getReasoningEffortForModel` 的配置默认值补齐并收敛到模型声明的能力，模型显式声明为空的能力列表时不注入。Chat 路由与 Responses→Chat fallback 共用该行为。

**本地实现**：[chat-completions-compat.ts](../src/services/copilot/chat-completions-compat.ts) 承载 reasoning 错误判定、字段移除与单次兼容重试。

**必要的上游接入**：[create-chat-completions.ts](../src/services/copilot/create-chat-completions.ts) 保留请求组织、缺省 `reasoning_effort` 补齐、JSON/SSE 结果解析、Telemetry 和响应附加信息，调用共享发送入口与本地错误处理函数。

**验证入口**：

- [create-chat-completions.test.ts](../tests/create-chat-completions.test.ts)：公开 service 行为与 Telemetry。
- [chat-completions-compat.test.ts](../tests/chat-completions-compat.test.ts)：字段移除范围、工具调用保留和原始请求不变。
- [auto-session-chains.test.ts](../tests/auto-session-chains.test.ts)、[chat-completions-headers.test.ts](../tests/chat-completions-headers.test.ts)。

## 4. Responses HTTP replay 兼容

**使用场景**：历史 Responses reasoning item 绑定其他连接，Copilot 拒绝当前请求。

**必须保留的行为**：

- 身份与模型尚未学习到对应失败时，首次发送保留 `reasoning.encrypted_content`。
- 同时满足 `4xx`、`error.message` 为字符串且不区分大小写包含 `belong`、请求存在 `reasoning.encrypted_content` 时，才按既有逻辑处理输入并重试一次；大小写处理与 `responses-compat.ts` 现有实现一致。
- 仅按 `error.message` 判断；其他错误字段、服务端错误和没有可处理 reasoning 的输入保持原错误路径。
- 同一身份与模型已学习到 `belong` 失败时，后续首发前先按既有输入规范化移除 `reasoning.encrypted_content`，保留 reasoning 的 `id`、`type` 与 `summary`。
- 学习只发生在实际返回含 `belong` 的 `4xx` 且请求存在 `encrypted_content` 的 HTTP 请求；进程内最多保存 1024 条记录，按明确身份、模型、上游 URL、`Authorization` 的 SHA-256 摘要及 `Copilot-Session-Token` 的 SHA-256 摘要隔离。令牌在 HTTP 重试中更新时，学习记录归属返回该错误的最终请求凭据。超出时按首次插入顺序淘汰最早条目，并发重复学习保持原顺序；没有明确 session 身份不学习。
- 身份按 `x-session-id`、`x-claude-code-session-id`、`session-id`、`session_id`，再显式 `prompt_cache_key`，再 `x-root-session-id`、`x-opencode-session-id`、`x-session-affinity`、`x-client-request-id`、`thread-id` 取首个 trim 后非空值；agent 取 `x-oc-agent`，缺省记为 `_`。不使用 fallback session ID、机器 ID 或请求文本哈希。
- WebSocket 分支不应用学习缓存。
- 保留 payload 原地更新、两次请求各自的 rate-limit 记录、响应 headers 和用量处理。
- WebSocket 分支、连接池、取消与终态处理继续使用上游实现。

**本地实现**：[responses-compat.ts](../src/services/copilot/responses-compat.ts) 的 `sendResponsesRequestWithReasoningReplay` 承载学习缓存与重试；[reasoning-replay.ts](../src/lib/reasoning-replay.ts) 的 `getReasoningReplayIdentity` 提供身份。

**必要的上游接入**：[create-responses.ts](../src/services/copilot/create-responses.ts) 的 HTTP 发送位置调用兼容函数；JSON/SSE 结果处理保留在原入口。

**验证入口**：

- [create-responses.test.ts](../tests/create-responses.test.ts)：公开 service 的 replay、headers 和用量行为。
- [responses-compat.test.ts](../tests/responses-compat.test.ts)：错误字段与状态边界、本地真实 HTTP 重试。
- [create-responses-websocket-pool.test.ts](../tests/create-responses-websocket-pool.test.ts)。
- [reasoning-replay.test.ts](../tests/reasoning-replay.test.ts)：身份优先级、空白值跳过、agent 分组与无身份返回。

## 5. Responses → Chat fallback

**使用场景**：Responses 路由按现有 endpoint 判定，选择 Chat Completions 处理请求。

**必须保留的行为**：请求、工具调用、响应事件和流式结果按既有规则转换；保持 output item 生命周期与递增的 `sequence_number`。Native Responses 请求在 `prepareNativeResponsesRequest` 中按请求显式 `reasoning.effort` 优先、缺省用 `getReasoningEffortForModel` 的配置默认值补齐 effort。

**本地实现**：[chat-handler.ts](../src/routes/responses/chat-handler.ts)、[responses-from-chat.ts](../src/routes/responses/responses-from-chat.ts)。

**必要的上游接入**：[Responses execute](../src/services/execution/responses/execute.ts) 与 [HTTP binding](../src/routes/responses/http-execution.ts) 调用 [local-behavior.ts](../src/services/execution/responses/local-behavior.ts) 判定 Chat fallback。原有 Messages fallback、参数预处理、stream ID、终态处理和取消清理继续保留在执行链路中。

**验证入口**：

- [responses-handler.test.ts](../tests/responses-handler.test.ts)。
- [responses-from-chat.test.ts](../tests/responses/responses-from-chat.test.ts)。
- [chat-to-responses.test.ts](../tests/responses/chat-to-responses.test.ts)、[chat-to-responses-stream.test.ts](../tests/responses/chat-to-responses-stream.test.ts)。
- [responses-local-behavior.test.ts](../tests/responses-local-behavior.test.ts)：endpoint 判定、effort 保留、413 图片处理和原始错误传播。

## 6. 请求来源、用量与成本展示

**使用场景**：按请求内容与显式选项确定 initiator，并在请求日志和用量展示中保留实际 token、缓存及成本信息。

**必须保留的行为**：

- 三个 Copilot service 保留各自的 initiator 判定、compact 和子 agent 请求头规则；不再为请求来源判断同步查询 `/copilot_internal/user`。
- upstream headers 与 premium 信息分别通过现有 metadata 机制传递。
- route 层保留实际响应头转发；用量统计和成本展示沿用实际返回字段。
- token 响应由 [token-metadata.ts](../src/lib/token-metadata.ts) 的 `applyCopilotTokenExchange` 设置 token 与 endpoint，更新 Auto-session、账号与组织元数据，随后初始化 Telemetry；[token.ts](../src/lib/auth/token.ts) 保留调用入口和导出。

**本地实现**：[response-headers.ts](../src/lib/response-headers.ts)。

**必要的上游接入**：

- 三个 Copilot service 的 initiator、响应附加信息与 route 回包位置。
- [get-copilot-usage.ts](../src/services/github/get-copilot-usage.ts)、[token.ts](../src/lib/auth/token.ts)、[state.ts](../src/lib/state.ts)、[api-config.ts](../src/lib/providers/api-config.ts)。
- [token-usage/index.ts](../src/lib/token-usage/index.ts)、[token-usage/store.ts](../src/lib/token-usage/store.ts)、[logger.ts](../src/lib/logger.ts)。

**验证入口**：

- [create-chat-completions.test.ts](../tests/create-chat-completions.test.ts)、[create-messages.test.ts](../tests/create-messages.test.ts) 与 [create-responses.test.ts](../tests/create-responses.test.ts)：各入口的上游 initiator headers 与请求行为。
- [token-usage.test.ts](../tests/token-usage.test.ts)、[logger.test.ts](../tests/logger.test.ts) 与 [logger-local.test.ts](../tests/logger-local.test.ts)。
- [api-config.test.ts](../tests/api-config.test.ts)、[api-config-local.test.ts](../tests/api-config-local.test.ts)、[token-copilot-url.test.ts](../tests/token-copilot-url.test.ts) 与 [token-metadata-apply.test.ts](../tests/token-metadata-apply.test.ts)。
- [token-lifecycle.test.ts](../tests/token-lifecycle.test.ts)：直接验证凭据装载、账户选择、后台刷新成功与失败、禁用状态、登录错误及凭据持久化，使用临时目录隔离用户数据。

## 7. 多实例 router 与 dashboard

**使用场景**：多个本地后端之间保持 session 粘性、调度请求，并显示实例和会话状态。

**必须保留的行为**：既有实例选择、session 绑定、实例启停、配额信息和 dashboard 展示。

**本地实现**：[router/](../router/) 的独立入口、调度代码、脚本与页面资源。

**必要的上游接入**：没有需要为该独立入口新增的 Copilot service 接入。

**验证入口**：[tests/router/](../tests/router/) 中的 integration、proxy、state、实例切换和 dashboard 测试。

## 8. 请求 Telemetry

**使用场景**：通过 GitHub /telemetry 记录请求、响应、认证与合成交互事件，使用现有 telemetry 开关与 10% 采样。语言、模式、字符、token、代码块与建议及采纳行数只使用合成统计，不读取真实提示或回复；对应账户统计按合成数据理解。

**必须保留的行为**：请求 ID 确定后创建一次含 `sampled`、`conversationId`、`issuedAt` 的共享 context；请求、响应、panel、user/model 消息、ghost、feedback 和采纳事件共用采样决定与关联 ID，独立 auth 事件保持 10% 采样。传入 `sessionId` 时保持同一 `conversationId` 并递增 user/model 的 `turnIndex`，不携带原始 `sessionId`。请求开始事件使用 `request.option.model`，对话模式包含 `plan`；补全事件的 `modelInvoked` 优先使用上游响应的实际模型，缺失时回退请求模型。Auto 请求的复制、插入、应用代码块、编辑 feedback/hunk 和 editTelemetry pair 事件优先使用同一 context 中的响应模型；响应模型缺失或为空时使用 copilot/auto，普通指定模型保持请求模型。editTelemetry pair 的模型 ID 将斜杠转换为竖线。`modelCallId` 在单次调用中保持一致，`requestId` 使用已构造的 headers，inlineConversation.accept 使用 headerRequestId 关联请求。三个 Copilot service 在上游返回后将三个真实上游响应头合入 context；缺失的头及空的 `Te` 省略。三个服务读取返回的 `x-request-id`，非空时用作后续关联，缺失或为空时沿用客户端 ID；`request.sent` 保留最初 ID，成功、错误及兼容重试结果均使用最终响应 ID。后置 `inline.done` 在 `inlineConversation.accept` 前发送，复用同一会话、最终请求 ID 与合成编辑数量和行数；`inlineConversation.message` 携带 `replyType: "inlineEdit"`，`editLineCount` 生成 1–3 行，并与 `inline.done`、`inlineConversation.accept` 一致。context 事件按 `issuedAt` 实际计算经过时间，响应使用 `durationMs`，envelope 缺省为 0；`sampled=false` 不安排 feedback 或后置 timer。自动反馈为 accepted，显式拒绝仍可发送。feedback timer 还发送 `vscode.editTelemetry.codeSuggested` 和 `vscode.editTelemetry.codeAccepted`，二者共享 `sgt` suggestionId、合成的增删行数和字符数以及源 requestId；accepted 携带生成的 chatSessionId 和 `acceptanceMethod: accept`。不读取真实代码或原始客户端 sessionId。共享合成上下文使面板、消息、补全与后续采纳事件使用相同的语言、模型和代码块统计。所有事件发送到 GitHub 通道，envelope 含 4 个 tags 和 15 个 common properties（含 `ai.user.id`、`ai.session.id`、`ai.internal.sdkVersion`、`copilot_trackingId` 和来自进程内 `vsCodeSessionId` 的 `common_vscodesessionid`）；机器、设备和 session 标识与现有 state 值同源，roleInstance 固定为 `REDACTED`，相关字段使用 `desktop`、`none` 和空 installation 值，`unique_id` 每事件随机生成。禁止包含 OS、内核、架构、CPU 和主机名信息。`tid`、`conversationId` 与上游关联头用于同请求、账户及服务端关联。

**本地实现**：[services/telemetry/](../src/services/telemetry/) 的事件、identity 与发送模块。

**必要的上游接入**：三个 Copilot service 的请求和响应位置，以及 token 更新位置。发送结果解析和成功事件保留在各 service；本地协议重试保留对应的错误事件。

**验证入口**：

- [telemetry.test.ts](../tests/telemetry.test.ts)、[telemetry-events.test.ts](../tests/telemetry-events.test.ts)。
- [telemetry-identity.test.ts](../tests/telemetry-identity.test.ts)、[telemetry-integration.test.ts](../tests/telemetry-integration.test.ts)、[telemetry-post-response-events.test.ts](../tests/telemetry-post-response-events.test.ts)。
真实 HTTP 验收由人工明确执行，使用选定实例的账户，逐项发送事件包装函数产生的完整载荷，核对 HTTP 200、itemsReceived: 1、itemsAccepted: 1、errors: []。日报中的指标在报表刷新后核对。

## 9. compact 请求的小模型选择

**行为**：Messages handler 识别 compact 与 auto-continue 请求后，按 `compactUseSmallModel` 配置选择 `getSmallModel()`。该配置默认开启。compact 与 auto-continue 请求将 initiator 设为 `agent`；非 OpenCode OAuth 的 compact 请求同时设置 `X-Interaction-Type: conversation-compaction` 与 `OpenAI-Intent: conversation-agent`，不受 CLI `-F` 影响。

**源码与接入**：[Messages handler](../src/routes/messages/handler.ts)、[model-policy.ts](../src/lib/config/model-policy.ts)、[config-store.ts](../src/lib/config/config-store.ts)、[api-config.ts](../src/lib/providers/api-config.ts) 与 [start.ts](../src/start.ts)。

**验证范围**：现有配置样本使用 `compactUseSmallModel`；功能清单调查未找到独立覆盖模型替换条件的测试。compact 请求头规则见 [api-config.test.ts](../tests/api-config.test.ts) 与 [api-config-local.test.ts](../tests/api-config-local.test.ts)。

## 10. Claude Code billing header 归一化

**行为**：Messages 预处理识别 system 内容中的 Claude Code billing header，按现有规则归一化其中的 `cch=` 部分。

**源码与接入**：[preprocess.ts](../src/routes/messages/preprocess.ts) 的 `normalizeClaudeCodeBillingHeaderInSystem`，由 [Messages handler](../src/routes/messages/handler.ts) 调用。

**验证范围**：功能清单调查未找到独立测试；本次保留已有处理规则。

## 11. 请求与翻译日志

**行为**：请求入口记录原始模型、目标模型、实际发送的 effort 与来源；模型明确不支持配置 effort 时记录 `unsupported (config)`。Messages 路由使用自己的 IN/OUT 日志。流式响应收到首个 chunk 时在同一行覆盖输出 `\x1b[2K\r↪ <model> <N>` 进度；后续进度输出按 150ms 节流，终态与换行输出不受节流限制；上游正常完成且客户端连接有效时追加 `✓` 并换行，`failed`/`incomplete` 终态、抛错或提前取消只结束进度行。Chat 非流式响应记录 `0 ✓`。Chat、Messages 与 Responses 路由共用该格式，premium 配额标记 `[xxx left]` 只读取当前响应附带的数据，缺少数据时省略该标记。JSON/SSE 内容、`[DONE]`、响应 headers、用量记录和清理路径保持原有行为。协议转换和 provider 转发保留 thinking block、thinking config 的移除数量与原因记录。

stdout 同步写入失败时省略该条进度日志，继续原有响应与流关闭流程。

Responses 的 Chat fallback 持续发送内容与工具调用事件，整体 `response.completed` 或 `response.incomplete` 在上游流结束时发送。上游流内错误及传输异常生成 `response.failed`，保留错误前输出和已收集用量；错误后的上游内容不继续发送。Chat 与 Messages 的成功日志同时检查请求取消信号，取消后仍执行原有用量记录与流关闭流程。

**源码与接入**：[logger.ts](../src/lib/logger.ts)、[server.ts](../src/server.ts)、[Messages handler](../src/routes/messages/handler.ts)、[preprocess.ts](../src/routes/messages/preprocess.ts)、[Chat Completions 翻译](../src/routes/messages/completions-translation.ts)、[Responses request translation](../src/routes/messages/responses-translation/request.ts)、[provider Messages handler](../src/routes/provider/messages/handler.ts) 与 [provider Messages local-behavior.ts](../src/routes/provider/messages/local-behavior.ts)。

**验证入口**：[logger.test.ts](../tests/logger.test.ts)、[logger-local.test.ts](../tests/logger-local.test.ts)、[models-log.test.ts](../tests/models-log.test.ts) 与 [translation-drop-observation.test.ts](../tests/translation-drop-observation.test.ts)。测试调用实际 handler/service，仅隔离上游；日志断言同时覆盖 chunk 进度行、正常完成行与失败/取消不写 `✓`，不能只断言最终日志。本地日志观察使用实际转换结果，转换算法继续由原模块负责。

## 12. Responses reasoning replay 防护与 effort 映射

**行为**：Messages 转 Responses 时，只重放具有有效 signature 且 reasoning ID 长度不超过 64 的 thinking 内容；缺失 signature 或超过长度限制的内容按原规则处理并保留诊断。assistant phase 在模型配置含 `## Intermediary updates` extra prompt 或为 Grok 模型时设置；请求显式指定的 effort 优先，缺省用 `getReasoningEffortForModel` 的配置默认值，`max` 映射为 `xhigh`。Grok 使用 `concise` reasoning summary，并保留文本、图像、工具调用与 phase（commentary/final_answer）。

**源码与接入**：[Responses request translation](../src/routes/messages/responses-translation/request.ts) 的 `createReasoningContent`、`shouldApplyPhase` 与 effort 映射。

**验证入口**：[responses-translation.test.ts](../tests/responses-translation.test.ts) 覆盖 reasoning ID 的 64/65 字符边界、phase 配置条件、显式 effort、Grok 内容保留、compaction 的双向回放与工具参数边界；[reasoning-effort-local.test.ts](../tests/reasoning-effort-local.test.ts) 覆盖本地 effort 映射与日志值解析；[reasoning-effort.test.ts](../tests/reasoning-effort.test.ts) 保留上游 effort 归一化用例。

## 13. prompt-cache 的 thinking 保护

**行为**：Responses 转 Messages 写入 ephemeral cache breakpoint 时，跳过 thinking 与 redacted thinking 尾部内容；Messages 预处理读取和写入 cache control 时继续跳过 redacted thinking。已有类型定义保留 `redacted_thinking`。

**源码与接入**：[Messages request translation](../src/routes/responses/messages-translation/to-messages.ts)、[preprocess.ts](../src/routes/messages/preprocess.ts) 与 [anthropic.ts](../src/lib/types/anthropic.ts)。

**验证范围**：功能清单调查未找到独立覆盖所有缓存保护条件的测试；保留现有请求翻译和缓存测试。

## 14. `copilot_usage` 贯穿请求与响应转换

**行为**：Chat、Responses 与 Messages 转换保留 `copilot_usage`。流式转换累计最新用量，在对应的完成事件或 `message_delta` 中传递；Messages 流开始事件通过 `mergeUsage` 合并已有用量。web-search 合成事件和用量记录器继续携带 Copilot 用量。

**源码与接入**：[Messages 转换目录](../src/routes/messages/)、[messages-stream-translation.ts](../src/routes/responses/messages-stream-translation.ts)、[web-search fulfill](../src/routes/messages/web-search/fulfill.ts)、[api-flows.ts](../src/routes/messages/api-flows.ts) 与 [Messages local-behavior.ts](../src/routes/messages/local-behavior.ts)。

**验证入口**：[web-search-fulfill.test.ts](../tests/web-search-fulfill.test.ts)、[responses-stream-collection.test.ts](../tests/responses-stream-collection.test.ts) 与 [anthropic-response.test.ts](../tests/anthropic-response.test.ts)。

## 15. 模型目录信息与排序

**行为**：`GET /v1/models` 提供 premium、倍率、可用账号、模型限制、family、endpoints、工具调用、并行工具调用、流式与结构化输出能力等字段。排序依次考虑模型种类、premium、最大 prompt 和 context window；必要时使用已有的模型缓存加载路径。

**源码与接入**：[models route](../src/routes/models/route.ts) 按客户端调用共享发现模块；[model-discovery.ts](../src/routes/models/model-discovery.ts) 负责 `buildLimits`、`sortModels` 与模型缓存调用，[default-models.ts](../src/routes/models/default-models.ts) 保留普通客户端排序；Claude Code、Codex 与 OpenCode 使用各自的模型展示格式。[models.ts](../src/lib/types/models.ts) 保留 billing 类型。

**验证入口**：[models-route.test.ts](../tests/models-route.test.ts) 与 [models-log.test.ts](../tests/models-log.test.ts)。

## 16. 跨路由响应头转发

**行为**：允许转发的上游响应头经过统一筛选，随 JSON、SSE 或对应错误响应返回客户端。覆盖 Messages 的三条 API 路径、Responses fallback、web-search、provider 路由与 Codex Responses service。

**源码与接入**：[response-headers.ts](../src/lib/response-headers.ts) 的 `applyForwardableResponseHeaders`、`jsonWithForwardedHeaders` 与 `getAttachedResponseHeaders`，[Codex Responses helper](../src/services/codex/create-responses-local.ts) 的响应头附着，以及各 handler 的回包位置。

**验证入口**：[chat-completions-headers.test.ts](../tests/chat-completions-headers.test.ts)、[responses-handler.test.ts](../tests/responses-handler.test.ts) 与现有 provider 路由测试。

## 17. rate-limit 日志的空值处理

**行为**：`logCopilotRateLimits` 接受缺失 headers 的结果，WebSocket 等路径无需构造额外 headers；quota remaining 使用 debug 日志。

**源码与接入**：[copilot-rate-limit.ts](../src/lib/providers/copilot-rate-limit.ts) 与各 service 的现有日志调用。

**验证范围**：功能清单调查未找到独立空值测试；保留现有 WebSocket 与 service 回归。

## 18. CLI 参数接口与当前限制

- `-F` / `--force-agent` 为兼容现有启动配置保留为空操作；仅在启用时打印一次单行弃用告警，不改变 initiator、compact 请求头或运行时状态。
- `state.nativeMessages` 的初始值为 `false`（以 [state.ts](../src/lib/state.ts) 默认值为准）。Messages API 的启用条件通过 `isMessagesApiEnabled()` 读取 `useMessagesApi` 配置。

**源码与接入**：[start.ts](../src/start.ts)、[state.ts](../src/lib/state.ts)、[config-store.ts](../src/lib/config/config-store.ts) 与 [Messages handler](../src/routes/messages/handler.ts)。`runServer` 仅在启用 CLI `-F` 时输出弃用告警；Messages API 启用条件继续由现有配置控制。

**验证入口**：[start-auto-session-prewarm.test.ts](../tests/start-auto-session-prewarm.test.ts)（启用 `-F` 时的一次弃用告警、未启用时不告警及正常启动行为）。

## 19. Copilot Gemini 的 Chat 上游缓存标记

**行为**：Copilot Gemini 经 Chat Completions、Messages 的 Chat fallback 或 Responses 的 Chat fallback 发送请求时，使用 VS Code 官方 Chat 的四标记选择规则。共享 `isCopilotGeminiModel` 按解析后的 `payload.model` 在 `state.models` 中精确查找模型，并检查 `capabilities.family` 是否匹配 `/^gemini(?:-|$)/iu`。模型名称或别名包含 Gemini 不作为启用依据。

`applyCopilotContextCache` 使用显式的 `gemini` 或 `legacy` 策略。Gemini 从消息末尾向前扫描，选择最新 user 后每个连续 tool 批次的最后一条、最新 user 本身，以及任何位置没有非空 `tool_calls` 的 assistant。候选按扫描遇到的顺序使用预算，所以最新 user 后的无工具 assistant 先于该 user 选取。剩余预算用于开头连续的 system/user 消息，遇到首个其他 role 后停止补位。没有 user 时，仍选择 tool 批次末端和无工具 assistant。新增标记只作用于非空字符串或非空 content 数组。

总预算为 4 个消息级 `copilot_cache_control: { type: "ephemeral" }`。所有已有标记都占用预算并保留原值、位置和对象引用，包括内容为空的消息。已有 4 个或更多时立即停止新增；超过 4 个的输入全部保留。同一对象重复处理、JSON 往返重放和 route/service 多次处理都不增加标记。消息顺序、content、工具调用、reasoning 和工具定义保持原样。

Messages 的 Chat fallback 在第一次添加标记前使用相同的 metadata 判定选择策略。Gemini 从首次处理起使用四标记规则；非 Gemini 或 metadata 缺失时，Messages 使用 legacy 的前两条非空 system 和最后一条非空非 system 规则。直接 Chat 的 service 仅对匹配 Gemini family 的模型添加标记。原生 Claude Messages、GPT Responses 和其他 provider 使用各自现有请求流程。缓存标记不保证命中率、配额降低或费用节省。

**源码与接入**：[context-cache.ts](../src/services/copilot/context-cache.ts) 负责模型判定与标记选择；[create-chat-completions.ts](../src/services/copilot/create-chat-completions.ts) 和 [Messages api-flows.ts](../src/routes/messages/api-flows.ts) 显式选择策略。三个入口分别经过 [Chat handler](../src/routes/chat-completions/handler.ts)、Messages api-flows.ts 和 [Responses chat-handler.ts](../src/routes/responses/chat-handler.ts)。规则来源为 [VS Code cacheBreakpoints.ts](https://github.com/microsoft/vscode/blob/2627b28b85b730e82b0121f013aca1e3f78d8d38/extensions/copilot/src/extension/intents/node/cacheBreakpoints.ts) 的 Chat 分支。

**验证入口**：[copilot-context-cache.test.ts](../tests/copilot-context-cache.test.ts) 覆盖候选顺序、预算、内容保持和重放；[copilot-context-cache-local-http.test.ts](../tests/copilot-context-cache-local-http.test.ts) 捕获三个实际 handler 发往本地 HTTP 上游的请求；[create-chat-completions.test.ts](../tests/create-chat-completions.test.ts) 覆盖 family metadata 判定与发送 body。

## 20. Copilot 请求兼容与后台用量存储

**行为**：发送到 Copilot `/responses` 的正整数输出上限在 1–15 tokens 时提高到 16 tokens。Messages 转 Responses 时，GPT-6 及更新模型将系统提示词放在对话输入开头，以保留可缓存前缀；Messages 压缩摘要还原为普通对话输入。工具返回图片同样开启 Copilot 视觉请求标记。

流式错误先结束已经打开的内容块，再返回错误事件；正常终态继续传递 `copilot_usage` 与配额快照。换取 Copilot token 支持调用方取消，默认超时为 15 秒，完整保留 token 响应中的账号、组织及 endpoint 元数据。

用量数据库读写由后台 Worker 执行，保留 Copilot AIU 的输入、输出、缓存读取、缓存写入四项成本及按上游请求 ID 去重。摘要、每日、模型与会话分组、事件列表均保留这些成本。创建用量记录器时捕获 API Key、trace 与 session，流式延迟回调继续归属原请求的密钥和会话。网关关停先等待请求收尾，再清理用量数据库。`/console/usage` 和桌面应用复用共享用量与 AIU 面板，展示已记录的用量和费用数据。

**源码与接入**：[Copilot Responses](../src/services/copilot/create-responses.ts)、[请求翻译](../src/routes/messages/responses-translation/request.ts)、[流式终态](../src/routes/messages/responses-stream-translation/terminal.ts)、[token exchange](../src/services/github/get-copilot-token.ts)、[用量记录](../src/lib/token-usage/index.ts)、[Worker 存储](../src/lib/token-usage/store.ts)、[数据库升级](../src/lib/token-usage/db.ts)、[用量查询](../src/lib/token-usage/queries.ts) 与 [共享只读用量页](../desktop/src/pages/UsageConsole.tsx)。

**验证入口**：[create-responses.test.ts](../tests/create-responses.test.ts)、[responses-messages-compaction-replay.test.ts](../tests/responses-messages-compaction-replay.test.ts)、[messages-api-flows.test.ts](../tests/messages-api-flows.test.ts)、[token-usage.test.ts](../tests/token-usage.test.ts)、[token-usage-modules.test.ts](../tests/token-usage-modules.test.ts)、[start-shutdown.test.ts](../tests/start-shutdown.test.ts) 与 [web-console-ui.test.ts](../desktop/tests/web-console-ui.test.ts)（覆盖共享 `/console/usage` UI）。

