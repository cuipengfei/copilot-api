---
name: copilot-api-imagegen
description: 当需要通过 copilot-api 网关生成位图、编辑参考图片、生成 GIF 或并发执行多 prompt 生图时使用。已有 SVG/vector 资产和直接用 HTML/CSS/canvas 编写的图形不在此范围。
---

# Copilot API 生图与图片编辑

使用随 skill 提供的 `scripts/image_gen.mjs`，由 Node.js 20+ 或 Bun 直接执行。命令入口见 [CLI 用例](references/cli.md)。

## 执行流程

1. **确定任务。** 新图片用 `generate`；有输入图的修改、风格参考或合成用 `edit`；同一 prompt 的多个版本用 `--n`；不同 prompt 用 `generate-batch`。收集原文要求、图片角色、精确文字与需要保留的内容。完成标准：每个输出对应明确的请求与输入。
2. **确定 provider。** 对 GIF、特定尺寸、透明背景等能力有明确要求时，先读 [路由与能力护栏](references/image-api.md)，显式指定 `provider/model`。需要原生透明背景时可选 `codex/gpt-image-1.5`。用户未指定该模型或原生透明背景时，切换前征得同意。完成标准：选定的 provider/model 满足全部能力要求。
3. **组织 prompt 并执行。** 用户要求有多个约束、包含文字或输入图片时，读 [prompting](references/prompting.md)；需要模板时再读 [示例](references/sample-prompts.md)。复杂编辑或 batch 可先用 `--dry-run` 查看 payload；需避免重复付费时读 [重试规则](references/cli.md#付费请求重试)。完成标准：取得输出路径或明确的请求失败结果。
4. **检查图片并交付。** 查看生成文件，检查主体、构图、精确文字及编辑 invariants；需要调整时只改变一个目标。报告最终路径、prompt 与所用 model/provider。完成标准：图片符合请求，所有要求保留的内容均已检查。

## 输出与凭据

- 默认输出保留在 OS 临时目录；只有用户指定保存位置时才写入工作区。编辑使用新文件名；覆盖已有资产须有明确授权。
- `COPILOT_API_BASE_URL` 指定网关地址，`GITHUB_COPILOT_API_KEY` 提供网关 Bearer key。凭据通过本地环境配置，不进入聊天、日志或 CLI flags。
- 未配置 key 或准备使用集群／共享配置网关时，先读 [认证条件](references/image-api.md#认证条件)；CLI 接受 loopback 地址不代表服务端允许匿名请求。
