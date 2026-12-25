
# copilot-api AGENTS

GitHub Copilot API 反向代理，基于 **Hono**，对外暴露 OpenAI / Anthropic 兼容端点。

这是 Bun/TypeScript API 网关项目。OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 等协议契约位于 `packages/core/src/types/`；Node 侧共享运行时位于 `packages/runtime/src/`。网关测试位于 `tests/`，按对应功能命名。

## 全局规则

- 不要猜测；不确定时先验证，无法验证就明确说明。
- 默认中文回复。
- 收到明确任务或 skill 指令时直接执行；只有确实缺少关键上下文时才提问。
- 最小改动原则：新增或修改功能时，仅作满足当前需求的最小必要改动。
- 运行时代码优先查看 `src/` 与 `packages/runtime/src/`；协议与浏览器安全共享代码查看 `packages/core/src/`；测试优先查看 `tests/`；多实例调遣之器（Sticky Router）藏于 `router/`；提案流程查看 `openspec/`。
- `.vendor/`、`.sisyphus/`、`.debates/`、`history/`、`experiments/` 默认不是主运行时逻辑，除非任务明确涉及。

## 快速参考

```bash
bun run dev            # 开发服务器（watch，启用 system CA）
bun run start          # 生产 API 入口（启用 system CA）
bun run build          # 构建（tsdown + web 控制台）
bun run build:desktop  # 构建 desktop server bundle
bun run build:web      # 构建 web 控制台静态产物
bun run build:website  # 构建网站
bun run start:web      # 构建 web 控制台并启动生产服务
bun run test           # 隔离环境测试（临时应用目录、内存 SQLite、--isolate）
bun run test tests/foo.test.ts  # 隔离环境中的单文件测试
bun run test:packages  # 三个共享 workspace 包的隔离测试
bun run --cwd packages/cluster test  # 单个共享包的隔离测试
bun run test:changed   # 隔离环境中运行受未提交改动影响的测试；workspace 导入和 website 跨目录输入触发全量测试
bun run test:full      # 隔离环境中运行全量测试（tests、packages/*/tests、desktop/tests、plugin、website/tests）
bun run test:isolated-env <script.ts>  # 隔离环境运行验证脚本（内存 SQLite + 临时 HOME/缓存/应用目录/日志）
bun run test:isolated-env test --isolate --coverage <test-files>  # 隔离环境中测量变更代码覆盖率
bun run check:all      # 一键跑完下方全部必检项（含 desktop build、test:full 与 typecheck:all）
bun run lint:all --fix # Lint 并修复
bun run typecheck      # 类型检查
bun run typecheck:all  # 网关、workspace 包、桌面端与网站类型检查
bun run --cwd desktop test  # 桌面端隔离测试
bun run --cwd desktop build # 桌面端 Electron 构建
```

## 代码检查：WIP 与正式提交（MUST）

开发、调试和中间 WIP 提交期间，运行直接受影响功能及其调用方的相关测试（可用 `bun run test tests/<file>.test.ts` 或 `bun run test:changed`；涉及运行时读改动文件或子进程的测试须显式传入文件路径），并根据改动运行相应的类型检查或 lint。此阶段无需运行全量测试套件。

准备正式提交或合并包含代码的改动时，在最后一次代码修改后直接运行 `bun run check:all`，或按以下顺序运行并通过完整检查。

pre-commit hook 只跑 `lint-staged`（仅暂存文件的 lint）。安装项目 hooks 后，`pre-push` 会在推送前执行 `bun run check:all`，检查失败则终止推送；正式提交前仍须主动执行上面的完整检查。CI 覆盖相同检查项。

| 规则 | 执行方式 |
|:---|:---|
| 暂存代码格式与 lint | `simple-git-hooks` `pre-commit`（`lint-staged`） |
| 正式提交前全量检查 | 提交前主动执行 `bun run check:all` |
| 推送前与 CI 全量检查 | `simple-git-hooks` `pre-push`（`bun run check:all`）与 `.github/workflows/ci.yml` |
| 新增业务路由必须有统计归类 | `tests/router/state.test.ts` 核对实际注册路由及 `router/state.ts` 辅助路径判定 |

1. `bun run lint:all --fix` — 先修复格式或 lint；若改动文件，继续后续所有检查
2. `bun run build`（涉及桌面端或共享代码时一并运行 `bun run build:desktop`）
3. `bun run test:full`（全量隔离测试，覆盖 `tests`、`packages/core/tests`、`packages/cluster/tests`、`packages/runtime/tests`、`desktop/tests`、`plugin`、`website/tests`；不要只跑目标文件）
4. `bun run typecheck:all`
5. `bun run lint:all` — 确认修复后零 lint 错误

任何一步失败，必须修复后从受影响检查重新运行；**不要用 `--no-verify` 跳过**。目标测试可用于定位，但不能替代全量 `bun run test:full`。

