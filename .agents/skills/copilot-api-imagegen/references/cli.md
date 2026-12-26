# 图片 CLI 用例

以下命令从仓库根目录执行。其他工作目录应相对已加载的 `SKILL.md` 解析 `scripts/image_gen.mjs` 的绝对路径，再设置 `IMAGE_GEN`。

```bash
export IMAGE_GEN=".agents/skills/copilot-api-imagegen/scripts/image_gen.mjs"
node "$IMAGE_GEN" --help
```

参数、默认值、枚举与尺寸检查以脚本及 `--help` 为准。

## 生成与能力选择

预览 payload，不发送生成请求：

```bash
node "$IMAGE_GEN" generate \
  --prompt "A matte ceramic coffee mug on warm stone, soft studio daylight, no text" \
  --dry-run
```

GIF 明确指定 Codex，避免默认 provider 选择改变能力：

```bash
node "$IMAGE_GEN" generate \
  --model codex/gpt-image-2 \
  --prompt "A pixel-art campfire flickering gently at night" \
  --output-format gif \
  --frame-count 12 \
  --frame-duration-ms 150
```

用户要求原生透明背景，或同意使用 `gpt-image-1.5` 后：

```bash
node "$IMAGE_GEN" generate \
  --model codex/gpt-image-1.5 \
  --prompt "Clean product cutout of a matte ceramic mug" \
  --background transparent \
  --output-format png
```

## 编辑 transport

默认 multipart 适用于本地文件、多个输入图及 mask。输入图顺序与 prompt 中的索引对应；prompt 组织规则见 [prompting](prompting.md)。

```bash
node "$IMAGE_GEN" edit \
  --image input/subject.png \
  --image input/style-ref.png \
  --prompt "Image 1 is the base subject; Image 2 is the watercolor reference. Change only the rendering medium of Image 1; preserve its pose and framing."
```

需要 JSON 请求时使用 `--transport json`，发送 `images: [{ image_url: ... }]`：

```bash
node "$IMAGE_GEN" edit \
  --transport json \
  --image input/mug.png \
  --prompt "Add gentle steam above the coffee; preserve the mug, label, perspective, and background."
```

xAI provider-scoped JSON 使用 native 格式；顶层 JSON 和 provider-scoped multipart 的转换行为见 [API reference](image-api.md#xai-transport)。mask 编辑使用支持该能力的 provider，例如：

```bash
node "$IMAGE_GEN" edit \
  --model codex/gpt-image-1.5 \
  --image input/room.png \
  --mask input/sofa-mask.png \
  --input-fidelity high \
  --prompt "Replace the masked sofa with a walnut bench; keep walls, floor, and lighting unchanged."
```

## 并发 batch

不同 prompt 写入临时 JSONL，每行一个任务。输出到默认临时目录；需要工作区资产时再指定 `--out-dir`。

```bash
(
BATCH_TMP=$(mktemp -d "${TMPDIR:-/tmp}/copilot-api-imagegen-batch.XXXXXX") || exit 1
trap 'rm -f "$BATCH_TMP/prompts.jsonl"; rmdir "$BATCH_TMP"' EXIT
cat > "$BATCH_TMP/prompts.jsonl" <<'EOF'
{"prompt":"Orbital hangar with a compact shuttle, low-angle cinematic composition","model":"codex/gpt-image-2","out":"hangar.png"}
{"prompt":"Gray wolf in profile in a snowy pine forest, natural documentary photo","model":"codex/gpt-image-2","out":"wolf.png"}
EOF
node "$IMAGE_GEN" generate-batch --input "$BATCH_TMP/prompts.jsonl" --concurrency 5
)
```

## 付费请求重试

CLI 会重试网络错误及 HTTP `429`、`502`、`503`、`504`。上游可能已接受请求而响应丢失，重试可能生成并计费多次；它不提供幂等保证。需要避免自动重提时使用 `--max-attempts 1`，失败后先核查请求结果与费用，再决定是否再次生成。
