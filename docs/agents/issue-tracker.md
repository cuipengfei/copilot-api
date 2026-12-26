# 本地任务跟踪

工作目录为 `.scratch/<feature-slug>/`；`spec.md`、`issues/<NN>-<slug>.md` 与 `map.md` 均相对此目录，`docs/agents/*` 相对仓库根目录。

- 规格为 `spec.md`；需求明确后发布为 `Status: ready-for-agent`。
- 工单为 `issues/<NN>-<slug>.md`；从 `01` 开始按依赖顺序编号。顶部记录 `Status: <状态>` 与 `Blocked by: <编号>`；无依赖写 `Blocked by: None`。
- 普通工单状态使用 `docs/agents/triage-labels.md` 的普通工单分支。评论写在文件末尾的 `## Comments`；按用户提供的路径或编号查找。

## Wayfinder

地图为 `map.md`，记录笔记、已有决定与待解决问题，并引用子工单；子工单复用上述工单路径。

- `Type:` 为 `research`、`prototype`、`grilling` 或 `task`；`Status:` 使用状态词表的 Wayfinder 分支。
- 选择编号最小、尚未认领且无阻塞的子工单，开始时认领；完成后标记解决，在 `## Answer` 写明结果，并更新地图引用。
