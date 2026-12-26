# 图片 prompt 组织

## 用户要求与补充信息

用户给出详细要求时，保留全部指定内容，只整理结构与歧义。简短请求可补充有助于构图、照明或用途的具体信息；新增人物、品牌、口号或故事情节须有用户依据。

按需要组织以下内容，不必填满固定模板：用途与资产类型 → 场景 → 主体 → 风格与镜头 → 光照、颜色与材质 → 精确文字 → invariants 与避免项。

CLI 的 prompt augmentation flags 见 `--help`；完整 prompt 也可直接用 `--prompt` 或 `--prompt-file` 提供。

## 精确文字

要求图中出现的文字用双引号逐字引用，说明位置与字重；容易拼错的词可逐字说明。检查成品中的文字，不以 prompt 已包含文字作为完成标准。

## 输入图与编辑

- 输入图片按 `--image` 顺序使用从 1 开始的索引，并给每张图一个明确角色，例如 `Image 1: base product photo; Image 2: lighting reference`。
- 每次编辑都说明允许改变的目标及 invariants，例如 `Change only the background; keep the subject, label text, perspective, and edges unchanged`。
- 后续编辑继续保留这些 invariants，每次只调整一个目标；检查周围材质、光照和构图是否仍符合要求。

## 按用途选择重点

| 用途 | prompt 重点 |
| --- | --- |
| `photorealistic-natural` | 自然光、生活化构图、材质与镜头信息 |
| `product-mockup` | 受控反射与阴影、产品完整轮廓、文案留白 |
| `ui-mockup` | 信息层次、可读标签、可用的产品布局 |
| `infographic-diagram` / `scientific-educational` | 清晰流程、箭头、短标签与阅读顺序 |
| `logo-brand` | 原创轮廓、简单配色与空间平衡 |
| `precise-object-edit` / `identity-preserve` | 修改目标与身份、姿态、纹理等 invariants |
| `background-extraction` | 边缘完整、无光晕；原生透明背景的模型选择见 [API reference](image-api.md#模型选择与能力) |

需要英文模板时读取同目录的 [sample-prompts.md](sample-prompts.md)。
