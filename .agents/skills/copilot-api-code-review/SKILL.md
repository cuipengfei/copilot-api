---
name: copilot-api-code-review
description: Use when reviewing copilot-api PRs, commits, or working-tree changes.
---

# copilot-api 代码审查

确认 baseline，检查完整调用链，用可达场景证明影响，再输出固定格式。审查本身不授权修改代码或 PR 正文。

## 1. 确认范围与 baseline

采用用户指定的比较范围；否则按下表选择，在 `Context Checked` 记录 revision、范围与理由。

| 请求 | baseline |
|---|---|
| 未合并 PR | 实际目标分支与 PR head 的 merge-base；影响判断时同时检查目标分支当前行为 |
| 已合并 PR | 集成前后目标分支；merge commit 比较 `<merge>^1` 与 `<merge>`，squash/rebase 比较最终提交范围与其前一个目标提交 |
| 单个 commit | parent；merge commit 用第一 parent，首次提交用 empty tree |
| 已提交分支、未指定目标 | 已确认的开发起点 |
| 工作树 | `HEAD`，包含 staged、unstaged 与相关 untracked 内容；无提交时用 empty tree |

工作树审查读取 `git status --short --untracked-files=all`、未暂存与已暂存 diff、相关 untracked 文件；提交审查读取选定范围。baseline 无法确认时记录限制，不能宣称回归；明确验收条件的失败仍可依据独立证据判断。

**完成条件：**比较对象和所含改动明确，相关工作树内容无遗漏，baseline 已确认或限制已记录。

## 2. 检查调用链与证据

每个 hunk 读取所在完整函数、class 或模块，沿真实入口检查相关调用方、被调用方、测试、配置、schema 与迁移。导出符号或接口变化有 LSP 时用 definitions/references；缺少可选文档不阻塞审查。

每项 counted finding 必须具备：

1. **证据**：已读取的代码、测试、配置或已核实的依赖行为。
2. **可达场景**：入口、输入、状态与触发条件；重试、并发、乱序和部分失败须证明必要时序，不能只依赖测试直接调用或强制错误。
3. **影响链**：变更如何引入问题、扩大影响或违反明确验收条件。回归须在等价条件下比较 baseline；未改 helper 可作为定位点，但须说明哪个新调用方、输入或配置产生影响。
4. **具体修复**：解决已证明的问题，不扩展为无依据的改造。

第三方 runtime、CLI 或上游 API 行为须由安装代码、官方资料、测试或已检查的项目用法支持。读取或命令失败、未查明前提写入 `Context Checked`、`Test Notes` 或 `Release Risk`，不能计为已验证问题。允许零 findings。

**完成条件：**每项 finding 的证据、可达场景、影响链和修复齐全；其余疑问与建议分开记录。

## 3. 按变更领域读取

仅触发相关行，沿指针覆盖跨文件行为；自动检查已强制的语法和导入规则交由现有工具，不复制规则清单。

