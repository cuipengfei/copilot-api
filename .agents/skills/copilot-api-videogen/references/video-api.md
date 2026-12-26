# 视频 API 与任务护栏

接口只有顶层路由：`POST /v1/videos/generations` 提交任务，`GET /v1/videos/{request_id}` 查询结果；均提供省略 `/v1` 的别名，没有 provider-scoped 视频路由。

## 认证与模型

请求使用 `Authorization: Bearer $GITHUB_COPILOT_API_KEY`。CLI 未配置 key 时会拦截非-loopback 请求；`--dry-run` 只预览。服务端匿名访问还要求未配置 API keys，且 `allowWhenNoApiKeys: !networkExposed && !usesSharedConfig()` 成立。集群／共享配置模式即使使用 loopback 也需要 key；认证策略见 `src/server.ts`。

CLI 默认 `xai/grok-imagine-video-1.5`，服务端没有默认模型。请求必须提供非空 `model`，经过 `modelMappings` 后须为 `xai/grok-imagine-video-1.5`；不符合时返回 `400`。没有可用 xAI provider 时返回 `404`。路由条件见 `src/routes/videos/route.ts`。

网关保留其余 payload 字段并发送给 xAI，不代表上游已接受这些字段或组合。参数与输入检查查 CLI `--help`；使用扩展字段前核对上游支持情况。参考图的操作规则见 [prompting](prompting.md#图片输入与引用)。

## job ownership 与凭据连续性

提交和轮询始终使用同一网关 API key。认证后的轮询在 `src/routes/videos/route.ts` 中按以下规则处理：

- 已记录 owner 的 job 比较 `job.api_key_id` 与当前 `key.id`，不一致返回 `403`。
- 没有 owner 时，带 quota 的 key 返回 `403`；无 quota 的 key 不在此分支被拒绝，但仍须满足其余认证、provider 和上游条件。

启用用量存储时，网关保存已接受的 job。轮询与后台结算按记录选择上游凭据（`upstream_credential`），有 OAuth 会话绑定时还会记录并使用 `oauth_account_id`。通过网关 API key 提交的任务纳入后台轮询，可跨重启按上游 `usage.cost_in_usd_ticks` 结算；恢复期间保持对应 xAI 账户、凭据与上游地址可用。

## 结果与费用

提交返回 `request_id`。查询未完成的任务可继续等待；完成后检查审核结果并立即取得临时 `video.url`。`failed` 或 `expired` 应报告结果与错误信息，不能自动变成新的付费提交。CLI 的 POST 与 GET 重试策略见 [CLI 用例](cli.md#提交与轮询的重试差异)。

外部视频下载不发送 `GITHUB_COPILOT_API_KEY`。临时结果尚未下载时，不把已有 URL 当作文件交付完成。
