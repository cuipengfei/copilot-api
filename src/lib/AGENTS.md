# Shared Runtime Library Guide

## Overview

`src/lib/` 承载跨路由共享基础设施：状态、配置、日志、错误、限流、路径与 token 生命周期。

## Where To Look

| Runtime singleton state | `state.ts` | 全局唯一真相源；含 interactionId（per-session UUID） |
| Config file / defaults | `config.ts`, `paths.ts` | `COPILOT_API_HOME`、`config.json`、默认 prompts |
| Token lifecycle | `token.ts` | GitHub/Copilot token 获取与刷新；wall-clock 按 token 剩余时间分段重新调度，AbortController 管理生命周期；opencode OAuth 模式复用 GitHub token 并停 refresh loop |
| Rate limit / approval / copilot-rate-limit | `rate-limit.ts`, `approval.ts`, `copilot-rate-limit.ts` | `-r` / `-w` 与手动确认；copilot-rate-limit 管理 Copilot 上游 429 响应的冷却逻辑 |
| Response header forwarding | `response-headers.ts` | 统一附着/提取 upstream headers，剥离 hop-by-hop headers，并提供 JSON/SSE 回包 helper |
| Logging / debug / models log | `logger.ts`, `models-log.ts` | stream log、debug dump、models 输出；三路路由共用 `getAttachedPremiumInfo()` / `formatStreamLog()` |
| API request config | `api-config.ts` | 统一组装 Copilot headers / host / UA / compact 前处理 |
| Compact 标记 | `compact.ts` | compact request / auto-continue prompt 常量 |
| Subagent 标记类型 | `@copilot-api/runtime/http/subagent` | `SubagentMarker` 类型定义；子 agent 身份由原生会话请求头提取（已移除正文 `__SUBAGENT_MARKER__` 解析） |
| Auto-session 管理 | `auto-session.ts` | 自动会话初始化与续期逻辑 |
| Auto-probe 条件与历史 | `auto-probe-prompts.ts`、`auto-probe-history.ts` | 普通 Auto 四档、Fusion Standard 三档与 High 双版本共用完整题面标识；按实例与写入者保存条件及 UTC 观察记录，历史存储兼容旧版 Max v1 条件，默认按 14 个 UTC 日历日滚动删除拥有者过期日志并原子裁剪未引用条件，同时自动修复拥有者运行日志的末尾截断/NUL 残行 |
| Device ID / opencode 识别 | `deviceid.ts`, `opencode.ts` | 设备指纹生成、opencode 运行模式检测 |
| Request auth / context | `request-auth.ts`, `request-context.ts` | 请求级认证与上下文提取 |
| Trace | `trace.ts` | 请求级 trace ID 注入 |
| Tokenizer | `tokenizer.ts` | 本地 tokenizer 计算（count_tokens 用） |
| Utils | `utils.ts` | 通用工具函数（重试、延时、类型守卫等） |
| Proxy | `proxy.ts` | HTTP 代理配置 |
| Shell | `shell.ts` | Shell 命令执行 helper |
| Models | `models.ts` | 模型列表与映射 |
## Project-Specific Conventions

- `state.ts` 不只是方便访问；它是运行时可变状态的唯一位置
- `config.ts` 会把默认 `extraPrompts` 与 `modelReasoningEfforts` 合并回用户配置文件，不只是内存 fallback
- `config.ts` 同时承载 provider 配置：`providers.<name>.baseUrl/apiKey/models.<model>.{temperature,topP,topK}`；取用时统一走 `getProviderConfig()`，不要在路由里手动 trim/校验
- `paths.ts` 支持 `COPILOT_API_HOME` 覆盖默认目录；改路径逻辑时要兼顾 Windows/WSL 使用方式
- `token.ts` 的刷新循环和 telemetry 初始化耦合，改认证链路时别漏 `trackAuthNewToken()` / `initTelemetry()`
- `auto-session.ts` 保存 Auto 与 Fusion 的当前配对，按上游实际模型 ID 供请求选择，保持客户端 model。Fusion 按计划中的不同模型分别登记，仅用于模型目录支持的 HTTP `/responses`；有效 Fusion 优先于 Auto，两个来源都无有效配对时不附 session token。
- `auto-session.ts` 的目标读取统一使用 `getWantedModels()`；Auto 与 Fusion 分别补采缺失来源，额外有效模型保留配对供同模型请求使用。单飞标识包含当前身份与完整条件 ID；每轮普通 Auto 各档最多 10 次、合计最多 40 次；Fusion 按当轮去重候选总数补采，目标齐备立即结束，后续轮次继续轮换起始条件，90 秒冷却结束后自主恢复。启动重放完整历史条件以取得当前 token，历史观察不计入当前覆盖。等待者最多等待 2 秒并持有进入时的凭据快照；凭据轮换和 stop 唤醒等待者，旧身份迟到响应不登记或学习。生产启动传入监听实例 ID，退出时等待当前工作与历史保存。
- 探测条件以 expectedDiscount 区分 10% 与 30% 配对来源，source 仅表示实际选模接口；Standard 只使用 balance、intelligence、fast，High 使用双版本；运行时不再生成、补采或重放 Max，历史加载保留兼容。403 仅暂停当前凭据的选模通路；动态连续 100 行源码和四道跨文件源码题供 Auto、Fusion 共用。
- `Copilot-Session-Token` 可能与生成它时的 Copilot auth/account context 绑定；改 `token.ts`、认证刷新或账户切换逻辑时，要检查 auto-session cache 是否需要失效，避免旧 session token 搭配新 auth token。
- `api-config.ts` 组装请求头后被三个 `create-*` service 共享调用，不要在 service 内重复构造 header
- `logger.ts` 的 `getAttachedPremiumInfo()` / `formatStreamLog()` 被 chat-completions、messages、responses 三条路由共用；配额展示只读取当前响应附带的数据，progress log 保持 SSE/JSON 内容与清理行为；流式进度输出按时间节流，完成或换行立即输出
- `response-headers.ts` 负责另一条元数据链：upstream response headers。premium info 与 response headers 不可混作同一概念；service 附着 headers，route 再决定如何转发
- 任何上游 response header 往客户端透传前，都必须先经过 `cloneForwardableResponseHeaders()` 的 hop-by-hop 过滤；不要在 handler 里手写 `Object.fromEntries(response.headers)`
- `rate-limit.ts` 只有在 `rateLimitSeconds` 为 finite number 时才启用等待；脏配置视为未启用，而不是隐式 sleep / retry

## Anti-Patterns

- 绕开 `state.ts`，在 handler/service 私自保存运行时副本
- 把配置默认值散落到调用方，而不是统一收口到 `config.ts`
- 在 provider route/service 里直接拼上游 headers 或 response header strip 逻辑，绕过 `getProviderConfig()` / `anthropic-proxy.ts`
- 把 rate limit 的等待实现成隐式重试；项目语义是 sleep，不是 retry/backoff
- 修改路径规则却不考虑 `COPILOT_API_HOME` 和本地数据目录兼容性
- 在 route 层直接透传未经清洗的 upstream headers，或把 SSE 响应错误地套进 JSON header helper
