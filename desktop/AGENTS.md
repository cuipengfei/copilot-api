# Desktop 与 Web Console 指南

本文件补充根 `AGENTS.md`。

## 进程与状态

- `shared/` 是 browser-safe 共用层，可使用 `@copilot-api/core/*`，不依赖 Node、runtime 或 host。具体模块边界由 `tests/architecture-boundaries.test.ts` 维护。
- 改 IPC 时同步 main handler、`electron/preload.ts` 和 `shared/types/ipc.ts`；普通 handler 由 `electron/ipc-handlers.ts` 注册，`update:*` 位于 `electron/main.ts`。事件订阅返回取消函数，窗口或组件销毁时清理 listener。
- 设置使用 `runSettingsTransaction`；应用或持久化失败时尝试 rollback 并返回原始错误。配置经 `saveAndRefreshConfig` 保存后刷新；刷新失败不等于保存失败。`saveCredentialsAndRefresh` 在凭据已保存后将刷新失败记为 warning，完成登录流程。修改这些流程先读 `electron/config-refresh.ts` 与 `electron/ipc-handlers.ts`。
- 保留 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；`contextBridge` 仅暴露必要能力，main 校验 IPC 输入。代理/TLS 行为沿用 `electron-proxy.ts` 与 `bindElectronFetch`。

## 共用 UI 的权限与费用

- `src/` 同时服务 Electron 与 Web Console，包含 `/console/usage` 只读页；能力由 `src/lib/runtime-mode.ts` 区分。修改共用组件时，同时检查 `src/pages/UsageConsole.tsx` 与管理入口，不以组件复用为理由扩大权限。
- `UsageConsole` 使用传入的只读 API adapter，不读取全局 admin adapter，不触发 admin bootstrap。API key 仅由该入口的 sessionStorage 管理；保留请求的 `no-store` 与禁止 redirect 行为，以及服务端 isolation header 对数据范围的限制。
- isolated key 不展示 subscription usage。只读模式仍可通过专用只读依赖展示受限 trace，不把 `readOnly` 简化为全部 trace 禁用，也不绕过传入的权限依赖。
- AIU 与通用 currency nanos 的换算口径不同，不能混算；缺失数据不等于零费用。费用展示复用 `src/lib/token-usage-format.ts` 的对应 helper，不在组件内另写换算公式。

## 构建与平台

- Desktop gateway 使用 `build:server` 对应的根 `build:desktop`，保留 `copilot-api-single-node` 条件，不用普通 gateway 构建替代。
- `electron-vite dev` 启动开发服务，`electron-vite build` 的 Electron 应用输出为 `out/`；Web renderer 输出根 `dist/web` 并服务 `/console/`；打包需同时包含 gateway 与 Web 资源。修改资源路径时检查开发环境的根 `dist/main.js` 与打包后的 `process.resourcesPath/server/main.js`。
- `koffi` 在 `electron/windows-environment.ts` 延迟加载，原生模块保持 unpacked；不要让不支持的平台在模块导入时加载它。
- `desktop/eslint.config.mjs` 复用根 `eslint.base.mjs`。lint 脚本包含 `eslint .`，追加文件参数不会缩小扫描范围。

## UI 与完成标准

- 修改主题与文案时使用 `src/index.css` 的 semantic tokens，保持 `shared/locales/en.ts` 与 `zh.ts` 对应；renderer 使用 `useLanguage().t`，main 使用 `tMain`。
- React 用例复用 `tests/helpers/dom.ts` 的 `createTestDom()`，注入 `window.electronAPI`，交互放入 `act(...)`，并在 `afterEach` 清理 DOM 与订阅、恢复原 `electronAPI`。隔离测试入口可用根目录的 `bun run --cwd desktop test`；指定用例时使用 `bun run test desktop/tests/web-console-ui.test.ts`，隔离护栏见 `tests/AGENTS.md`。

完成标准：受影响用例通过；IPC/settings 失败与凭据刷新 warning 保留各自语义，UI 权限、主题与语言符合上述要求。构建或打包变更需确认开发与 packaged 资源均可加载。
