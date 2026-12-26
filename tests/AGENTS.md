# 测试指南

本文件补充根 `AGENTS.md`；验证范围与覆盖率要求以根指南为准。

## 运行与隔离

- 从仓库根目录使用 `bun run test <测试路径>`，不直接运行 `bun test`。隔离实现见 `tests/setup.ts` 与根 `package.json`；测试不读写真实用户目录或数据库。
- 自定义验证脚本使用 `bun run test:isolated-env <script.ts>`；需要 Bun 测试参数时使用 `bun run test:isolated-env test <args>`。文件持久化测试自行创建并清理临时文件，不读写用户应用目录。
- `test:changed` 不自动追踪动态 `Bun.file(...)` 读取的静态资源或子进程脚本。修改 dashboard HTML/JS 等输入时，显式传入读取这些文件的测试路径；影响选择逻辑见 `tests/run-changed-tests.ts`。
- 线上上游 API（含 Copilot/GitHub）使用同边界已有 stub 或 mock，不消耗真实账户额度。

```bash
bun run test tests/messages-handler.test.ts
```

## 集成服务安全

- PG/Redis 集成分支通过 `COPILOT_API_TEST_*` 或 CI 服务容器运行，必须使用可销毁的专用服务与数据。这些测试变量会穿过隔离入口；部分 PG 用例需要 `CREATEDB` 权限。
- reconnect 用例通过 `COPILOT_API_TEST_REDIS_SERVER` 启动独立 Redis，并会终止订阅连接。绝不可连接共享或生产 Redis。
- 缺少测试服务时，相关 live 分支由用例 gate 跳过；纯验证、mock 和部分故障用例仍会执行，不能把跳过视为集成能力已验证。

## 测试边界

- 复用同边界已有的依赖替换方式；替换模块时保留未修改的真实 exports。结束后恢复可变 getter、flow dependencies、全局 fetch、`Math.random()`、共享 `state`、缓存和后台任务；一次 `mock.restore()` 不代表所有共享状态均已恢复。
- 确定性的 token 计数与计费结果可精确断言；依赖真实 tokenizer 或随机采样的场景使用可控输入、stub 或结构断言。telemetry 采样用例控制 `Math.random()`，不依赖随机命中。
- 改上游 response 包装时同时检查 body 与 headers，quota/rate-limit 元数据不能只由 body 间接证明。改 parser/normalizer 时覆盖非法或缺失 header 的处理。
- 大型录制数据复用 `tests/fixtures/`；临时文件、SSE reader 与其他资源由创建它们的用例清理。

## 按任务读取

- 修改包结构、模块或进程边界：读取 `tests/architecture-boundaries.test.ts`，由已有检查维护导入边界，不另建规则清单。
- 修改 router 选点、代理或 dashboard：读取 `tests/router/AGENTS.md`。
- 修改 Desktop 或 Web Console 测试：读取 `desktop/AGENTS.md`，复用 `desktop/tests/helpers/dom.ts`。
- 修改 Responses 翻译或 replay：先检查 `tests/responses/` 的对应协议用例，再检查公开端点用例；避免只验证内部转换函数。

完成标准：受影响用例验证消费者可见行为，协议变更覆盖相关 body/header/SSE，执行后不遗留共享状态、后台任务或临时资源；集成分支明确区分通过与跳过。
