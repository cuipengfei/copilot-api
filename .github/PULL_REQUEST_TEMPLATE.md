## 变更摘要

<!-- 说明变更目的、用户可见行为与关联 issue。 -->

## 必需的 Code Review

合并前使用 `.agents/skills/copilot-api-code-review/SKILL.md` 审查本 PR，并在下方粘贴完整英文输出，包括存在时的 Suggestions。保留完整 `CODE_REVIEW_SUMMARY`；`BLOCKING` 项必须解决，无完整审查结果不能合并。

### Review Output

- **Summary**:
- **Context Checked**: <!-- 变更范围、比较基准与理由、证据及重要限制。 -->
- **CHANGESET_SUMMARY**:
- **CODE_REVIEW_SUMMARY**:

  ```text
  Review Decision: BLOCKING | NON_BLOCKING
  Findings Total: <N> (CRITICAL=<n1>, HIGH_PRIORITY=<n2>, SUGGESTION=<n3>)

  [CRITICAL]
  None

  [HIGH_PRIORITY]
  None

  [SUGGESTION]
  None
  ```

- **Suggestions**: <!-- 有建议时保留完整内容。 -->
- **Test Notes**:
- **Release Risk**: <!-- low / med / high，并说明理由。 -->

## 检查证据

<!-- 仅填写实际执行结果。完整检查首步带 --fix，会修改工作树中的文件；针对性检查不能代替完整检查声明。 -->

- [ ] `bun run check:all` 通过
- 针对性检查：<!-- 命令、覆盖范围与结果。 -->
- 未执行项：<!-- 项目、原因及风险。 -->

## UI 截图

<!-- Desktop 或 Web Console UI 变更必须提供截图；其他变更删除本节。 -->

## 迁移与兼容风险

<!-- 配置、数据库、协议、权限及发布影响；说明数据保留、升级与回退条件。 -->
