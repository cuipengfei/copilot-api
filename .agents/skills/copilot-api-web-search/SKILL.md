---
name: copilot-api-web-search
description: 仅当明确要求通过 copilot-api 网关执行搜索、读页、多轮 alpha-search 或 structured lookup 时使用。
---

# Copilot API 网关搜索

通过随 skill 提供的 `scripts/web_search.mjs` 执行网关 alpha-search，使用 Node.js 20+ 或 Bun。普通搜索、本地文件查询及已有 GitHub 专用工具的任务不由本 skill 接管。

## 执行流程

1. **选择操作。** 网页发现用 `search`；读 URL 或结果用 `open`；查页内文字用 `find`；跟随页面链接用 `click`；金融、天气、体育与时间查询用 `structured`；同次组合多类命令用 `raw`。命令入口见 [CLI 用例](references/cli.md)。用 `raw` 时，先按 [schema](references/api.md#请求与响应定义) 确认每类命令所需字段。
2. **确定路由与访问。** 指定 provider、使用非默认模型、未配置 key 或使用共享配置网关时，先读 [API 护栏](references/api.md)。固定 DeepSeek 使用 provider-scoped `--provider deepseek`；顶层 `deepseek/<model>` 仍可能先由 Codex priority 处理。复杂组合请求可先用 `--dry-run` 查看 payload。
3. **执行并保持 session。** 保存返回的 Session ID，后续 `open`、`find`、`click` 使用同一 `--session-id` 与响应中的实际 `ref_id`。Responses fallback 的引用仅在当前网关进程内有效；进程重启、切换节点或引用失效后，重新搜索或打开原 URL。完成标准：每个后续操作引用可用的页面或 URL。
4. **按来源交付。** 需要机器读取时用 `--format json`；报告结论时引用实际来源 URL，区分结果、warning 与未确认信息。完成标准：每项事实有来源，不把不支持操作的 warning 当作成功结果。

## 凭据与保存

`COPILOT_API_BASE_URL` 指定网关地址，`GITHUB_COPILOT_API_KEY` 提供 Bearer key。凭据在本地环境配置，不进入聊天、日志或 CLI flags。认证失败时按 [认证条件](references/api.md#认证条件) 处理；CLI 接受 loopback 不等于服务端允许匿名访问。

保存搜索输出时优先使用临时目录；只有用户要求工作区文件时才指定该位置，覆盖已有文件须有明确授权。
