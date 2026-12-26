# 将 Auto 与 Fusion 定位为透明折扣凭据层

GitHub Copilot 的 `/auto` 与 `/model/fusion` 接口可提供带折扣的会话 token，但请求模型由客户端显式指定，且部分 Responses 流量经 WebSocket 传输。决定把 Auto/Fusion 会话管理收敛为独立基础设施层（`src/services/copilot/auto-session.ts`），在保持客户端模型 ID 与传输方式不变的前提下，仅为适用 HTTP 请求透明附着 `Copilot-Session-Token`：有效 Fusion 优先于 Auto，两者均不可用时直接按原价发送；不写入固定促销到期日期常量，有效期只认服务端返回的 `expires_at`；每次进入折扣降级链按 Fusion → Auto → 原价顺序且每来源最多尝试一次，并与 `belong`、signature、effort、413、TLS 等协议兼容重试分开计数。

## Considered Options

- **接管自动选模或改写客户端模型**：实现完整三步 Auto 路由并替换用户模型，会破坏客户端显式选模预期并引入难以排查的模型漂移。
- **为获取折扣强制将 Responses WebSocket 切换回 HTTP，或在已有 Auto 时阻塞等待 Fusion**：会牺牲 WebSocket 连接复用与首字节延迟，得不偿失。
- **将折扣重试合并进通用协议兼容重试，或按固定日期开关淘汰 Fusion**：会造成重试次数失控、普通参数错误误触发降级，或在服务端调整促销周期后出现误停。

## Consequences

- 请求在已有有效 Auto 配对时立即发送，不被后台 Fusion 探测阻塞；Responses WebSocket 路径不附着会话 token，也不因缓存命中而切换传输。
- 预期折扣率（30% / 10%）仅用于来源优先级与日志标注，计费与用量只采信上游账单返回的费用，不再按预期折扣率重复换算。
- 凭据轮换会立即清空旧身份配对与刷新定时器，旧身份迟到响应不会污染新身份；定时器需规避 32 位毫秒上限溢出与零间隔紧循环。
