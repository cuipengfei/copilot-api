---
name: best-of-both-worlds
description: Use when syncing `caozhiyuan/dev` into `czy-all`, pushing `czy-all`, creating or updating a `czy-all -> dev` PR, running an upstream dry-run, or integrating `dev <- czy-all` conflicts.
---

# Best of Both Worlds

按上游同步与推送/PR、dry-run、冲突集成选择流程；同步经 `czy-all -> dev` PR 进入本仓库。

## 分支与授权

| 分支 | 职责与允许内容 |
|---|---|
| `caozhiyuan/dev` | 上游来源，只读获取 |
| `czy-all`，跟踪 `origin/czy-all` | 纯同步缓冲区：上游 fast-forward 或不含本地编辑的同步 merge commit |
| `dev`，跟踪 `origin/dev` | 本仓库功能、兼容修复与集成 merge commit |

兼容修复只在 `dev`。启动冲突工作区、批准编辑方案、commit、push、远端合并分别需要对应授权；仅分析或 dry-run 不包含写操作授权。提交遵循宿主允许的工具；有专用提交工具时使用该工具，否则使用 `git commit`。备份与异常处理也遵循宿主权限。

## 步骤 0：前置核对与上游盘点

```bash
git status --short --branch
git worktree list --porcelain
git fetch caozhiyuan --prune
git fetch origin --prune
git rev-parse --abbrev-ref czy-all@{upstream}
git rev-parse --abbrev-ref dev@{upstream}
git log --oneline caozhiyuan/dev..czy-all
```

工作树须干净，两条 tracking 须符合上表；分支由其他 worktree 持有时在对应工作区处理，不强制切换。检查同步 merge commit 的完整 patch，确认没有夹带本地编辑。发现非同步内容时停止主流程，读取 [污染核对与备份](references/pollution-recovery.md)。
若 `dev` 工作树已有用户未提交改动（常见为依赖升级），立即停止切分支，展示改动摘要并建议先单独提交到 `dev` 或由用户处置；严禁用 `git checkout` / `git restore` / `git reset` 清理现场。

盘点 `dev..caozhiyuan/dev` 的全部提交，每个 SHA 读取完整 patch，覆盖全仓路径：

```bash
git log --reverse --format='%H %s' dev..caozhiyuan/dev
git show --format=fuller --find-renames --find-copies --diff-merges=separate --patch --no-ext-diff <sha>
git merge-tree --write-tree dev caozhiyuan/dev
```

读取 `git show` 完整 patch 须用带 shell 的执行路径，不派无 shell 的只读代理。按工程意图与用户可见行为分组，每个 SHA 都有归属；成对 commit/Revert 按净变化说明。汇报时先用人话讲清整体变化，不默认读者看过上游代码——新能力写明默认开关、入口 URL 与本仓现有能力的区别，区分 Copilot 主链与第三方 provider、Desktop 等影响，复杂抽象配具体输入输出示例，不以裸文件大表开场，也不用 message 或 stat 代替 patch。大输出分批读取，报告未读范围。

`merge-tree` 退出码 `0` 表示无内容冲突；`1` 且有 `CONFLICT` 时列出路径；其他结果报告“冲突预测未验证”并停止同步。

**完成条件：**前置核对通过，全部提交已解释，冲突预测有退出码和输出证据。仅 dry-run 到此结束。

## 步骤 1：同步 `czy-all` 并推送

取得同步与推送授权后：

```bash
git checkout czy-all
git merge --ff-only caozhiyuan/dev
```

若仅因分叉不能 fast-forward，须确认缓冲区纯净，且 `git merge-tree --write-tree czy-all caozhiyuan/dev` 返回 `0`，才执行 `git merge --no-ff caozhiyuan/dev`。内容冲突或命令异常立即停止，不在缓冲区修改代码，不用 rebase/amend 重写同步历史。

核对 `caozhiyuan/dev..czy-all` 仅含纯同步内容后，按下列共用规则执行 `git push origin czy-all`，成功后切回 `dev`。

### 推送规则：`czy-all` 与 `dev` 共用

- `.git/hooks/pre-push` 仅在推送纯上游镜像 `refs/heads/czy-all`（`caozhiyuan/dev..HEAD` 为空）时自动放行；推 `dev` 或其他任何分支均强跑 `bun run check:all` 且不可绕过。若遇非预期 hook 拦截或缓冲区污染，立即停止并报告，不得向缓冲区补脚本或自行跳过 hook。
- `check:all` 首步 `lint:all --fix` 产生工作树改动时保留现场并报告，重审差异，不把修改后的检查结果视为原提交已通过。
- SSH 断连属于传输故障，不能据此判断 gate 失败。先核对目标本地 SHA 与 `git ls-remote origin refs/heads/<branch>`；远端已等于目标 SHA 就不重复推送。SSH 查询也失败时，可用同一一次性 HTTPS 配置执行 ls-remote；仍失败则报告远端状态未知并停止。确认尚未更新、无新分叉且推送授权仍有效时，可一次性改用 HTTPS：
  ```bash
  git -c url."https://github.com/".insteadOf="git@github.com:" push origin <branch>
  ```
  此命令仍执行 hook；不改持久 Git 配置，不重复 commit，不用 force push。重试后再次核对远端 ref。

