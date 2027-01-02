# Repository Guidelines

## 项目概览

GitHub Copilot / 多 provider API 反向代理，使用 Hono + Bun/TypeScript，提供 OpenAI Chat Completions / Responses、Anthropic Messages、Google Gemini、Decisions / SystemOne、Images、Videos、Alpha Search 兼容端点。Electron 与 Web Console 共用 UI；独立 multi-instance sticky-router 负责多网关调度。

- `packages/remote/`：独立 Codex Remote CLI 与浏览器 UI workspace，具备独立构建、测试与类型检查，不打包进网关或桌面端发行物。

Copilot 按 token 使用 AI Credits 计费；`X-Initiator: agent` 不免扣费。`-F` / `--force-agent` 是退役空操作，仅告警，不改变请求行为；决策见 `docs/adr/0001-retire-smart-agent-under-ai-credits.md`。

## 架构与数据流

```text
src/main.ts
├─ mcp → 独立 fast path，不加载网关
└─ src/start.ts → src/server.ts → src/routes/*（HTTP、中间件、输出）
   ├─ 生成 → src/services/execution/*（独立于 Hono）
   │  ├─ src/services/routing/*：dispatch / plan / translate-request
   │  │  └─ src/protocols/*：按需转换
   │  └─ src/services/{copilot,providers,codex,xai}/* → 上游
   └─ Decisions / 媒体 / 搜索 → 对应 service → 上游
src/services/telemetry/*：观测旁路
```

- routing 绑定目标模型与配置，protocols 只转换协议。按模型能力选择原生或跨协议路径，响应转换后由 HTTP 层输出；各请求不必经过每层。
- `-M` 原生 Claude 路径的上游兼容逻辑在 `src/services/copilot/messages-compat.ts` 与 `create-messages.ts`。
- Chat、Responses、Models 及决策/媒体/搜索端点双注册于 `/` 与 `/v1/`；Anthropic 为 `/v1/messages`，Google 为 `/v1beta/models`。新增端点核对 `src/server.ts`。
- Decisions 使用 `agent-host` GitHub token，按模型自动与 SystemOne 互转；原生 `/v1/systemone` 使用 Copilot token，身份不可混用。
- `/console` 是 Web Console；`/console/usage` 复用共享 UI 的只读用量页。公开页面不授予 `/admin` 写权限。
- `packages/runtime/src/state.ts` 保存进程状态；`src/services/copilot/runtime.ts` 管理请求/账号级 runtime。凭据、模型与缓存跟随请求账号，不以进程身份覆盖。
- 网关 JS、Desktop 与普通 native 发行物使用 `copilot-api-single-node` 条件，启动拒绝生产 PostgreSQL/Redis 设置及共享 OAuth。共享后端须用 `-native-cluster` 镜像或 `bun run build:native:cluster`；源码检出保留 PostgreSQL + Redis 能力。依赖边界由 `tests/architecture-boundaries.test.ts` 守卫。

## 关键目录与按需指针（Context Pointers）

按任务条件加载对应入口，再跟随其指针。

| 任务条件 | 入口 |
| --- | --- |
| 修改 CLI、启动或全局 HTTP 绑定 | `src/AGENTS.md` |
| 修改认证中间件、用量存储、日志或响应头 | `src/lib/AGENTS.md` |
| 修改纯请求/响应转换 | `src/protocols/` |
| 修改 Messages/Responses 执行流程 | `src/services/execution/` |
| 修改模型目标、能力选路或转换参数 | `src/services/routing/` |
| 修改 Anthropic HTTP/SSE 或 count_tokens | `src/routes/messages/AGENTS.md` |
| 修改 OpenAI Chat HTTP/SSE | `src/routes/chat-completions/AGENTS.md` |
| 修改 Responses HTTP/SSE 或续传 | `src/routes/responses/AGENTS.md` |
| 修改客户端模型发现 | `src/routes/models/AGENTS.md` |
| 修改 provider-scoped HTTP 端点 | `src/routes/provider/AGENTS.md` |
| 修改 service 组织或集成入口 | `src/services/AGENTS.md` |
| 修改 Copilot 请求或兼容重试 | `src/services/copilot/AGENTS.md` |
| 修改第三方 provider 发送 | `src/services/providers/AGENTS.md` |
| 修改 Telemetry | `src/services/telemetry/AGENTS.md` |
| 修改跨端共享配置或类型 | `packages/core/` |
| 修改 PostgreSQL/Redis adapter | `packages/cluster/` |
| 修改共享配置、HTTP 或账号 lifecycle | `packages/runtime/` |
| 修改独立 Codex Remote CLI 或浏览器 UI | `packages/remote/` |
| 修改 GitHub 登录或 token exchange | `packages/runtime/src/auth/github/AGENTS.md` |
| 修改 Electron、Web Console 或共享 UI | `desktop/AGENTS.md` |
| 修改 Astro 官网 | `website/` |
| 修改 sticky-router 或 dashboard | `router/AGENTS.md` |
| 编写网关测试 | `tests/AGENTS.md` |
| 编写 Router 测试 | `tests/router/AGENTS.md` |
| 修改 Claude Code agent-inject/tool-search | `plugin/claude/AGENTS.md` |
| 操作共享配置、OAuth 或数据库迁移 | `scripts/cluster-postgres/` |
| 发布规格或本地工单 | `docs/agents/issue-tracker.md` |
| 选择工单状态 | `docs/agents/triage-labels.md` |
| 命名领域概念或记录设计决定 | `docs/agents/domain.md` |
| 审查本地 draft、HTML 或 lint 结论 | `.opencode/memory/preferences.md` |

