---
name: copilot-backend-tester
description: Use when probing Copilot upstream directly, comparing proxy and upstream responses, checking account usage, or probing Auto/Fusion model selection.
---

# Copilot 后端探测

只用于真实后端观察与对照；普通路由代码修改不触发此流程。`--proxy-url` 选择凭据来源和实例身份，脚本随后直连上游，不代表请求经本地代理转发。

## 1. 固定实例、身份与授权

默认选一个运行实例；多实例探测须有对应请求。先取得端口和 PID：

```bash
ss -tlnp
ps -eo pid,comm
```

需要启动参数时在本地读取，先脱敏再输出；移除 `-g`、`--github-token` 及其他凭据的值，不能直接展示带参数的 `ps` 输出。记录 UTC 时间、端口、PID、账户依据和 OAuth app，不假定默认端口或按 hostname 认定账户。

脚本凭据来源为匹配显式端口的进程 `-g/--github-token` → 脚本自身 `COPILOT_API_GITHUB_TOKEN` → credential 文件；不读取运行实例的完整环境。此选择不能还原 shared OAuth 或多账户请求的实际账户。身份不等价时记录限制，不自动换账户继续探测。

执行前确认请求类型与范围已授权，源码 prompt 可外发，输出和本地历史适合保存。variety 会发送真实源码；task 文件由 `src/services/copilot/auto-probe-source-prompts.ts` 的 `TASK_CONTEXT_FILES` 决定，片段由该文件的 `sampleHardSnippet()` 产生。

真实生成及 `--with-inference` 需要明确计费授权；选择请求和 session 是否免费也须有费用证据，不能自行认定。

**完成条件：**实例与身份来源明确，外发、保存和计费范围已确认；不等价或未知项已说明。

## 2. 按入口选择认证

| 入口 | 凭据与生产来源 |
|---|---|
| 普通 Chat、Messages、Responses、独立 `/systemone` | Copilot token；`packages/runtime/src/providers/api-config.ts` 与对应生成服务 |
| Auto `/auto`、Fusion `/model/fusion` 与 Standard `/auto` + `fusion: true` | Copilot token，model-access headers；`src/services/copilot/get-auto-selection.ts`、`src/services/copilot/get-fusion-selection.ts` |
| Claude Code Messages proxy | GitHub token；非 OpenCode OAuth 分支由 `prepareMessageProxyHeaders()` 构造，结合 `src/services/copilot/messages-compat.ts` |
| 统一 `/v1/decisions`，含 SystemOne 转换分支 | GitHub token，agent-host headers；`src/services/copilot/create-decisions.ts`、`src/services/copilot/agent-host.ts` |
| GitHub `/copilot_internal/user` usage API | GitHub token；`packages/runtime/src/auth/github/get-copilot-usage.ts` |

普通后端经 GitHub token exchange 取得 Copilot token；生产权威入口为 `packages/runtime/src/auth/github/get-copilot-token.ts`。后续 host 优先依据 exchange 的 `endpoints.api`，不调用本地 `/token`，不混用两种 token。脚本在 endpoint 缺失时可按账户预期使用 fallback，报告必须区分该预期与已观察路由。

**完成条件：**入口、token 类型、host 和 headers 对应；两个 SystemOne 入口与 Messages proxy 的认证差异已区分。

## 3. 选择探针与确认能力边界

脚本在 `.agents/skills/copilot-backend-tester/scripts/`，由 Bun 运行；参数、默认值与互斥条件读对应脚本 `--help`。

当前 Auto 模型观察：

```bash
bun .agents/skills/copilot-backend-tester/scripts/test-auto-select.mjs \
  --proxy-url http://localhost:<PORT> --variety
```

需要 Fusion 时另行运行并分别报告：

```bash
bun .agents/skills/copilot-backend-tester/scripts/test-fusion-select.mjs \
  --proxy-url http://localhost:<PORT> --plan-version both
```

单次直连生成使用 `test-messages.mjs` 或 `test-chat-completions.mjs`，模型取本次有效观察中的真实 ID，prompt 使用无敏感信息的最小输入，如 `Reply with exactly: hi`；两个脚本都有真实生成费用。`/v1/models` 可提供静态兼容层模型 ID，但不能作为 Auto/Fusion 本次可选结果。