**完成条件：**远端 `czy-all` 等于本地目标 SHA 且包含上游 head；缓冲区无本地编辑，当前工作区回到 `dev`。

## 步骤 2：创建或更新 PR

查找已有 `czy-all -> dev` PR；创建时显式指定 `--base dev --head czy-all`，更新时确认 base 与 head：

```bash
gh pr create --base dev --head czy-all --title "<行为变化标题>" --body "<变更与冲突预测摘要>"
gh pr view czy-all --json number,url,baseRefName,headRefName,headRefOid,mergeable,mergeStateStatus,isDraft,reviewDecision,statusCheckRollup
```

以上 `--json` 字段即为合法查询集，勿额外拼接不存在的 `mergeQueueEntry`。base 错误时先更正；报告 PR、URL、head SHA、checks、review、draft 与合并状态，状态未知或存在阻塞时等待重查并停止最终合并。

**完成条件：**PR base 为 `dev`、head 为 `czy-all`，状态已核实；按无冲突或冲突分支继续。

## 步骤 3A：无冲突的远端合并

1. `mergeable` 为 `MERGEABLE`，checks 通过，review、draft、merge queue 和 `mergeStateStatus` 允许合并后，展示 PR 与 head SHA，取得明确合并授权。
2. 执行前重新查询步骤 2 的状态和队列；head 变化须重新取得授权，任何阻塞或未知状态均停止。
3. 用 `gh pr merge <number> --merge --match-head-commit "<approved-head-sha>"` 合并。进入队列时等待其结果，不使用 `--admin`。
4. 确认 PR 为 `MERGED` 后，`git fetch origin dev`，在本地 `dev` 执行 `git merge --ff-only origin/dev`。

**完成条件：**PR 已合并，本地 `dev` 与远端一致；进入步骤 4。

## 步骤 3B：冲突集成与 Companion Check

### 建立工作区与形成方案

获启动授权后，在 `dev` 执行 `git merge --no-ff --no-commit czy-all`，读取全部 unmerged hunk。此授权不包含编辑或提交。

Companion Check 覆盖冲突文件、自动合并文件及它们的调用方、测试和配置；检查 `dev` 与 `czy-all` 的变化及合并后内容，不能只看冲突标记。范围为全仓受影响目录：`src/`、`packages/{core,cluster,runtime}/`、`router/`、`desktop/`、`website/`、`plugin/`、`scripts/`、`.github/workflows/`、`.agents/`，以及关联根配置和测试。

- 导出符号的签名、位置或调用入口变化：有 LSP 时以 definitions/references 为准，只有不可用时才用文本搜索；覆盖本仓库独有调用方，不只检查上游改动文件。
- 协议或执行流程变化：同时核对 `src/lib/types/`（wire types）、`packages/core/src/types/`（共享类型）、`src/protocols/`、`src/services/execution/` 与路由适配，覆盖 HTTP/WebSocket、流式/非流式和 fallback 的受影响分支。
- 上游请求入口变化：保留每次请求尝试的 `prepareUpstreamAttempt()`，其模型授权检查不依赖 plugin observer；同时核对 Request Trace 与实际模型记录。
- 流式生命周期变化：核对 usage recorder、Request Trace、rate-limit lease 与 headers 转发；每次上游调用独立结算，终止事件之后继续读取的 usage、错误和清理不能遗漏，取消或失败也须结束资源生命周期。创建流或延迟回调时捕获所需 request context，避免在 `requestContext.run()` 外重新读取。
- import 冲突：先核对两侧符号在合并后整文件的引用；两侧都有引用时保留 import 并集，包括 type import，再清除无引用项。

将全部 hunk 与伴随适配项按工程意图组成 3–6 组，先用人话交代每组目标、保留的本地能力、兼容性变化与具体场景示例，再附 `编号 | 文件:行范围 | 功能组 | 处理方式` 映射表。已安排独立审查时，先取得审查结论再请用户批准；方案改变后重新确认受影响组。

**完成条件：**全部 hunk 与 Companion Check 项有归属，所需审查已完成，用户批准的方案覆盖全部编辑范围。

### 编辑、依赖恢复与 gate

按批准方案解决冲突和伴随调用方：文件范围互不重叠的冲突组并行派发并写明共享契约边界，不人为串行化。仅按明确路径暂存，确认 `git ls-files --unmerged` 为空且无冲突标记。

依赖统一由根 `bun.lock` 管理，`desktop` 也使用该 lockfile。按原因选择恢复方式：

