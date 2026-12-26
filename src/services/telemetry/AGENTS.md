# Copilot telemetry

## 发送与身份

- 修改发送或调度时，读取 `telemetry.ts`；仅在 `getConfig().telemetry === true` 时发送，采用 fire-and-forget，失败记录 warning，不等待、不重试，不影响业务请求。默认 endpoint 为 `https://copilot-telemetry.githubusercontent.com/telemetry`，账户 token 提供的 telemetry endpoint 优先；`types.ts` 的 `normalizeTelemetryEndpoint()` 只检查结尾 `/telemetry`，缺少时追加，不负责 URL 清洗或重复路径处理。
- 修改 token 初始化时，读取 `src/services/copilot/token-rotation.ts`；网关注册 runtime hooks 后调用 `initTelemetry()`。修改请求 context 时，读取 `mock-values.ts`；从传入 runtime 捕获 `telemetryIdentity`，后置事件沿用该身份及 endpoint，避免账户切换后混用。`vsCodeVersion` 取自 `getClientVersions()`。
- 每次请求只采样一次，所有请求与响应事件共用 sampled、issuedAt 和 conversationId；原始 client session ID 仅用于内存会话关联，不进入载荷，账户 tid 变化时清除会话映射。

## 数据护栏

- 代码、编辑、文件与设备等字段来自 `mock-values.ts` 的合成值，请求测量字段仅含上游 token 用量、响应长度与请求耗时，身份由 `identity.ts` 复用；载荷不得包含真实提示词、响应正文、工作区内容、OS、内核、架构、CPU 或真实主机名，不另建身份文件。tid 与上游请求头具账户关联，不宣称匿名或 ETL 保证。
- 响应含实际模型时记录 `modelInvoked`；Auto 后置采纳事件使用该值，缺失或空值回退请求模型，普通指定模型保持原值。上游非空 `x-request-id` 更新 context 的 requestId，缺失或空值保留客户端 ID；响应与后置事件使用最终 ID。
- 自动 schedule 固定生成 `accepted`，event wrapper 可显式传入 `rejected`；修改反馈结果或后置事件时读取相应函数，保留同 context 的统计与关联 ID，不将合成采纳结果表述为真实用户行为。

## 人工授权验收

真实 HTTP 验收必须由人工明确授权，使用选定实例账户及实际 token exchange 的 telemetry endpoint，核对完整载荷与接收结果；发送要求 HTTP 200、`itemsReceived=1`、`itemsAccepted=1`、`errors=[]`，日报在报表刷新后核对。不得把文档调整当作发送真实事件的授权。
