# Probe workflows

仅在需要历史重放、预算调整或实测折扣时读取对应章节。身份、授权、输出保护与认证分支遵循主 Skill；参数完整定义在各脚本 `--help`，执行与报告来源为 `scripts/selection-variety.mjs`。

## 历史重放：比较同一条件

历史位置由 `packages/runtime/src/storage/paths.ts` 的 `PATHS.PROBE_HISTORY_DIR` 决定，读写规范见 `src/services/copilot/auto-probe-history.ts`。用原实例端口和历史根目录重放，避免混入另一个实例；tester 使用独立写者，不覆盖 runtime 或其他 tester 的记录。

历史保存完整 prompt 与条件参数，可能包含源码；它不恢复旧凭据或 session token。保存位置须受控，不能因历史有凭据检查就认定所有内容适合分享。重放会重新认证并向真实上游发送原 prompt，同样需要外发授权。

```bash
bun .agents/skills/copilot-backend-tester/scripts/test-fusion-select.mjs \
  --proxy-url http://localhost:<PORT> \
  --plan-version both \
  --replay-date <YYYY-MM-DD> \
  --history-root <HISTORY_ROOT>
```

Auto 使用 `test-auto-select.mjs` 的重放入口。比较日期为 UTC；重放按来源选择条件，Auto 不混入 Fusion pairing，Fusion High 仍仅覆盖 `hydrafusion`。查看覆盖范围与停止原因后再解释结果：

- 本次覆盖只使用本次有效选择，历史结果不补充当前模型名单；wanted 由当前配置读取，不自动把 extra 写回配置。
- `selected`、`error`、`not_observed` 分开解释；只有两日同一条件都取得有效选择时，模型增减才是可比较证据。
- 无观察、执行失败或 `changed: null` 不能解释成模型消失。模型恢复结论须由同一条件的日期记录支持。

**完成条件：**原实例、日期、条件与本次响应可对应；缺失、失败和未执行条件已区分，私密 prompt 未进入报告。

## 请求预算：界定已完成范围

扩大条件集、增加重复或带生成时，按任务授权设置总时限与请求上限；选择和生成共用预算，不能只按选择条件数判断足够。完整计数与执行顺序以脚本为准，不为“跑完”在外层增加无限重试或自动换账户。

variety 对选择请求的 `429/5xx` 有受限重试；仍失败则保留状态并停止。`401/403`、无效响应、网络错误、历史写入错误或预算耗尽须报告实际停止原因；不能把选择成功等同于整轮成功。

读取实际退出状态、`complete`、`stop_reason` 和已执行范围；token exchange 与生成费用观察分开记录。单次 Auto 不使用 variety 的完整预算与提前停止流程，需要受控单次条件时不要套用 variety 的完成保证。

**完成条件：**计划范围与实际执行范围可比较，预算或故障停止明确，未完成请求未计为成功。

## 生成对照：测量 token 单位价格

只有明确授权真实计费后，才对 variety 或重放增加 `--with-inference`。脚本发送带 session token 与不带 session token 的最小生成对照；选择观察、pairing、生成接受和实测折扣分别判断。

- Auto 与 Fusion Standard 使用选择响应中的非 WebSocket endpoint；Fusion High 对每个有序 step 模型分别请求 `/responses`，保留重复 role，不执行整个 cascade 推理流程。endpoint 缺失或不支持时报告无法测量，不换成另一个模型。
- 对照使用相同模型与固定最小输入。单次 Auto 的 `--with-inference` 仅生成一次，不提供同样的带/不带 token 费用对照。
- `accepted` 与对照接受只说明对应生成响应有效；生成失败仍可能已有费用。保留实际 HTTP 状态，不能用另一侧成功替代失败侧。
- `expected_discount_percent` 来自选择条件，是预期值；实测依据本次 `copilot_usage.token_details`。按相同 `token_type` 比较 `cost_per_batch / batch_size`，两侧全部类型有有效价格且各类型折扣一致时才给总实测折扣；缺失或不一致时报告无法确认。
- `total_nano_aiu` 是观察费用，token 数不同或缺少单位价格时不能直接相除得出折扣。session 是否适用也不能仅凭历史 pairing 或选择返回 token 判断。

**完成条件：**授权、模型、endpoint、对照状态和单位价格证据齐全；预期与实测分开，不可测量项有原因。
