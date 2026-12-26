---
name: install-statusline
description: 为 Antigravity CLI 安装或更新 Copilot API Statusline。
---

从 `agy plugin list --json` 的 `path` 获取 `copilot-api-statusline` 根目录，或使用本 Skill 目录向上两级的目录。在该目录执行 `bun ./scripts/install.js`；Bun 不可用时执行 `node ./scripts/install.js`。

仅当用户要求覆盖自定义 statusline 或重新启用已禁用的 statusline 时加 `--force`。报告 installer 返回的状态；`configured` 或 `unchanged` 后提醒用户重启 AGY，以加载保存的 command。配置无效或已有设置被保留时，不宣称安装成功。
