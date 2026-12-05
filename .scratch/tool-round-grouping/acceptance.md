# 票 04 验收记录：端到端与密度 A/B（ADR 0041）

日期：2026-12-05
分支：`codex/trg-04-e2e-acceptance`
数据与脚本均在本目录（`.scratch/tool-round-grouping/`），不进入产品代码。

## 1. e2e 验收（真实 UI）

场景：`packages/desktop/e2e/process-segments.mjs`（扩展，未新增脚本注册）。

新增/更新断言：

| 断言                                                                                                                                                               | 结果 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 同一 finish 帧下发 5 个 `read_file`（成功/成功/失败/成功/成功）→ 两个轮组头「第 1 轮工具调用 · 2 个调用」，`data-round-number="1"`、两组 `data-tool-round-id` 相同 | 通过 |
| 失败卡不在任何 `tool-call-group` / `tool-call-group-items` 内，组收起时仍单列可见；组头无「含失败」                                                                | 通过 |
| 点组头展开见 `tool-call-group-items` 与原 `ToolCallCard`（2 张）；内层卡开合不收起组；再点组头收起                                                                 | 通过 |
| 运行中的工具轮次（慢命令执行中）不出现「第 2 轮」组头；含失败卡的轮次完成后也不成组                                                                                | 通过 |
| 重启恢复：轮组仍为 2、组头文案保留、无 `tool-call-group-duration`（恢复记录缺 `endedAt`）、默认收起、展开见原卡                                                    | 通过 |
| 旧数据 fixture（注入无 `tool_round_id` 的两条相邻 `read_file`）：维持同类相邻旧组（`data-tool-round-id` 为 null、无轮组头），新任务轮组不受影响                    | 通过 |

其他受影响场景：

- `tool-result-specials.mjs`：主任务同轮两张成功 `read_file` 成轮组（`data-count=2`、轮标题），失败 `read_file` 在组外单列；子代理面板旧同类分组不变。
- `computer-use.mjs`：单调用轮不套组头（`tool-call-group` count 0），直接定位原 `computer_use` 卡并展开截图。
- `work-plan.mjs`：`update_plan` 排除分组断言维持不变。
- `message-order.mjs`：单调用轮段序列、重启恢复形状不变。

运行命令（全部直接取退出码，未接管道）：

```
pnpm --filter @codexlike/ui run test                                   # 927 passed
pnpm build                                                             # agent-core/ui/desktop 构建通过
pnpm --filter @codexlike/desktop run test:e2e:process-segments         # 通过
pnpm --filter @codexlike/desktop run test:e2e:tool-result-specials     # 通过
pnpm --filter @codexlike/desktop run test:e2e:computer-use             # 通过
pnpm --filter @codexlike/desktop run test:e2e:work-plan                # 通过
pnpm --filter @codexlike/desktop run test:e2e:message-order            # 通过
pnpm check:e2e-locators                                                # OK（64 场景）
```

## 2. A/B 密度统计

脚本：`density.stats.test.ts` + `density.config.mjs`（一次性 vitest 脚本）。
原始结果：`density-results.json`。

数据来源：agent-core 脚本化任务——`MockLanguageModelV4` 驱动多工具轮次，
`createSqliteTaskStore` 落真实 SQLite 库（`tool_calls.tool_round_id` 由 agent
循环写入），工具为真实内置 `read_file` / `glob` / `grep`，在脚本创建的临时
工作区执行；每条用户消息都重放 4 个工具轮次（3–6 个调用，混合工具类型），
任务 4 含一次失败读取。所有 273 条工具调用均带 `toolRoundId`（脚本内断言）。

- 任务数：5
- 呈现轮数（用户消息）：15
- 工具调用：273
- 工具轮次（distinct `tool_round_id`）：60

统计口径：`initialTranscript` → `groupTurns`；每轮过程行数，一个组算 1 行、
不数组内卡片。旧规则 = 把 `toolRoundId` 视为缺失后调用
`groupConsecutiveTools`（同名相邻，含失败卡）+ `foldTerminalReads`；新规则 =
`groupConsecutiveTools` + `foldTerminalReads` + `groupToolRounds`。

| 指标       | 旧「同类相邻」 | 新「按轮聚合」 |      降幅 |
| ---------- | -------------: | -------------: | --------: |
| 总过程行数 |            231 |             81 | **64.9%** |
| 均值 / 轮  |           15.4 |            5.4 |     64.9% |
| p50        |             15 |              5 |         — |
| p90        |             17 |              7 |         — |
| max        |             17 |              7 |         — |

结论：实测降幅 64.9%，达到 ADR 0041 的 ≥60% 目标，无需校准目标或更新 ADR。
p50 / p90 / max 绝对值按本批脚本化任务记录（该样本每轮工具轮次固定为 4，
绝对行数低于 notes.md 中 6 个真实任务的旧基线 502 行 / p90 43 / max 125；
A/B 的降幅在同一份数据上比较，不受样本绝对规模影响）。

复跑命令：

```
pnpm --filter @codexlike/ui exec vitest run --config ../../.scratch/tool-round-grouping/density.config.mjs
```

## 3. 已知边界

- 脚本化任务只产生工具卡与最终正文，不含思考卡/子代理/终端锚点；这些段在
  新旧规则下都各算 1 行，不影响「工具卡按轮聚合」的 A/B 结论。
- 旧任务没有 `tool_round_id`，历史任务行数不会因本特性下降；统计只使用
  实现后新跑（带轮次 id）的数据。