需要历史重放、请求预算调整或折扣对照时，先读 [probe workflows](references/probe-workflows.md) 对应章节。

### 已知限制

- `copilot-auth.mjs` 用正则读取小写 `x-github-api-version` 的字符串字面值，无法解析生产 `githubHeaders()` 的 `USER_API_VERSION` 引用，不能保证 token exchange header 等价。脚本固定请求 `api.github.com`，enterprise credential 路径支持不代表 enterprise exchange 完整支持。
- 客户端版本通过 `getClientVersions()` 读取，但脚本 headers 是简化构造；`test-messages.mjs` 不带生产 `buildAnthropicBetaHeader()`，也不执行完整 Messages proxy 请求准备流程。最小直连结果仅反映直连路径，与完整生产链行为分开判断。
- `selection-variety.mjs` 最终 JSON 经 `sanitizeJson` 脱敏；`test-messages.mjs`、`test-chat-completions.mjs` 会打印请求正文，`printStream()` 原样输出 SSE、不脱敏。使用无敏感 prompt，流输出先进入受控本地文件，脱敏后再展示；不能把原始 SSE 写入对话或共享报告。
- tester 的 Fusion High 仅覆盖 `hydrafusion`，暂未覆盖 `hydrafusion-max`，后者可用性须另行核实。
- variety 的选择响应或带 session token 的生成响应为 `401/403` 时设置 `identity_halt` 并停止；初始 token exchange 失败按认证错误报告。单次 Auto 的多 tier 循环不具备同样的提前停止逻辑，不应在身份未确认时使用 `--tier all`；不能声称所有脚本已自动执行同一停止策略。

**完成条件：**执行分支、输出保护与脚本限制明确，命令结果按真实状态报告。

## 4. 解释证据与差异

先给结论，附 UTC、实例、身份来源、上游 host、条件与状态证据。报告限于本次有效响应：

- 普通 Auto、Fusion High、Fusion Standard 分开注明来源；保留 High 的完整有序 `steps`，包括重复模型和 role，不只取第一 step。
- 分开说明选择观察、历史观察、有效 pairing、生成接受、费用测量；`hydra_scores` 与 `discounted_costs` 属于选择阶段元数据，实际折扣须看账单明细。未观察到模型仅说明本次未命中，历史模型不计入本次覆盖。
- Copilot 费用按 token-based AI Credits 观察，证据为 `total_nano_aiu` 与 `token_details`；`premium_interactions` 等历史字段名不代表按次计费。
- 报告状态码、脱敏错误类别、已完成范围及停止原因。token、session token、完整 Authorization header、私密 prompt 和响应正文不得进入共享输出；脱敏工具不等于所有私密内容都已识别。

代理/上游对照须固定同一账户、真实模型、prompt、headers 意图和 request ID 形态，分别记录状态、headers 与 body 结构；流式另查终止事件和清理。日志按确切模型名、request ID 与错误检索，不替换为类似模型。

**完成条件：**每个结论有注明来源的观察，生成与费用证据不混同，失败与无法验证范围可见。

## 条件式源码指针

| 触发条件 | 读取来源 |
|---|---|
| 实例认证、配置或账户选择不一致 | `src/lib/auth/request-auth.ts`、`packages/runtime/src/config/index.ts`、`packages/runtime/src/storage/paths.ts` 与对应 runtime auth |
| Auto/Fusion 条件、session 或历史变化 | `src/services/copilot/auto-probe-prompts.ts`、`src/services/copilot/auto-session.ts`、`src/services/copilot/auto-probe-history.ts` |
| 源码外发内容与采样来源 | `src/services/copilot/auto-probe-source-prompts.ts` 的 `TASK_CONTEXT_FILES` 与 `sampleHardSnippet()` |
| 版本或 headers 对照 | `packages/runtime/src/config/client-versions.ts`、`src/services/get-vscode-version.ts`、`packages/runtime/src/providers/api-config.ts`、`packages/runtime/src/auth/github/get-copilot-token.ts`；按实际入口另读 Messages 或 agent-host headers |
| OpenCode 客户端错误 | 定向检查 `~/.local/share/opencode/log/` 与 `~/.local/share/opencode/opencode.db`；对照 `message.data` 的 `modelID`、`finish` 和 `part.data` 的 error，脱敏后构造最小后端请求 |