| 变更条件 | 读取指针 | 必须判断的行为 |
|---|---|---|
| 协议转换、模型选路或执行入口变化 | `src/lib/types/`、`src/protocols/`、`src/services/routing/`、`src/services/execution/`、相关 routes 与 `src/services/upstream-failover.ts` | HTTP wire types 来自 `src/lib/types/`，覆盖 OpenAI Chat/Responses、Anthropic、Google、Decisions；检查请求与响应、流式与非流式、HTTP/WebSocket、fallback 与重试预算。核对请求尝试中的 `prepareUpstreamAttempt()`，其模型授权不依赖 plugin observer |
| 共享配置、账户或计费类型变化 | `packages/core/src/types/`、`packages/runtime/src/config/`、`packages/runtime/src/auth/`、`src/lib/storage/sqlite.ts` | core 提供 config、OAuth、API Key、usage、pricing、models 共享类型；核对已有安装的读取、默认值、迁移与跨 workspace 调用方，不把共享类型当成 HTTP wire types |
| 认证、权限或凭据持久化变化 | `src/auth.ts`、`src/lib/auth/`、`packages/runtime/src/auth/`、相关 routes | 核对身份与账户选择、刷新和过期、权限检查、原子保存；日志、错误、telemetry、客户端与配置不能暴露 token、凭据或 PII |
| PG/Redis 存储、共享状态或限流变化 | `packages/cluster/`、`src/lib/auth/api-key-policy.ts`、`src/lib/token-usage/`、对应 PG/Redis 测试与工作流 | 核对迁移和历史导入保留账目、幂等与去重、配置快照和缓存失效、跨进程状态及重放结算；ledger、quota 或共享存储不可用时，计费准入不能放行 |
| request context 或延迟异步生命周期变化 | `packages/runtime/src/http/request-context-store.ts`、创建流的执行入口及间接 helper | 按当前 `RequestContext` 核对 `sessionAffinity`、`rootSessionId`、`parentSessionId`、`traceId`、`copilotRuntime`、`rateLimitLease`、`deferRateLimitRelease`；检查包装和间接回调保留所需快照、账户与租约，不能以语法检查代替生命周期判断 |
| Request Trace、诊断或用量观察变化 | `src/lib/http/request-trace.ts`、`src/lib/http/request-context.ts`、`src/lib/token-usage/`、`src/routes/token-usage/read-only-trace.ts`、`tests/request-traces.test.ts` | 核对每次 attempt 的实际模型、账户、耗时与失败归属；凭据、prompt 和响应正文不进入诊断导出。只读视图与 API Key 之间保持隔离，不泄露内部模型或账户信息 |
| 图片流、Response wrapper 或限流释放变化 | `src/lib/token-usage/images.ts`、`src/lib/auth/api-key-policy.ts`、`src/lib/http/proxy-response.ts`、`tests/images-usage.test.ts` | `deferRateLimitRelease` 穿透上下文与响应包装，lease 延续至流结束、取消或失败；核对标记清除、usage 结算与错误响应，避免 wrapper 导致提前释放 |
| Decisions 或 SystemOne 入口变化 | `src/lib/types/decisions.ts`、`src/protocols/decisions/systemone.ts`、`src/services/copilot/create-decisions.ts`、`src/services/copilot/agent-host.ts`、`src/services/copilot/create-systemone.ts`、`tests/decisions.test.ts` | 统一 Decisions 及其 SystemOne 转换分支用 GitHub token 与 agent-host headers；独立 `/systemone` 用 Copilot token。分别核对非流式输入输出、认证与实际目标模型，不合并为同一认证分支 |
| 普通 `/v1/messages` Chat 流或 `renderStream` 桥接变化 | `src/routes/messages/api-flows.ts`、`src/services/execution/messages.ts`、`tests/messages-api-flows.test.ts`、`tests/copilot-stream-cleanup.test.ts` | 普通 Chat 流等待上游 drain，保留 finish 之后的错误和 usage；`renderStream` 桥接可在普通 stop 时结束客户端 SSE，后台继续 drain。分别检查终态、断连、失败和 usage recorder，不把一种结束时序套给另一种 |
| 公共 HTTP、proxy/TLS 或 timeout 变化 | `src/services/upstream-http.ts`、`src/lib/http/timeout-dispatcher.ts`、`src/lib/http/proxy.ts`、`src/lib/http/tls.ts`、`packages/runtime/src/http/electron-fetch.ts`、`tests/upstream-http-lifecycle.test.ts` | 公共 HTTP 层负责 headers timeout、流 inactivity timeout、取消、reader 与 listener 清理；核对 dispatcher 配合、错误和 abort 原因传播、响应 headers、企业代理及 `NODE_USE_SYSTEM_CA` 行为 |
| Web Console、共享 UI 或 website 变化 | `desktop/src/`、`desktop/src/pages/UsageConsole.tsx`、`src/routes/console/route.ts`、`website/`、相关测试 | gateway Web UI 经 `build:web` 使用 Desktop 共享 UI；`/console/usage` 为只读用量入口。核对 Desktop 与浏览器权限差异、只读视图及敏感数据隔离，不把管理能力暴露给只读页面 |
| 单节点/集群构建、发布或 workspace 依赖变化 | `packages/cluster/src/single-node.ts`、`scripts/check-cluster-bundle.ts`、构建配置、`.github/workflows/ci.yml` | 核对单节点产物不携带集群依赖，集群产物保留其功能；共享 core/runtime 变更同时影响 gateway、Desktop 与 website。验证运行入口和最终产物，不只检查源码 import |