| 条件 | 处理 |
|---|---|
| manifest 与 lockfile 一致，切换分支后 `node_modules` 陈旧 | 在当前 `dev` 的仓库根运行 `bun install --frozen-lockfile` |
| manifest 合并后与 lockfile 不一致 | 先完成根及全部 workspace manifest 合并，使用项目 Bun 在根运行 `bun install` 重建 `bun.lock`，审查依赖 diff，再运行 `bun install --frozen-lockfile` 复验 |
| 重建 `bun.lock` 时上游新增包触发 `bunfig.toml` 的 `minimumReleaseAge` 拦截 | 保持 `bunfig.toml` 不变，使用一次性 `ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install --minimum-release-age-excludes=<pkg>` 重建 `bun.lock`，再用普通 `bun install --frozen-lockfile` 复验，并在报告单列与上游 `bun.lock` 的版本差异 |

项目 Bun 版本从 `.github/actions/setup-workspace/action.yml` 读取。记录安装前后的 manifest/lockfile diff；冻结安装不应新增依赖文件改动，不用其他分支的 lockfile 覆盖合并结果，也不为陈旧依赖目录修改源码。

运行 `bun run check:all`；修改后重新运行受影响检查及最终 gate，按“推送规则”处理自动修复。临时 HTTP 脚本必须通过 `bun run test:isolated-env <script.ts>` 执行，不连接用户真实数据库。

**完成条件：**冲突清除，依赖复验通过，gate 通过，暂存内容覆盖全部批准修改；汇报时强制拆列三项数量（上游自动合并文件数 / 实际冲突手工解决数 / Companion Check 伴随适配数）、检查结果、暂存状态与外部库用例未执行范围。

### 提交集成 merge 并推送

取得 commit/push 授权后，使用宿主允许的提交机制完成当前 merge。提交工具必须保留双亲：第一 parent 为集成前 `dev`，第二 parent 为本次 `czy-all` head；核对双亲及 `git merge-base --is-ancestor <czy-all-head> HEAD`。不以 squash 代替 merge。

仅提交本次集成内容，按“推送规则”推送 `origin/dev`；查询 `gh pr view <number> --json state,mergedAt,headRefOid,url`。

**完成条件：**远端 `dev` 包含已批准的 `czy-all` head，PR 被识别为 `MERGED`；进入步骤 4。

## 步骤 4：按远端目标 SHA 验收全部工作流

```bash
git fetch origin dev
dev_sha=$(git rev-parse origin/dev)
gh run list --commit "$dev_sha" --json databaseId,workflowName,event,headSha,status,conclusion,url
```

读取目标 SHA 对应的 `.github/workflows/` 定义，按事件、分支、`paths` 和 job 条件列出应触发工作流；不能只筛选 `CI`，也不能用分支过滤遗漏 `tag` 或 `workflow_run` 事件。至少核对 `CI`、`Shared routing state`、`Shared config integration`、`Redis rate-limit integration`；`Shared config integration` 的 `dev` `push` 受路径条件限制，其余是否触发也须按对应事件核对。返回记录须逐项确认 `headSha` 等于目标 SHA，结果分页读取至完整。真实 PG/Redis 用例由对应工作流验收，本地隔离 `check:all` 跳过的外部库用例不能代替它们。

对每项记录 `未触发 / 跳过 / 取消 / 运行中 / 成功 / 失败`、原因和链接。应触发却未创建的运行须再次查询，仍缺失则报告未验证；等待已创建运行使用 `gh run watch <run-id> --exit-status`，读取最终状态与 job 结果，不能把跳过或取消视为通过。

`Deploy to GitHub Pages` 按路径、`workflow_run` 或手动事件触发；`Release`、`Release Desktop`、`Docker Build and Push` 按 tag 事件触发。fork 不发布 Desktop 时，按已确认的部署政策处理 Pages/Release 是否适用，不为合并验收额外创建 tag、启用发布或泄露发布凭证；政策未确定时报告部署待确认，不伪称成功。

失败时读取对应 run 的 `--log-failed`，在 `dev` 修复并重新执行受影响检查与 gate；取得修复提交、推送授权后验收新 SHA。再次刷新远端 head；若已改变，核对新 head 的全部适用工作流。

**完成条件：**当前远端 `dev` SHA 的全部适用 gate 成功，非适用工作流有触发条件或部署政策依据。最终报告 SHA、PR 状态、三口径文件变更数、各工作流结论和链接、本地分支与工作树状态；任何未验证项明确列出。

## 可选：合并后本机实测边界

验收本仓合并后的代理逻辑时，请求必须打向重启后的本地代理实例，对照本次冲突文件与 Companion Check 项构造最小定向用例，并核对真实 SQLite 写入与窗格日志；**不调用**直连 GitHub 上游的 `copilot-backend-tester`（后者仅排查上游自身行为差异）。多实例与 Sticky Router 零中断滚动重启规范见 `copilot-api` skill 的 `references/local-ops.md`。
