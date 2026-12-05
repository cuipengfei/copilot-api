# 03: 可取消 HTTP SSE 流包装复用至 Chat、Messages 与 provider Chat 入口

Status: ready-for-agent

Blocked by: None

**What to build:** 将现有的可取消 HTTP SSE 事件流包装提升为通用工具，替换 Copilot Chat、Copilot Messages 以及接入共享 Chat 流守卫的两条 provider Chat 路由中直接迭代裸事件流的方式，使消费方提前退出、读取中途抛错或流自然结束时均立刻取消并释放底层 reader，按单次请求粒度关闭上游连接且不影响并发请求。

**Spec:** [Copilot 流式错误转发、失败收尾期限与提前退出连接清理](../spec.md)

## 行为要求

- 复用现有 Responses HTTP 事件流包装中通过独立 reader 转发并在 `finally` 中保证执行 `reader.cancel()` 与 `reader.releaseLock()` 的清理机制，抽为通用 HTTP SSE 事件流工具，同时保留既有导出兼容原有 Responses 与 Codex 调用方。
- 将 Copilot Chat 流式分支改用该通用可取消 SSE 流包装，完整保留现有的 premium 信息附着、响应头附着、流内模型捕获、完成遥测触发以及上游读取错误传播。
- 将 Copilot Messages 流式分支改用该通用可取消 SSE 流包装，确保消费方在遇到 `[DONE]` 提前 `break` 或其他提前退出场景时立即取消并释放底层 reader，同时完整保留现有的 premium 信息、响应头与遥测行为。
- 将两条直接向共享 Chat 流守卫传入裸事件流的 provider 侧流式入口（OpenAI 兼容 Chat 路由与 OpenAI 兼容 Messages 路由）一并改用该通用可取消 SSE 流包装。
- 清理行为严格限定在单次请求的响应流 reader 上，触发底层生命周期管理关闭当前请求的上游连接，绝不关闭或干扰共享 HTTP 连接池，其他并发请求照常完成。

## Acceptance criteria

- [ ] 直接调用 Copilot Chat 流式服务读取首个事件后执行迭代器 `return()`，无需额外触发 `clientSignal` 即可观测到底层 reader 被取消并释放、本次请求的上游连接关闭。
- [ ] 直接调用 Copilot Messages 流式服务读取首个事件后提前退出，或消费循环在遇到 `[DONE]` 后提前 `break`，底层 reader 被取消并释放、本次请求的上游连接关闭。
- [ ] 两个接入共享 Chat 流守卫的 provider 流式路由在流提前结束或读取异常时，同样取消并释放底层响应 reader。
- [ ] 正常完成、读取中途抛出异常、客户端信号取消以及消费方提前退出四种路径下，底层 reader 全部正确取消并释放，不发生锁残留或未处理异常。
- [ ] Chat 路由的三个既有 HTTP 消费者（Chat Completions、Messages 转 Chat、Responses 转 Chat）以及原生 Messages 路由在正常消费与流内错误传播上的行为保持不变，premium 信息、响应头与遥测完整保留。
- [ ] 在本地随机 loopback 模拟上游的并发端到端测试中，请求 A 在读取首个事件后提前退出并真实关闭其上游连接，同时并发的请求 B 正常读完完整流式响应。

## Verification

- 扩展并完整运行 Chat 流式服务测试、Messages 流式服务测试与上游 HTTP 生命周期测试，验证提前 `return()`、正常完成、读取失败、客户端取消四种资源释放路径。
- 增加并运行本地随机 loopback 并发验证测试，直接观测提前退出请求的上游连接关闭事件，并确认并发请求不受影响。
- 核对 Chat、Messages 转 Chat、Responses 转 Chat 与 provider 两条共享守卫路由的测试与类型检查全部通过。
