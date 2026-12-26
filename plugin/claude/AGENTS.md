# Claude 插件指南

此目录包含 `plugin/claude/agent-inject` 与 `plugin/claude/tool-search` 两个独立插件包；marketplace 入口由根 `.claude-plugin/marketplace.json` 指向各包。

## `agent-inject`

- `SubagentStart` 由 `scripts/subagent-start-marker.js` 生成 `__SUBAGENT_MARKER__` additionalContext。网关子代理身份以原生 Claude/OpenCode 会话请求头为准，不依据消息正文标记。
- `SessionStart` 的 `scripts/session-start-rules.js` 仅由 `CLAUDE_PLUGIN_ENABLE_QUESTION_RULES` 与 `CLAUDE_PLUGIN_ENABLE_NO_BACKGROUND_AGENTS_RULE` 两个 opt-in 环境变量启用固定规则，不读取项目规则文件。
- `UserPromptSubmit` 的 `scripts/user-prompt-submit-reminder.js` 返回 `{ continue: true }`。

## `tool-search`

- 注册 stdio `tool_search` MCP bridge 与对应 `PermissionRequest` hook。
- 修改 tool_search MCP bridge 时，同时检查本包 `.mcp.json`、`hooks/hooks.json` 与 `scripts/allow-tool-search.js`。
- permission hook 仅在事件为 `PermissionRequest` 且工具名精确等于 `mcp__plugin_tool-search_tool_search__search` 时返回 `allow`。保留 matcher 与脚本的双重校验，其他 MCP 工具继续使用各自的权限流程。

## 修改与完成标准

- hook 命令使用 `${CLAUDE_PLUGIN_ROOT}` 定位本包脚本，不引用本机绝对路径。修改声明、hook 或安装位置时，同步核对本包脚本与根 `.claude-plugin/marketplace.json`。
- 插件包与网关 runtime 保持独立；`additionalContext` 不作为网关身份或权限依据。

完成标准：hook 输出符合对应事件协议；未启用 opt-in 开关时不追加固定规则，`UserPromptSubmit` 保持允许继续，非目标事件或工具不会获得 permission allow；marketplace 与本包入口一致。