## 开发命令与门禁时机

命令定义以根目录及各 workspace 的 `package.json` 为真相源。`build:web` 构建 Web Console，`build:website` 构建 Astro 官网。

- Remote：`bun run test:remote` / `bun run typecheck:remote` / `bun run build:remote` 分别执行独立 Remote workspace 的测试、类型检查与构建。
- WIP：运行功能及调用方的目标测试，使用 `bun run test tests/<file>.test.ts` 或 `bun run test:changed`。动态读文件或启动子进程的测试必须显式传入消费者测试路径；再按改动运行对应类型检查与 lint。
- 临时验证脚本：使用 `bun run test:isolated-env <script.ts>`，避免访问日常应用目录或生产服务。
- 正式代码提交/合并：最后一次代码修改后运行 `bun run check:all`。它依次执行 `lint:all --fix`、`build`、`build:desktop`、`test:full`、`typecheck:all`、`lint:all`；首步可修改工作树。检查全部通过才提交/合并；禁止用 `--no-verify` 绕过 hooks。
- 纯文档修改：核对路径、命令与 diff，无需应用测试。

## 代码惯例与常见模式

语法、格式及 AsyncLocalStorage 捕获检查见 `eslint.config.js`、`eslint.base.mjs`、`tsconfig.json`。

- 延用同边界的 test seam：模块级 `*Dependencies` 对象或参数注入；测试结束恢复依赖、共享状态和后台任务。
- 流式正常结束、异常、客户端取消及提前中断均须释放 reader、连接、timer 等资源。生成结束不等于传输结束：普通 `/v1/messages` Chat 流排空上游后才发终态；`renderStream` 桥接允许普通完成时关闭客户端并在后台排空晚到用量。保持工具参数与 ID、尾随 usage 和错误语义。
- 在进入流/延迟回调前捕获请求上下文；中间件包装须保留 `RequestContext.deferRateLimitRelease`，让限流 lease 跟随响应消费结束释放。
- 上游兼容补丁放在 `src/services/copilot/*`，HTTP handler 负责绑定与输出。Telemetry 不阻塞请求；账本准入与 spending quota 不可套用该策略，状态不可用时须 fail-closed。
- 新增日志使用 `consola` 或既有 logger。严禁提交 token、secret 或本地凭据；修改 `src/lib/auth/`、`src/auth.ts`、`packages/runtime/src/auth/github/` 时从严审查账号隔离、刷新与权限。
- 使用 Conventional Commit。PR 提供变更摘要、关联 issue 和已执行检查证据；UI 修改附截图，覆盖受影响主题与语言。

## 重要文件

| 权威入口 | 用途 |
|---|---|
| `src/main.ts`、`src/start.ts`、`src/server.ts` | CLI fast path、启动与路由挂载 |
| `packages/runtime/src/state.ts` | 进程状态定义 |
| `packages/core/src/types/` | 共享配置、OAuth、用量与模型类型 |
| `src/lib/types/` | HTTP 协议 wire types |
| `tests/setup.ts` | 测试隔离前置检查 |
| `tests/architecture-boundaries.test.ts` | 包与层间依赖检查 |
| `tests/router/state.test.ts` | 业务路由统计分类 |
| `eslint.config.js` | 网关自动代码检查 |
| `bump.config.ts` | 发布版本与 workspace lock 同步 |
| `docs/local-features.md` | 本地能力与上游接入指针 |

## 运行时与工具选型

- Bun 是主运行时与包管理器；版本要求查 `package.json` 与 `.github/actions/setup-workspace`。
- 类型检查分轨：根目录与 `desktop/` 使用 TS6 `tsc`；三个 `packages/*` 使用 `bun check`（TS7 native）；`website/` 使用 Astro 所需的 TS 5.9。
- `plugin/` 不由根 ESLint 覆盖；Redis 限流 adapter 仅支持 Bun 网关 runtime，不能用于 Node/Electron main。
- 调试真实 Copilot 上游先读 `.agents/skills/copilot-backend-tester/SKILL.md`；执行真实计费推理前须获授权。

## 测试与 QA

- 所有测试经 `bun run test:isolated-env` 执行；`test`、`test:changed`、`test:full` 与 workspace test 入口复用它。`tests/setup.ts` 拒绝裸 `bun test`；隔离入口清除继承的生产 PostgreSQL、Redis、配置加密密钥及共享 OAuth 环境变量，保留 `COPILOT_API_TEST_*` 测试服务设置。
- 变更代码覆盖率目标 ≥85%，属于人工检查项，非 CI 自动门禁；使用 `bun run test:isolated-env test --isolate --coverage <files>` 测量。
- PostgreSQL/Redis 集成分支使用可销毁的 `COPILOT_API_TEST_*` 服务；本地缺少服务时跳过不代表集成验收通过。`.github/workflows/shared-routing-state.yml`、`redis-rate-limits.yml`、`shared-config.yml` 提供真实服务验收：PostgreSQL 17；前两份使用 Redis 7.4，shared-config 使用 `redis:7`。
- 新增业务路由由 `tests/router/state.test.ts` 守卫统计分类。
