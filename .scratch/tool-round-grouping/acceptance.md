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
pnpm --filter @codexlike/ui run test                                   # 958 passed（code review 修复后复测）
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
工作区执行。所有工具调用均带 `toolRoundId`（脚本内断言）。

### 2.1 初次验收（多调用轮主导样本，2026-12-05）

- 任务数：5 / 呈现轮数：15 / 工具调用：273 / 工具轮次：60
- 旧「同类相邻」231 行 → 新「按轮聚合」81 行，降幅 **64.9%**；
  p50 15→5、p90 17→7、max 17→7。

该样本每轮固定 4 个多调用轮（3–6 个调用、混合工具类型），未覆盖单调用轮；
64.9% 只能代表多调用轮主导的形态。

### 2.2 扩展复测（B4：覆盖单调用轮 / 混合大小 / 失败切组）

数据构成（同一份数据并排统计）：8 个脚本化多步任务、24 个呈现轮、
324 次工具调用、87 个工具轮次。

| 类别          | 任务 / 轮 | 构成说明                                                          | 旧「同类相邻」 | 新「按轮聚合」 |      降幅 |
| ------------- | --------: | ----------------------------------------------------------------- | -------------: | -------------: | --------: |
| multi-call    |    4 / 12 | 原始 5 任务形态的多调用轮（3–6 调用混合类型）                     |            180 |             60 |     66.7% |
| failure-split |     2 / 6 | 失败卡切组（成功/成功/失败/成功/成功 同名单轮）+ 原始含失败轮任务 |             57 |             33 |     42.1% |
| mixed-size    |     1 / 3 | 1 / 4 / 2 / 1 调用的轮大小混合                                    |             18 |             15 |     16.7% |
| single-call   |     1 / 3 | 连续 4 个同名单调用轮（单调用轮子集）                             |              6 |             15 | **+150%** |
| **合计**      |    8 / 24 | —                                                                 |        **261** |        **123** | **52.9%** |

p50 / p90 / max：旧 15 / 17 / 17，新 5 / 7 / 7。
（统计行数含每轮最终正文 1 行；新旧同样计入，不影响降幅可比性。）

结论（实测校准）：

- 多调用轮主导样本仍达标（66.7%，复现初次样本 64.9%）。
- 扩展样本总量 **52.9% < 60%**；单调用轮子集 **6→15 行（增 9，+150%）**：
  旧「同名相邻」会跨工具轮合并连续同名单调用，新「按轮聚合」每轮保留 1 行
  轮次身份。这是按轮语义的固有取舍（保留轮次身份优先），不是实现缺陷。
- 按 spec「不达标用实测校准」条款，更新 ADR 0041 验收记录为**分类实测口径**：
  多调用轮类目标仍为 ≥60%，单调用轮子集单列观察、不以旧同类组的合并密度为
  达标条件；**不改变分组设计**（不退化为跨类型连续合并）。
- B2 失败切组单卡片段保留轮组头不改变行数口径（仍为 1 行/片段），本表已覆盖。

复跑命令：

```
pnpm --filter @codexlike/ui exec vitest run --config ../../.scratch/tool-round-grouping/density.config.mjs
```

## 3. 已知边界

- 脚本化任务只产生工具卡与最终正文，不含思考卡/子代理/终端锚点；这些段在
  新旧规则下都各算 1 行，不影响「工具卡按轮聚合」的 A/B 结论。
- 旧任务没有 `tool_round_id`，历史任务行数不会因本特性下降；统计只使用
  实现后新跑（带轮次 id）的数据。