补充要求：

- 测试文件以 `*.test.ts` 命名，放在 `tests/`、`packages/*/tests/`、`desktop/tests/` 或 `website/tests/`，与受影响的包对应。
- 所有测试入口均须通过 `bun run test:isolated-env`（`bun run test` / `bun run test:changed` / `bun run test:full`）；`tests/setup.ts` 会拒绝缺少隔离环境的裸测试调用。
- `test:isolated-env` 在启动测试前清除外部继承的生产 PostgreSQL、Redis、配置加密密钥和共享 OAuth 环境变量；`COPILOT_API_TEST_*` 服务设置仍可用，集成测试可在测试内显式设置对应的 `process.env.COPILOT_API_*` 值。
- 运行测试时可将 stdout/stderr 重定向到临时日志文件；汇报测试时只给结果摘要、相关失败与变更代码覆盖率，不要把完整测试输出整段贴进对话。
- 纯文档改动：核对引用的路径/命令并检查 diff 即可，无需运行应用测试。

## Commit 规范

- Conventional Commit 前缀：`feat:`、`fix:`、`chore:`、`refactor:` 等。
- subject 简短祈使句，如 `feat: support custom provider auth flow`。
- PR 须含清晰摘要、关联 issue、测试证据（`bun run test:full`、targeted `bun run test`、lint/typecheck）；desktop 或 UI 变更附截图。

## 安全

- 禁止提交 token、本地凭据、生成的 secret。
- 审查 auth、proxy、TLS、token refresh 变更时格外谨慎，尤其 `src/lib/`、`src/auth.ts`、`packages/runtime/src/auth/github/` 下的文件。

## 测试覆盖要求

变更代码应达到至少 85% 单元测试覆盖率；通过 `bun run test:isolated-env test --isolate --coverage <test-files>` 检查变更代码覆盖率，覆盖请求翻译、provider 行为、auth、config、流式边界等受影响模块。

常用启动标志：

- `-M`：Claude 模型走原生 `/v1/messages`
- `-F` / `--force-agent`：已废弃的空操作，仅打印一行警告
- `-a business`：指定账户类型
- `--manual`：手动审批每个请求
- `--proxy-env`：从环境变量读取代理配置

## 架构总览

- 主链路：`客户端兼容 API → OpenAI 中间格式（多数模型）→ GitHub Copilot API`
- 例外：`-M` 时，Claude 模型绕过中间格式，直接走 Copilot 原生 `/v1/messages`；该分支上游校验更严格。
- 路由通常双注册在 `/` 与 `/v1/`；新增公开端点时，先检查是否需要双前缀同时挂载。
- 共享运行时状态的唯一真相源是 `packages/runtime/src/state.ts`；不要复制平行状态缓存。
- 后端兼容补丁放 `src/services/copilot/*`；`handler.ts` 负责路由分发与翻译编排，不承载上游 workaround。

## 仓库布局

| 目录 | 职责 |
|:-----|:-----|
| `src/` | 网关 CLI、server 与 route 代码 |
| `src/lib/` | 网关编排与工具（auth、token metadata、SQLite） |
| `src/services/` | provider 集成（copilot、providers、telemetry） |
| `src/routes/` | HTTP 路由（messages、chat-completions、responses、models、provider 等） |
| `packages/core/` | 私有 `@copilot-api/core` workspace：浏览器安全的协议类型、配置验证与客户端预设 |
| `packages/cluster/` | 私有 Node/Bun PostgreSQL 与 Redis 适配器，导入 core 契约 |
| `packages/runtime/` | 私有 `@copilot-api/runtime` workspace：网关与 Electron main 共享的 config、auth/OAuth、catalog、storage、HTTP 与状态 |
| `tests/` | 测试，文件名与对应源模块同名 |
| `router/` | 多实例 sticky-router（调度、dashboard） |
| `desktop/src/` | Electron 与 Web Console 共享 UI，含只读 `/console/usage` 用量与 AIU 面板 |
| `desktop/` | Electron 桌面 workspace，自带 ESLint/TypeScript 配置；由根 bun.lock 管理并使用 isolated linking |
| `plugin/` | 插件脚本，**被根 ESLint 配置排除**（lint 不覆盖） |
| `docs/` | 文档与截图 |
| `website/` | Astro 网站与测试 |
| `openspec/` | proposal / delta spec 工作流 |
| `.vendor/` | 第三方 vendor（非主运行时逻辑） |

## 必须记住的跨目录约束