**完成条件：**所有触发领域及其消费者均已覆盖，未覆盖分支已写入限制。

## 4. 验证与严重性

按任务授权选择检查；文档变更核对引用，代码变更运行受影响测试。正式集成 gate 为 `bun run check:all`，覆盖 packages 与 website；其首步 `--fix` 可修改工作树，记录修改并重新审查受影响内容。测试与临时 HTTP 脚本通过 `bun run test:isolated-env`，不连接用户真实数据库。

需要 PG/Redis 的变更按目标 SHA 核对 `Shared routing state`、`Shared config integration`、`Redis rate-limit integration` 等适用工作流；本地隔离检查跳过的外部库用例不能代替远端验收。区分成功、失败、跳过、取消、运行中与未触发。

现有人工验收要求修改的可执行代码覆盖率至少 85%；使用隔离 coverage 检查，在 `Test Notes` 记录结果或未测限制，不能把 CI 成功当成该比例已确认。记录实际命令与结果，不把已阅读测试写成已运行测试，也不把未运行检查写成失败。

| 等级 | 已验证影响 |
|---|---|
| `CRITICAL` | 服务不可用、凭据泄露、数据丢失，或认证、选路、转换、流式等核心流程中断 |
| `HIGH_PRIORITY` | 对用户或运维有显著影响的缺陷、接口规范破坏，或已确认未满足明确验收条件 |
| `SUGGESTION` | 本次变更内已验证、影响较小的问题 |

未改行为的改进、尚需核实触发条件的风险放在可选 `Suggestions`，说明已观察行为、条件、下一步和未确认前提，不计入 findings。

**完成条件：**验证状态有证据与限制，counted findings 的严重性只按已证明影响确定。

## 5. 固定审查输出

审查输出使用英文，与 `.github/PULL_REQUEST_TEMPLATE.md` 一致。按顺序包含：

- **Summary**：变更意图与结论。
- **Context Checked**：比较范围、baseline 与理由、已读证据及重要限制。
- **CHANGESET_SUMMARY**：说明改了什么、为什么，约 100 words 以内。
- **CODE_REVIEW_SUMMARY**：完整使用下方结构化块。
- **Suggestions**：有可操作建议时放在结构化块之后。
- **Test Notes**：实际运行结果、已检查测试、修改代码覆盖率及验证限制。
- **Release Risk**：`low`、`med` 或 `high`，附证据与未确认事项。

`CODE_REVIEW_SUMMARY` 格式：

```text
Review Decision: BLOCKING | NON_BLOCKING
Findings Total: <N> (CRITICAL=<n1>, HIGH_PRIORITY=<n2>, SUGGESTION=<n3>)

[CRITICAL]
1. reason=<reason>; location=<file>:<line>; fix=<action>; occurrences=<count>

[HIGH_PRIORITY]
1. reason=<reason>; location=<file>:<line>; fix=<action>; occurrences=<count>

[SUGGESTION]
1. reason=<reason>; location=<file>:<line>; fix=<action>; occurrences=<count>
```

- 始终按 `CRITICAL`、`HIGH_PRIORITY`、`SUGGESTION` 顺序输出全部 section；空 section 下一行写 `None`。
- `CRITICAL > 0` 或 `HIGH_PRIORITY > 0` 时为 `BLOCKING`，否则为 `NON_BLOCKING`；`Findings Total` 等于三个 section 的已验证问题数之和。
- `reason` 包含证据、触发条件和影响，回归包括 baseline 行为；`location` 指向最明确的文件与行；`fix` 是具体处理；`occurrences` 统计已核实的代码位置，单处为 `1`。
- 字段名、section 名和分隔格式保持原样，不新增字段。当前块使用 `Review Decision`；调用方若使用 `REVIEW_DECISION` 等机器标识符，保持其原名，不与本块字段互换。

PR 审查准备可放入模板 `Code Review` 的完整输出；只有用户明确授权后才修改 PR 正文，不删减结构化块或有内容的 `Suggestions`。

**完成条件：**输出字段、顺序、计数与 decision 一致，所有结论有证据或明确限制，PR 正文修改符合授权范围。
