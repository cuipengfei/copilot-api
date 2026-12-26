# 图片 API 与路由护栏

顶层接口为 `POST /v1/images/generations` 与 `POST /v1/images/edits`，也提供省略 `/v1` 的别名。指定 provider 使用 `POST /:provider/v1/images/generations` 或 `POST /:provider/v1/images/edits`。

## 认证条件

请求使用 `Authorization: Bearer $GITHUB_COPILOT_API_KEY`。CLI 未配置 key 时会拦截非-loopback 网关请求；`--dry-run` 只预览。CLI 的 hostname 检查不代表服务端认证策略。

服务端仅在未配置 API keys 且 `allowWhenNoApiKeys: !networkExposed && !usesSharedConfig()` 成立时允许这些接口匿名访问。集群／共享配置模式即使使用 loopback 地址也需要 key。策略来源是 `src/server.ts`。

## 模型选择与能力

顶层接口先应用 `modelMappings`，再选择 provider；选择规则见 `src/routes/images/default-model.ts`。

| 请求方式 | 行为 |
| --- | --- |
| 未提供模型、空模型或裸 `gpt-image-2` | 按 Codex → GitHub Copilot → xAI 顺序选择可用 provider，分别使用 `gpt-image-2`、`gpt-image-2.5-flare`、`grok-imagine-image-2.0` |
| 显式 `provider/model` | 固定对应 provider 与上游模型，不自动更换 provider |
| 其他裸模型名 | 直接交给 Codex |
| provider-scoped 路径 | 固定对应 provider；内置 provider 在未提供模型时补充自身默认模型 |

网关在发送请求前选定 provider；上游请求失败时不切换 provider 重试。严格要求 GIF、尺寸或其他模型能力时，显式指定 `provider/model`，并按该模型的参数规则执行。

- GIF 使用 Codex `gpt-image-2`；GitHub Copilot 与 xAI 不提供该输出能力。
- 原生透明背景及 `input_fidelity` 使用支持它们的模型，例如 Codex `gpt-image-1.5`；`gpt-image-2` 不接受这两项能力请求。
- xAI 不支持 mask、GIF、streaming 或 `file_id`；编辑最多使用 5 张图片。尺寸在顶层请求中转换为 `aspect_ratio` 与 `resolution`，不等同于 Codex 的自由尺寸能力。

设置尺寸等 CLI 参数前，查看脚本 `--help` 与对应模型的限制。

## xAI transport

- 顶层请求兼容 OpenAI Images 格式；网关将 xAI 请求转换为 native 参数，并在需要时将响应转换为 `b64_json`。
- provider-scoped 图片生成 JSON 直接发送 native xAI payload；需要 OpenAI 参数转换时使用顶层 `--model xai/grok-imagine-image-2.0`。
- provider-scoped 图片编辑 JSON 也要求 native xAI 格式；multipart 编辑会进行 xAI 转换。CLI 的通用 JSON `images` 格式不能直接当作 native xAI JSON。

## xAI URL 转 `b64_json`

转换逻辑见 `src/services/xai/images.ts`。请求 `b64_json`、上游仅返回 URL 时，网关只接受 HTTPS `imgen.x.ai`，URL 不得包含凭据或非默认端口。下载禁用 redirect，不发送网关 key，并将响应限制为 32 MiB；声明长度与流式读取均受此限制。

不受信 URL、redirect、下载失败、空响应、超限等无法取得图片的情况返回 HTTP `502`，错误为 `Failed to retrieve xAI image output as b64_json`。请求 `response_format: "url"` 时不进行此转换。该 CDN 限制属于网关转换逻辑，不应扩大为所有 provider 或 CLI 的统一下载规则。

CLI 可直接解码 `b64_json`；从外部 URL 下载输出时也不向图片主机发送 `GITHUB_COPILOT_API_KEY`。
