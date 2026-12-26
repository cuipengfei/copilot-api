# 从运行中网关采集

直接窗口捕获不可用时，使用运行版本的 renderer 和该实例的只读数据。隔离窗口不写入生产设置，交付时注明捕获方式。

## 确认实例与配置来源

- 将 Desktop 进程、其启动的网关 PID 与监听端口对应；`lastPort` 仅作候选，必须与当前 listener 一致，避免读取另一实例。
- 设置读取与有效 API home 的解析分别以 `desktop/electron/settings-store.ts`、`desktop/electron/settings-env.ts` 和 `packages/runtime/src/storage/paths.ts` 为准。
- 单机 preview 直接读取有效目录的 JSON；避免调用会持久化 migration 的 `readEditableConfigFromDisk`。集群模式从正在运行的共享后端或其只读接口取数，共享数据不可用时不能用默认本地 JSON 代替。
- 从运行的 executable、bundle 或开发构建确定版本，使用对应 `app.asar` 或构建目录中的 renderer/preload；不能取另一个版本的文件。

完成标准：网关身份、配置来源与 renderer 版本一致。

## 只读数据源

请求仅发往已确认的本地网关。凭据留在内存，携带认证的请求禁用 redirect；admin 请求按 Desktop IPC 使用 `auth.adminApiKey` 的 `x-api-key`，models 请求使用有权限的有效 client key。权限不足或读取失败时保留缺失状态，不伪造数据。

| 页面 | 数据来源与条件 |
| --- | --- |
| Dashboard | 当前 listener、`GET /models`、选定 period 的用量、provider 配置与 `GET /admin/diagnostics`；diagnostics 用于单机/集群及隔离状态。 |
| Token usage | `GET /admin/token-usage`、`/daily`、`/events`、`/sessions`；保留 period、API key、上游凭据筛选及分页。 |
| Request Trace | `desktop/electron/ipc/server-usage.ts` 的 `server:fetch-request-traces`；路径和筛选由 `desktop/shared/token-usage-filters.ts` 的 `tracePath` 定义。Trace 可能包含请求内容，传入 renderer 前脱敏。 |
| Subscriptions | `GET /admin/usage/:provider`，与 `server:fetch-subscription-usage` 一致；只读 Web 页面在用量隔离模式隐藏此页。 |
| API Keys | 使用 runtime 的 `normalizeApiKeyRecords` 处理有效配置，并按 ID 关联 `GET /admin/api-keys/usage`；保留隔离设置、权限、额度与当前分页，不把一页当作全集。 |
| Providers | 使用当前配置的 `getProviderManagementConfig` 与 Desktop 的 `getDesktopProviderManagementConfig`；模型选项由已有 catalog 与 `buildProviderModelOptions` 提供。 |
| Client integrations | `desktop/electron/client-integrations.ts` 的只读 `getState`、`getModels`；地址来自当前网关，客户端数据目录按 `desktop/electron/ipc/clients-media.ts` 解析。 |
| Advanced configuration、Server runtime、Create | 有效配置、Desktop 设置与运行版本；Create 没有当前表单状态时使用默认表单。 |

Logs 和其他页面按运行版本的 preload/IPC 取得数据。`/console/usage` 使用页面自身的只读入口，不能把 Desktop tab 截图标作 Web 页面。

完成标准：每个页面都能说明数据来源、权限、筛选与缺失状态。

## 隔离渲染

1. 将匹配版本的 `out/renderer` 与 `out/preload/index.js` 放入临时目录，创建独立 Electron `BrowserWindow` 与临时 user data。按目标图片设置 content size 与 scale；需要后台捕获时可使用 `offscreen: true` 和 `backgroundThrottling: false`。
2. 按 `desktop/electron/preload.ts` 与 `desktop/shared/types/ipc.ts` 提供只读 IPC response。仅传页面需要的数据；在进入 renderer 前遮住完整密钥，并移除无关的私人路径、账号、session/request/trace 标识与内容。
3. 打开目标 tab，等待预期数据、字体及布局就绪，再用 `webContents.capturePage()` 保存 PNG。配置冲突仅由隔离 IPC 针对 disposable draft 返回，不调用生产写入接口。
4. 按主 Skill 的图片验收标准检查画面后替换目标 PNG。说明隔离渲染、模拟冲突与不可恢复的数据；临时目录和快照不进入 Git。

完成标准：图片与采集状态一致，全部秘密已遮住，生产配置没有修改。
