---
name: desktop-promo-media
description: 生成或更新 Copilot API Social Preview PNG 与 Desktop 演示视频，用于发布展示；按素材类型选择导出流程并审核数据真实性和隐私。
---

# Desktop 展示素材

两类素材分别执行：Social Preview 从 SVG 导出；演示视频使用构建后的 Desktop renderer 在隔离窗口录制，不能称为原 Desktop 窗口 capture。

## Social Preview

仅导出 PNG 时不需要运行网关或构建 renderer，使用 workspace 的 Electron runtime。从仓库根目录执行：

```sh
bun run .agents/skills/desktop-promo-media/scripts/render-social-preview.mjs \
  --out /tmp/copilot-api-social-preview.png
```

默认源为 `docs/hero/copilot-api-hero.svg`，图片为 1280×640。需要其他源或尺寸时先读取脚本的 `parseSocialPreviewArgs`。

完成标准：打开 PNG，确认尺寸、framing 与文字清晰；展示的协议子集不能表述为产品全部协议。

## Desktop 演示视频

默认视频为约 30 秒、1280×720 的 MP4；实际时长以 recorder 输出的 durationSec 为准。

1. 确认网关 listener 与目标实例一致，renderer/preload 与目标版本一致。缺少构建产物时使用 `bun run --cwd desktop build`；录制需要可用的 `ffmpeg`，可通过 `--ffmpeg` 指定已有 binary。
2. **执行前读取下面的脚本边界。** 确认可接受配置读取的副作用、凭据请求与输出覆盖风险，再从仓库根目录执行：

```sh
bun run .agents/skills/desktop-promo-media/scripts/record-desktop-demo.mjs \
  --theme light \
  --lang en \
  --port 4141 \
  --out /tmp/copilot-api-demo.mp4
```

3. 录制后逐场景审核真实页面，包括 Dashboard、Client integrations、Token usage、Subscriptions、API Keys、Create 与结束画面。对照相同 period 的网关数据；caption 不作为 tab 切换或数据加载成功的证据。

完成标准：目标场景、统计周期和实际页面一致；读取失败或替代数据已说明，不能把脚本构造的成功标记当作实例健康证据。

## 当前脚本边界

- 两个脚本均没有安全的 `--help` 分支，未知参数不会阻止导出或录制；先读参数解析函数。输出会覆盖已有文件，使用明确的临时输出路径。
- collector 读取默认 state dir 的 `config.json`，不统一跟踪自定义 API home；provider helper 使用 runtime 的配置来源，可能与该 JSON 不同，并可能通过 `readEditableConfigFromDisk` 触发持久化 migration。不能承诺整个流程只读。
- HTTP 失败返回 `null`，collector 仍构造运行和认证成功状态。today summary/daily 缺失时使用 30-day 数据；today events/sessions 直接复用 30-day 数据。发布前核对页面 period，不能将这些画面称为当前日统计。
- 采集请求携带凭据且未禁用 redirect；目标 listener 与重定向安全无法确认时不要执行。若必须保证配置只读，改用[只读采集流程](../desktop-screenshots/references/live-gateway.md)，不运行该 collector。
- 自动脱敏仅覆盖部分密钥、home/用户名、事件与 session 标识；其他账号、邮箱、路径及 provider 数据仍可能出现。临时快照也按敏感数据处理。
- `--lang zh` 的中文 tab 文本匹配存在过期限制；找不到按钮时仍可能显示 caption。必须观察实际 tab 和页面，不能仅凭中文字幕确认切换成功。
- 录制字幕将协议数量写为 4，不能作为当前全部协议的数量；发布前修正该字幕，或明确其仅展示协议子集。

## 发布审核

- 对整段视频逐帧进行人工隐私审核，并逐场景检查加载结果。可用 `ffmpeg -ss <sec> -i <mp4> -frames:v 1 <frame.png>` 导出代表帧，但代表帧不能代替整段隐私审核。
- 密钥、认证 header 全部遮住，不保留前后缀；同时检查邮箱、账号、私人路径、请求内容与关联标识。缺失数据、失败场景或错误 caption 必须修正后再发布。
- 原始快照、临时 renderer、审核帧和大视频不进入 Git。视频上传到支持托管的平台，README 引用托管链接；Social Preview 在仓库设置中上传 PNG。

完成标准：素材没有秘密或误导状态，输出位于仓库外，发布描述明确隔离录制方式与已知限制。
