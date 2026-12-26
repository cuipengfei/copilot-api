# 视频 CLI 用例

以下命令从仓库根目录执行。其他工作目录应相对已加载的 `SKILL.md` 解析 `scripts/video_gen.mjs` 的绝对路径，再设置 `VIDEO_GEN`。

```bash
export VIDEO_GEN=".agents/skills/copilot-api-videogen/scripts/video_gen.mjs"
node "$VIDEO_GEN" --help
```

参数、默认值与枚举以脚本及 `--help` 为准。

## 单片生成

先预览请求，再发送生成请求：

```bash
node "$VIDEO_GEN" generate \
  --prompt "A paper lantern floating over a quiet river at dusk, slow tracking shot" \
  --duration 5 \
  --resolution 720p \
  --dry-run

node "$VIDEO_GEN" generate \
  --prompt "A miniature train crossing a stone viaduct at golden hour, steady aerial tracking shot, distant whistle" \
  --duration 6 \
  --resolution 1080p \
  --audio
```

首尾帧过渡：

```bash
node "$VIDEO_GEN" generate \
  --image input/day-street.png \
  --last-frame input/night-street.png \
  --prompt "Smooth transition into blue hour as streetlights switch on, locked tripod camera" \
  --duration 6 \
  --resolution 720p
```

参考图模式的索引、输入角色及分辨率选择见 [prompting](prompting.md#图片输入与引用)。

## 异步提交与恢复

```bash
node "$VIDEO_GEN" submit \
  --prompt "Ocean waves breaking over dark volcanic rocks, slow low tracking shot" \
  --duration 5 \
  --resolution 720p \
  --json
```

用提交返回的 ID 替换 `YOUR_REQUEST_ID`。`status` 查询一次；任务尚未完成时可用 `wait` 等待并下载，已完成时可直接运行 `status --download`。

```bash
node "$VIDEO_GEN" status --request-id YOUR_REQUEST_ID
node "$VIDEO_GEN" wait --request-id YOUR_REQUEST_ID
```

用户指定工作区保存位置时再添加 `--out ./assets/clip.mp4`。恢复时保持原网关与 API key。

## 提交与轮询的重试差异

- 提交 POST 仅对 HTTP `429`、`503` 自动重试。网络错误、超时、`502`、`504` 不自动重提，因为上游可能已接受付费任务。
- 轮询 GET 可重试网络错误及 HTTP `429`、`502`、`503`、`504`；它查询已有任务，不创建新任务。
- 已取得 `request_id` 时用 `status` 或 `wait` 恢复。未取得 ID 的不确定提交，应先核查任务与费用，不能把失败响应当作未生成的证明。

## `--extra-json` 的边界

该选项添加 JSON 字段，网关保留并透传字段；这不证明所有 native 字段都被上游接受。需要 `keyframes`、`reference_audios` 或 `storage_options` 等字段时，先核对对应上游说明。以下命令仅展示 payload 预览，不代表能力已确认：

```bash
node "$VIDEO_GEN" generate \
  --prompt "A character speaking in a quiet studio" \
  --extra-json '{"reference_audios":[{"voice":"eve"}]}' \
  --dry-run
```
