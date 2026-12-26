---
name: desktop-screenshots
description: 更新运行中的 Copilot API Desktop 文档截图，或按需拍摄特定 tab、只读 Web Console 与 Request Trace 页面。
---

# Desktop 截图

使用运行中应用的构建、网关数据与设置。先读取目标 PNG 及其文档引用，确认画面范围；语言和主题保持当前设置，用户指定时再调整。

## 选择范围

默认 full refresh 覆盖 `docs/screenshots/` 中既定的 9 张 Desktop 截图，viewport 为 **1366×720**。保留文件名，避免影响文档引用。

| 页面 | 文件 |
| --- | --- |
| Dashboard | `desktop-dashboard.png` |
| Token usage | `desktop-token-usage.png` |
| Providers | `provider-management.png` |
| API Keys | `desktop-api-keys.png` |
| Client integrations | `desktop-client-integrations.png` |
| Create | `desktop-create.png` |
| Advanced configuration | `desktop-config-editor.png` |
| Advanced configuration conflict | `desktop-config-editor-conflict.png` |
| Settings、Startup、Server runtime | `desktop-server-runtime.png` |

以下范围按请求增加，不属于上述默认集合：

- 只读 `/console/usage` 的 usage、subscriptions、models 三页；用量隔离模式隐藏 subscriptions，保留该状态。
- 文档截图 `read-only-usage-trace.png`、`safeguard-request-trace.png`、`cluster-usage-isolation.png`、`codex-models.png`：按各自文档引用选择页面、筛选条件与 framing，不统一套用 Desktop 截图范围。
- Subscriptions、Logs 或其他指定 tab：先确认运行版本提供该页面及数据来源。

完成标准：每个请求的页面均有明确目标文件，原有文档链接继续指向对应画面。

## 采集

1. 确认 Desktop 窗口与网关属于同一实例，使用会话支持的窗口捕获工具；逐页等待数据及布局就绪。比较 Dashboard 与 Token usage 时使用相同 period。
2. API Keys 使用当前条目、状态、额度与到期时间；没有数据时拍摄真实 empty state。保存前遮住完整 secret，包括前后缀，并检查 Dashboard auth header、账号、邮箱、路径及请求标识。
3. 无法直接捕获窗口时，按[运行中网关采集](references/live-gateway.md)使用匹配构建与只读数据创建隔离 renderer。数据不可恢复时说明受影响页面，不能构造成功状态。
4. 配置冲突仅使用已有冲突，或在隔离 preview 中以当前配置为基线创建 disposable draft；生产配置保持不变。Create 没有当前 draft 时使用默认表单。

完成标准：画面对应当前数据；隔离 preview 与模拟的配置冲突已明确标注，未改动生产设置。

## 图片验收

打开每张修改后的 PNG，检查页面、crop、尺寸、可读性与完整脱敏；可见模型数量、用量和额度与同 period 的网关数据一致。交付时说明捕获方法、隔离 preview 及无法取得的数据。
