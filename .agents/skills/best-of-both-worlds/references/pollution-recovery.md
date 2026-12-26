# `czy-all` 污染核对与备份

`czy-all` 出现本地功能、测试、lint、配置或 Skill 编辑，或同步 merge commit 夹带本地编辑时，停止同步、推送和 PR 合并流程。只核对证据并在授权范围内新增备份引用；不回退、重写或覆盖代码，不修改现有分支指针。

## 1. 区分引用与工作区

```bash
git status --short --branch
git worktree list --porcelain
git rev-parse czy-all
git rev-parse origin/czy-all
git ls-remote origin refs/heads/czy-all
```

- `czy-all` 是本地分支；`origin/czy-all` 是本地保存的远端跟踪引用，可能未刷新；`ls-remote` 返回服务器当前 ref。分别记录 SHA，不能把跟踪引用当成服务器现状。
- 核对其他 worktree 是否持有该分支，以及是否存在未提交修改或正在进行的 merge；不强制 checkout，不操作其他工作区的内容。
- 远端查询失败时明确报告未知；本地与远端污染范围分别判断，不推送污染分支作为备份。

**完成条件：**本地 ref、远端 ref、跟踪引用及关联 worktree 状态已区分，未知项已列明。

## 2. 验证候选同步点

```bash
git log --first-parent --oneline czy-all
git show --format=fuller --diff-merges=separate --patch --no-ext-diff <candidate-sha>
git show --no-patch --pretty=%P <candidate-sha>
```

每个候选须读取完整 patch；仅凭提交名或 parent 数量不足以确认纯同步。按以下类别确认：

- **fast-forward 同步点：**候选是上游历史中的 commit，`git merge-base --is-ancestor <candidate-sha> caozhiyuan/dev` 返回 `0`。
- **纯同步 merge commit：**恰有两个 parent，第一 parent 是已确认纯净的缓冲区历史，第二 parent 是对应上游同步点。检查分别相对双亲的完整 patch，并用 `git merge-tree --write-tree <parent1> <parent2>` 重建合并 tree，与 `git rev-parse <candidate-sha>^{tree}` 比较。内容冲突、tree 不一致或双亲来源无法确认时，不能认定候选纯净。

核对 `<candidate-sha>..czy-all` 的完整提交和 patch，区分正常上游同步内容与本地编辑，列出全部污染内容。找不到可确认的同步点时保留现场并报告，不能选择“看起来像同步”的 merge commit。

**完成条件：**候选 SHA、上游来源、完整 patch 和 merge tree 证据足以确认纯净；否则停止候选选择并说明缺失证据。

## 3. 新增备份引用并停止

取得备份授权后，为当前本地分支创建唯一名称：

```bash
git branch backup/czy-all-polluted-$(date +%Y%m%d-%H%M%S) czy-all
```

此命令新增本地备份 ref，不改现有分支与工作树；只保存已提交的本地历史，不包含其他 worktree 的未提交修改，也不保证覆盖服务器上不同的 head。远端独有污染或未提交内容需要其他保护方式时，报告范围并等待对应授权，不自行 fetch 到替换引用或修改工作区。

向用户报告：本地与服务器 SHA、远端跟踪引用状态、关联 worktree、干净候选及证据、污染提交与夹带编辑、备份名称和保护范围。等待用户决定后续处理，不执行分支回退、历史重写或强制推送。

**完成条件：**已授权的备份 ref 已创建，所有受影响历史与未提交内容的保护范围说明清楚，现有分支和代码保持原状。
