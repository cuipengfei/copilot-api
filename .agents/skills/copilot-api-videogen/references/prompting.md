# 视频 prompt 组织

## 描述时间与运动

按主体与初始状态 → 动作节拍 → 镜头运动 → 场景与光照 → 音频／对白 → 连续性约束组织 prompt。

短片只安排一个清楚的动作与适量镜头运动；时长增加后再加入相连的动作或叙事。画面中的人物身份、服装、构图及需要保留的内容明确写入约束。要求对白时引用原文，例如 `She says: "Good morning."`，并确认音频已启用。

## 图片输入与引用

- `--image` 提供首帧；prompt 重点描述哪些内容运动及镜头如何运动，避免重述已可见的静态对象。
- `--image` 与 `--last-frame` 指定首尾帧；描述两帧之间的变化与镜头连续性。两者使用同图可请求循环，但成品仍须检查接缝。
- 使用 `--ref-image` 时，用从 0 开始的 `<IMAGE_0>`、`<IMAGE_1>` 等索引，每张图说明一个角色，例如人物、服装、环境或道具。
- 同时提供 `--image` 时，它占用 `<IMAGE_0>`，`--ref-image` 从 `<IMAGE_1>` 开始。
- 参考图模式使用 `720p` 或 `480p`；文字／首帧模式可请求 `1080p`。这属于输入模式能力差异，不能按同一分辨率流程处理所有模式。

## 英文参考图示例

```bash
node "$VIDEO_GEN" generate \
  --ref-image input/character.png \
  --ref-image input/cafe.png \
  --prompt "The character from <IMAGE_0> sits by the sunlit window of the cafe in <IMAGE_1>, lifts a ceramic cup, and smiles, natural ambient cafe sound. Preserve the character's identity and outfit." \
  --duration 6 \
  --resolution 720p \
  --audio
```

`VIDEO_GEN` 的路径设置见 [CLI 用例](cli.md)。
