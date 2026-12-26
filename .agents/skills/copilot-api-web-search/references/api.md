# Alpha Search API 护栏

顶层接口为 `POST /v1/alpha/search`，别名为 `/alpha/search`；provider-scoped 接口为 `POST /:provider/v1/alpha/search`，也有省略 `/v1` 的别名。

## 认证条件

请求使用 `Authorization: Bearer $GITHUB_COPILOT_API_KEY`。CLI 未配置 key 时会拦截非-loopback 请求；`--dry-run` 只预览。服务端只有在未配置 API keys 且 `allowWhenNoApiKeys: !networkExposed && !usesSharedConfig()` 成立时才允许这些接口匿名访问。集群／共享配置模式即使使用 loopback 地址也需要 key。认证策略见 `src/server.ts`。

## 路由选择

顶层处理顺序见 `src/routes/alpha-search/route.ts`：

1. 应用 `modelMappings`。显式 `codex/<model>` 直接进入 native Codex Alpha Search。
2. 启用 `alphaSearchCodexPriority` 且 Codex 可用时，优先使用 native Codex；非 `gpt*` 模型名使用 `gpt-6-luna`。这发生在顶层 DeepSeek alias 的 native 分支之前。
3. 没有由 Codex priority 接管时，官方 DeepSeek provider 可使用 native Alpha Search；其他请求使用 Responses `web_search` fallback。Messages-backed 模型经 `alphaSearchModel` 选择支持搜索的模型；配置禁用或对应模型不支持所需 endpoint 时返回错误。

需要固定 DeepSeek 时使用 `--provider deepseek` 与该 provider 的模型名，走 provider-scoped 路径；顶层 `--model deepseek/<model>` 不具有相同保证。

## 请求与响应定义

字段、扩展字段与 schema 查 `src/routes/alpha-search/alpha-search-types.ts` 中的 `alphaSearchRequestSchema`、`alphaSearchCommandsSchema` 和 `AlphaSearchResponse`。

CLI 的 `--session-id` 同时设置 payload `id` 与 `x-codex-turn-metadata.session_id`。结果的 `ref_id` 依赖 session，来源引用使用实际 `results[].url`。

## Native 与 Responses fallback

Native Codex／官方 DeepSeek 将请求发送到对应 Alpha Search 服务；Responses fallback 在网关中组织操作，再通过 Responses `web_search` 或本地状态完成查询。不能将两类后端的能力、session 生命周期或计费规则视为相同。

Responses fallback 的操作行为见 `src/routes/alpha-search/alpha-search-responses.ts`：

- `image_query`、`screenshot` 返回不支持的 warning，不使整次请求失败；按 warning 使用可用的替代操作，不重复相同的不支持请求。
- `external_web_access` 为未提供、`true` 或 `"live"` 时允许远程查询；`false`、`"cached"`、`"indexed"` 会跳过需要远程检索的操作，并在有此类操作时给出 warning；已缓存的页面仍可在本地读取。
- session 的引用和 snapshot 只在当前进程内有效，并受过期与容量限制。跨重启或节点不能依赖原 `ref_id`；失效时重新搜索或打开原 URL。
- `time` 根据请求的 `utc_offset` 在本地计算，无上游请求。

## 用量记录

Native Codex 与 DeepSeek 使用 `endpoint: "alpha_search"` 及 `_search` 模型后缀记录；Codex 费用为 `$0`，官方 DeepSeek 按操作计费。Responses fallback 按 Responses 用量记录，不能据 native Codex 的费用推断其他搜索请求免费。
