# AI Credits 计费下退役 smart-agent

2026-06-01 起，GitHub Copilot 的月付个人版、Business 与 Enterprise 切换至按 token 计费的 AI Credits，`X-Initiator: agent` 不再免扣费。`-F` / `smart-agent` 仍在每次预算内请求前同步查询 `/copilot_internal/user`，造成额外延迟，并阻塞 compact 请求头的正常设置。决定彻底退役 `smart-agent` 运行时逻辑与状态字段，仅在 CLI 保留 `-F` / `--force-agent` 作为打印单行弃用告警的空操作，以兼容现有启动配置。

## Considered Options

- 改造配额查询缓存：只能缓解延迟，无法恢复新计费方式下已消失的免扣费收益，仍需维护配额判断与 initiator 覆盖逻辑。
- 按 `tokenBasedBilling` 门控保留：需要继续维护旧计费分支及其状态和查询路径；不为旧年付个人账号保留这一兼容负担。

## Consequences

- 恢复 compact 请求头的正常设置，移除请求前的 smart-agent 配额查询。
- 消除与 `czy-all` 合并时的 smart-agent 相关冲突。
- 不再支持旧年付个人账号通过 `X-Initiator: agent` 进行 PRU 伪装；已有 `-F` 启动配置仍可使用，但不再改变请求行为。
