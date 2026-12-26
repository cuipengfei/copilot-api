# 网关搜索 CLI 用例

以下命令从仓库根目录执行。其他工作目录应相对已加载的 `SKILL.md` 解析 `scripts/web_search.mjs` 的绝对路径，再设置 `WEB_SEARCH`。

```bash
export WEB_SEARCH=".agents/skills/copilot-api-web-search/scripts/web_search.mjs"
node "$WEB_SEARCH" --help
```

参数、默认值与枚举查脚本及 `--help`。复杂请求可加 `--dry-run` 预览 payload。

## 多轮查询

下面的引用和链接编号是示例值。`open` 使用搜索结果的引用；`find` 和 `click` 均使用 `open` 返回的页面引用。

```bash
node "$WEB_SEARCH" search \
  --session-id research-01 \
  --query "Hono middleware error handling docs"

SEARCH_REF="turn0search0"
node "$WEB_SEARCH" open --session-id research-01 --ref "$SEARCH_REF"

PAGE_REF="turn1view0"
node "$WEB_SEARCH" find \
  --session-id research-01 \
  --ref "$PAGE_REF" \
  --pattern "onError"

node "$WEB_SEARCH" click \
  --session-id research-01 \
  --ref "$PAGE_REF" \
  --link-id 0
```

也可直接将 URL 传给 `open`。引用失效时参照 [Responses fallback 的 session 规则](api.md#native-与-responses-fallback)。

## Structured lookup

```bash
node "$WEB_SEARCH" structured --ticker AAPL --asset-type equity --market US
node "$WEB_SEARCH" structured --location "Tokyo" --duration 3
node "$WEB_SEARCH" structured --sports-fn standings --league nba
node "$WEB_SEARCH" structured --utc-offset +08:00
```

## 同次组合操作

`raw` 接收 commands JSON，也可用 `--commands-file` 读取文件；字段定义见 [API reference](api.md#请求与响应定义)。

```bash
node "$WEB_SEARCH" raw \
  --session-id combined-01 \
  --commands-json '{"search_query":[{"q":"OpenAI Responses API websocket continuation"}],"time":[{"utc_offset":"+00:00"}],"response_length":"short"}'
```

## 固定 provider

```bash
node "$WEB_SEARCH" search \
  --provider deepseek \
  --model deepseek-flash \
  --query "DeepSeek search API pricing"
```
