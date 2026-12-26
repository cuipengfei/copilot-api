---
name: copilot-api-videogen
description: 当需要通过 copilot-api 网关生成视频、将静态图片变为视频、指定首尾帧或参考图，或恢复异步视频任务时使用。确定性的剪辑、转码与程序化动画不在此范围。
---

# Copilot API 视频生成

通过随 skill 提供的 `scripts/video_gen.mjs` 调用异步视频接口，使用 Node.js 20+ 或 Bun。入口与命令见 [CLI 用例](references/cli.md)。

## 执行流程

1. **确定输入与预算。** 选择文字、首帧图片、首尾帧或参考图模式；确定时长、画面、音频与保存位置。长视频或高分辨率请求先用短片确认方向。需要组织运动、对白或图片引用时读 [prompting](references/prompting.md)。完成标准：输入角色与预期视频行为明确。
2. **确认网关与模型。** 提交前读 [API 护栏](references/video-api.md)。仅在 xAI provider 已启用、请求模型受支持、且凭据满足网关认证条件时提交。
3. **提交或恢复任务。** 单片使用 `generate`；需要异步提交时使用 `submit`，随后用 `status` 或 `wait`。立即保存打印出的 `request_id`；超时或中断后用该 ID 查询或恢复；停止等待不会取消上游任务。提交和轮询使用同一网关 API key。完成标准：任务有可恢复的 ID，或已有明确失败结果。
4. **取得文件并交付。** 任务完成后及时下载临时 `video.url`；`video.respect_moderation === false` 按审核失败处理。检查视频的运动、连续性和音频，报告文件路径、`request_id`、时长／分辨率及最终 prompt。完成标准：合格的视频文件已取得，或失败原因已明确。

## 操作护栏

- 默认文件使用 OS 临时目录；仅按用户指定的位置保存工作区资产，覆盖已有文件须有明确授权。
- `COPILOT_API_BASE_URL` 指定网关地址，`GITHUB_COPILOT_API_KEY` 提供 Bearer key。凭据在本地环境配置，不进入聊天、日志或 CLI flags。
- 未配置 key、使用共享配置网关，或需要跨重启恢复时，检查 [认证](references/video-api.md#认证与模型) 或 [job 凭据连续性](references/video-api.md#job-ownership-与凭据连续性)；loopback 地址不代表服务端允许匿名访问。
