# Messages 路由指南

## 执行与转换

修改请求顺序查 `src/services/execution/messages.ts`，预处理查同目录的 `messages-preprocess.ts`。执行顺序为 target/provider 解析 → normalize/compact → 请求 runtime → tools → legacy billing preprocessing → endpoint plan；native 分支同样遵守此前的预处理。

Chat 转换查 `src/protocols/messages-chat/`，Responses 转换查 `src/protocols/messages-responses/`。`api-flows.ts` 负责 HTTP 输出与跨协议流适配，native payload、beta 与 signature 兼容处理由 `src/services/copilot/messages-compat.ts` 维护。

## 请求护栏

- `mergeToolResultForClaude()` 仅在 `!runtime.tokenBasedBilling` 时执行；compact 请求只跳过末条 compact message，其他历史仍按这条 billing 规则处理。
- compact 请求识别、小模型选择与 Responses context-management 是不同入口。修改时同时查 `src/services/execution/messages.ts`、`api-flows.ts` 与 `src/services/execution/responses/utils.ts`，保留各自触发条件，不能统一裁剪历史。
- subagent 身份来自显式 dispatch/context 与原生会话请求头，并传入 native、Responses、Chat 路径；不能从用户正文提取身份。仅有 `metadata.user_id` 不构成 Claude 原生会话身份，也不触发 messages-proxy 分组。
- Thinking/signature 保持 replay 连续性；跨实例 reasoning ID 交给协议适配，不能拼接或截断制造身份。
- 修改 phase 时查 `src/protocols/messages-responses/responses-adapter/request.ts` 的 `shouldApplyPhase`：`extraPrompt` 的 Intermediary updates 标记和 `grok` 都会触发。effort 与模型能力由 `packages/runtime/src/config/model-policy.ts` 和 native compat 解析，不另建映射表。
- Adaptive thinking 改写保留 `output_config.format`，尊重请求 effort 与模型能力，不能把 `output_config` 替换成仅含 effort 的对象。

## safeguards

携带 safeguards beta 时查 `safeguards-route.ts` 与 `src/lib/http/messages-safeguards.ts`：符合 native 能力的上游处理原生 safeguards，其余本地 review。Reviewer 使用独立上下文与自己的模型映射，不递归触发 Auto/search，保留父请求权限、取消与隐私隔离。

## 三种流的完成语义

- native Messages 通过 `streamSSE()` 读取与写出原生事件、合并 usage，并检查 `message_stop` 与 error。缺少正常终态时发出 error；`finally` 记录用量并清理 stream，不能改成 raw body passthrough。
- 直接 `/v1/messages` 的 Chat 转换流延后全部终态，直到上游排空，再同步晚到的 `usage` / `copilot_usage`；空 `copilot_usage: {}` 不污染统计。终态后出现错误或上游中断仍须发出 error，不能提前宣布成功。
- Responses 通过 `renderStream` / `renderChatMessagesStream` 使用 Messages→Chat 桥接时，普通 stop 可及时关闭客户端 SSE，同时继续收集上游 usage；tool-use 仍保留延后终态规则。修改 `api-flows.ts` 时必须保留它与直接 Messages 流的区别。

`tool_calls` 是中间状态，不能清空 stream accumulator。Headers 过滤与 body 转换独立，attached headers 与 premium metadata 分别保留。区分终态、错误和取消，仅完整完成记录成功日志，保留 reader、计时器与 stream 的 `finally` 清理。