- 所有流式翻译都必须保证 `stream.close()` 能在清理路径中执行，通常通过 `try/finally` 保证。
- `finish_reason: "tool_calls"` 是中间态，不是终态；不要在这里清空工具调用累加器。
- 使用 `~` 别名导入 `src/` 下模块。
- 跨 workspace 通过 `@copilot-api/core/*`、`@copilot-api/cluster/*` 或 `@copilot-api/runtime/*` 导入；共享包内部使用相对路径，不依赖网关的 `~` 别名。
- core 须保持浏览器安全，不依赖仅限 Node 的 runtime 或 cluster；cluster 不得依赖 runtime 或网关，后端由宿主选择。
- 发行版仅在 `-native-cluster` Docker 镜像和显式构建的 `bun run build:native:cluster` 二进制中启用 cluster 共享后端；源码检出仍保留 cluster 支持，供开发和迁移工具使用。
- 默认使用 `consola` 或项目 logger helper；不要新增 `console.log` 风格日志。
- 调试 Copilot 后端时，使用 `copilot-backend-tester` skill，并带 `X-Initiator: agent`。

## 代码风格

- ES modules + strict TypeScript。
- `camelCase` 函数/变量，`PascalCase` 类型/类，`UPPER_SNAKE` 常量。
- 文件名语义化（如 `responses-stream-translation.ts`）。
- 避免 `any`；request/response/entity/DTO 字段须按真实源类型建模。
- 格式由 ESLint + Prettier 强制：**无分号**、双引号、尾逗号、`Array<T>` 而非 `T[]`。
- 函数参数多于两个时用 options 对象 + 解构。

## 目录导航

- `src/AGENTS.md` - 运行时代码总览：CLI、server、routes、services、shared state
- `src/lib/AGENTS.md` - `state.ts`、`config.ts`、`token.ts` 等共享基础设施约束
- `src/routes/messages/AGENTS.md` - Anthropic `/v1/messages`、native messages、streaming 约束
- `src/routes/chat-completions/AGENTS.md` - OpenAI chat completions 路由与 stream/non-stream 分支
- `src/routes/models/AGENTS.md` - `/v1/models` 过滤、排序与增强字段
- `src/routes/responses/AGENTS.md` - OpenAI Responses 路由、stream ID sync、tool 预处理
- `src/routes/provider/AGENTS.md` - `/:provider/v1/*` 代理路由、messages/models/count_tokens 分流
- `src/services/AGENTS.md` - service 根层边界与目录职责
- `src/services/copilot/AGENTS.md` - Copilot 上游调用、native messages 兼容、telemetry
- `packages/runtime/src/auth/github/AGENTS.md` - GitHub auth、device flow、Copilot token、usage
- `src/services/providers/AGENTS.md` - 多 provider 转发、header allowlist、response 清洗
- `src/services/telemetry/AGENTS.md` - telemetry envelope、identity、fire-and-forget
- `tests/AGENTS.md` - Bun 测试布局、mock 约定、fixtures、断言风格
- `tests/router/AGENTS.md` - 多实例调遣之器测试规约：fetch/time 注入与 sticky 之验证
- `router/AGENTS.md` - 多实例调遣之器之内里：session-sticky、least-loaded、dashboard、start.sh
- `plugin/claude/AGENTS.md` - Claude Code plugin / marketplace 与 `__SUBAGENT_MARKER__`
- `openspec/AGENTS.md` - proposal、delta spec、validate / archive 工作流
- `docs/agents/issue-tracker.md` - 发布规格、发布工单与查询阻塞关系（`.scratch/<feature-slug>/` 本地 Markdown 文件）
- `docs/agents/triage-labels.md` - 设置工单状态（默认状态名称）
- `docs/agents/domain.md` - 领域名称与设计决定（根目录单一领域文档结构）

## 任务入口建议

- 改 CLI 启动、flags、middleware、全局配置：先看 `src/AGENTS.md`
- 改 Claude / Messages / thinking / tool calling：先看 `src/routes/messages/AGENTS.md` 与 `src/services/copilot/AGENTS.md`
- 改 OpenAI chat / responses / models 兼容层：先看对应 `src/routes/*/AGENTS.md`
- 改多实例调遣或 dashboard：先看 `router/AGENTS.md`
- 改测试或补回归：先看 `tests/AGENTS.md`
- 做 proposal / spec / architecture 级变更：先看 `openspec/AGENTS.md`

## 近期高价值变更提示

- Claude `-M` 原生 messages 分支别有上游约束；相关兼容逻辑集中在 `src/services/copilot/create-messages.ts`。
- Provider-scoped 路由、Responses API、`/v1/models` 增强能力都已有现成实现；改动前先读对应目录 AGENTS。
- Responses 已支持三路分支（原生 / messages fallback / chat fallback）；双向翻译模块 `src/routes/responses/responses-from-messages.ts` 与 `responses-from-chat.ts` 含 monotonic `sequence_number` 与 output item 生命周期。
- Gemini 支持已完全移除（`src/routes/generate-content/`、`GEMINI.md`、`tests/generate-content/` 不再存在）；quota/rate-limit headers 收束为跨目录契约：`src/services/copilot/*` 附着 headers，`src/lib/response-headers.ts` 过滤转发，`src/routes/*` 最终回包。
