# 工单状态

`Status:` 按工单类型选择以下分支。

## 普通工单

- `needs-triage`：等待维护者评估。
- `needs-info`：等待报告者补充信息。
- `ready-for-agent`：需求已明确，可以开始实施。
- `ready-for-human`：需要由人工执行。
- `wontfix`：不安排实施。

`/to-spec` 与 `/to-tickets` 发布需求明确的规格或普通工单时使用 `ready-for-agent`。

## Wayfinder 子工单

- `claimed`：已认领，正在处理。
- `resolved`：已解决。

Wayfinder 子工单只使用本分支；路径与操作流程见 `docs/agents/issue-tracker.md`。
