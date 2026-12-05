# 05 验收：源头减量端到端验收与脚本化抽样

- 日期：2026-12-05
- 分支：`codex/sr-05-acceptance`（独立 worktree `ai-agent-worktrees/sr-05`）
- 基线：`integration/source-reduction` tip `9aa839e`（已含票 01–04 全部实现）
- 票面：`.scratch/source-reduction/issues/05-acceptance-and-real-task-sampling.md`
- 口径来源：spec「Testing Decisions → 验收口径」、ADR 0042「验收」、`notes.md` 基线

## 结论摘要

| 验收项                                                         | 结果                                                                                                     |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 脚本化等待场景（持续输出后静默 / 完全静默 / 退出 / output / none / 中断保留） | **通过**（5 场景，见 §1）                                                                                |
| 脚本化 A/B 机制验证（build / test / dev server）               | **通过**：`terminal_read` 13 → 3（−76.9%），总工具调用 16 → 6（−62.5%）；仅机制验证，非真实任务指标     |
| `read_file` 连续投影与重复读脚本观察                           | 脚本断言通过（票 04 测试复跑 12 项全绿）；真实任务重复读下降 20% 属软观察，**本轮未执行**               |
| 真实任务抽样（单命令 `terminal_read` ≤2、总调用相对基线 −25%） | **本轮未执行**：环境无法运行真实模型任务。**不得视为已达成**，待人工按 §3 复测                          |
| 真实应用 e2e（terminal / terminal-restart / tool-result-specials） | **全部通过**，未修改 e2e 脚本或产品代码                                                                  |
| 护栏：全量测试                                               | `pnpm --filter @codexlike/agent-core test` **879/879 通过**（64 文件，41.82s）                            |
| 护栏：脚本化任务成功率 / 耗时                                | 7/7 脚本化任务成功（6 个终端任务 + 1 个 read_file 任务）；耗时观察见 §2.4；真实任务耗时护栏未评估       |
| ADR 0042 设计                                                 | **未改动**；真实任务硬指标以「待人工复测」记录，不以机制验证冒充                                     |

## 环境边界

- 本环境不能运行真实模型任务：需要应用内真实 provider、用户数据与付费 token。
- 本轮**未启动真实应用做真实任务**、**未读写 `~/.codexlike`**、**未调用真实模型 API**。
- 下文所有 A/B 数字都来自 MockLanguageModelV4 的固定脚本 + fake PTY 的真实定时器；属于**机制验证**，不代表真实模型选择、真实命令耗时或真实任务降幅。

## 范围说明

- 两个一次性验收脚本（`wait-modes.acceptance.test.ts`、`sampling.stats.test.ts`）不进入
  产品测试 include（`packages/agent-core` 的 vitest 只收集包内测试），与
  `.scratch/tool-round-grouping/density.stats.test.ts` 先例同构；它们不属于 spec
  「不新建测试 harness」所指的产品测试面。
- `packages/agent-core/src/tools/terminal.ts` 的 `finish` 重构只是把夹紧提示统一
  追加到 output / captured 的实现方式（成功、失败、超时、中断都走同一出口）；
  各结局行为由既有测试（`tests/tools/terminal.test.ts`）证明等价。

## 1. 脚本化等待模式场景（组合栈）

脚本：`.scratch/source-reduction/wait-modes.acceptance.test.ts`
配置：`.scratch/source-reduction/wait-modes.config.mjs`

组合栈：真实 `TerminalSessionManager` + fake `PtyPort`（可注入输出/退出）+ 真实
`createTerminalSessionTools`。断言只对工具结果文本/状态与墙钟耗时。单个场景使用真实
定时器，文件总耗时约 5.1s（<30s）。

运行：

```bash
pnpm --filter @codexlike/agent-core exec vitest run \
  --config ../../.scratch/source-reduction/wait-modes.config.mjs
```

| 场景                          | 脚本化行为                                                         | 断言/结果                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| 持续输出后静默（`idle`）      | 每 300ms 注入一段输出，共 4 段；最后一段约 1.2s 到达               | 最后输出后约 2s 返回（实测 3330ms）；结果含 `step 1`–`step 4` 与「输出已静默 2 秒——会话仍在运行」                      |
| 完全静默（`idle`）            | 不注入任何输出，`timeoutMs: 800`                                   | 等满超时（实测 804ms）；结果含「[暂无新输出——会话仍在运行」与「等待超时」                                              |
| 会话退出                      | 等待中先注入两段输出，再触发 `exit({exitCode: 1})`                 | 退出后立即返回（实测 343ms）；结果含两段输出、「[会话已退出」与「[退出码：1」                                            |
| `waitFor:"output"` / `none`   | `output`：200ms 后注入首段；`none`：已读水位后立即读               | `output` 在首段输出即返回（<1.5s），不追加静默提示；`none` <500ms 返回「[暂无新输出——会话运行中」                       |
| 中断保留输出                  | 等待中先注入 `partial A` / `partial B`，随后 `AbortController.abort()` | 结果 `isError=true`，含两段已读输出与「[已被用户中断，读取未完成——会话仍在运行；以上是中断前已读到的输出]」；会话仍 `running` |

红→绿记录：首场景先按旧语义断言「任一输出即返回（<1000ms）」运行，实测 3333ms
失败；改为新语义「最后输出后静默约 2s 返回」后通过。证明该场景确实能区分
`wait=true` 的旧/新语义，而不是对着实现写同义反复。

## 2. 脚本化 A/B 抽样（机制验证，不是真实任务指标）

脚本：`.scratch/source-reduction/sampling.stats.test.ts`
配置：`.scratch/source-reduction/sampling.config.mjs`
原始结果：`.scratch/source-reduction/sampling-results.json`（仅 `SR_WRITE_SAMPLING=1`
时重新生成，默认运行不写文件）

组合栈：真实 `createAgentTask` + 真实 `createSqliteTaskStore`（落真实 SQLite
`tool_calls`）+ 真实 `createBuiltinTools` / `createTerminalSessionTools` + 真实
`TerminalSessionManager` + fake `PtyPort`；审批 `full-access` 全放行，脚本不会被审批卡住。

两套模型脚本：

- **旧策略等价**：`spawn_terminal` 后用 `terminal_read {waitFor:"output"}` 反复读，每次
  新输出即返回，直到一次空读（`timeoutMs: 500`）后给最终回答。等价于旧 `wait=true`
  每段输出即返回的行为。
- **新策略**：`spawn_terminal` 后用 `terminal_read {wait:true}`（idle）一次；dev server
  按 ADR 0042 路由改用 `waitFor:"output"` 取首段输出，再给最终回答。

三种命令形态：build（约 1.5s 周期性输出后安静）、test（三段 burst 后安静）、
dev server（首段输出后长时间安静）。

运行：

```bash
pnpm --filter @codexlike/agent-core exec vitest run \
  --config ../../.scratch/source-reduction/sampling.config.mjs
```

### 2.1 每命令结果（落库 SQLite `tool_calls`）

| 命令形态   | 策略 | `terminal_read` | 有输出读 / 空读 | 总工具调用 | 命令内耗时（观察） |
| ---------- | ---- | --------------- | --------------- | ---------- | ------------------ |
| build      | 旧   | 7               | 6 / 1           | 8          | 1935ms             |
| build      | 新   | 1               | 1 / 0           | 2          | 3484ms             |
| test       | 旧   | 4               | 3 / 1           | 5          | 1643ms             |
| test       | 新   | 1               | 1 / 0           | 2          | 3230ms             |
| dev-server | 旧   | 2               | 1 / 1           | 3          | 649ms              |
| dev-server | 新   | 1               | 1 / 0           | 2          | 138ms              |
| **合计**   | 旧   | **13**          | 10 / 3          | **16**     | —                  |
| **合计**   | 新   | **3**           | 3 / 0           | **6**      | —                  |

- `terminal_read` 降幅：13 → 3，**−76.9%**
- 总工具调用降幅：16 → 6，**−62.5%**
- 新策略三种命令的单命令 `terminal_read` 均为 **1（≤2 硬指标）**
- 旧策略每个任务末尾恰有 1 次空读（「直到空读」终止依据）；新策略 0 次空读

### 2.2 如何解读

- 上表证明的是**等待语义与路由策略的机制效果**：同一条脚本化命令流，旧策略按增量反复
  读，新策略一次等到静默/首段输出即可。它**不证明真实模型会按新策略路由**，也不证明
  真实任务总调用下降 ≥25%。
- 真实任务里模型可能继续误用 `output`、在静默窗口后再次读取、或命令停顿导致提前返回；
  这些只有真实模型抽样能回答（§3）。
- 本轮未执行真实任务抽样，因此 ADR 0042 的「真实任务总调用相对基线 −25%」**未验证、
  未达成声明**。

### 2.3 `read_file` 观察

脚本化任务对同一文件 `big.ts`（300 行、约 18KB）以同一范围连续读两次，中间无编辑：

| 指标                                       | 结果                                                   |
| ------------------------------------------ | ------------------------------------------------------ |
| `read_file` 调用次数                       | 2                                                      |
| 同参数重复读                               | 1（不会被自动拦截；`read_file` 无机械缓存，符合设计）  |
| 含连续投影提示的结果数                     | 2 / 2（「已显示 … 行；续读用 read_file offset=…」）    |
| 首次投影窗口                               | 第 1–117 行（共 300 行）                               |

连续投影本身由票 04 测试覆盖，本轮复跑
`tests/tools/result-snapshot-budget.test.ts`（12 项）与 `tests/tools/read-file-budget.test.ts`
（17 项）全绿。「真实任务同范围、无编辑重复读下降 20%」是**软观察，本环境未执行**，
不作硬门禁，也不声明已达成。

### 2.4 脚本化任务成功率与耗时观察

- 成功率：7/7（6 个终端 A/B 任务 + 1 个 read_file 任务），全部产出最终回答并落库。
- 耗时：整个抽样文件约 11.8–12.8s。单命令观察见 §2.1。
- 注意：新策略在 build/test 上比旧策略慢约 1.5–1.6s/命令（等 2s 静默窗口的代价），
  dev server 更快（0.14s vs 0.65s）。这是单命令脚本的观察，**不能**直接换算成真实任务
  「总耗时不变差」；真实任务中省下的工具轮次是否抵消静默等待，需要 §3 的真实抽样。

## 3. 真实任务抽样：本轮未执行（待人工）

### 3.1 基线（来自 `notes.md`，2026-12-05，本机 `~/.codexlike/task-workbench.db`）

样本：9 个主任务工具调用 ≥20 次的多步任务，主任务共 **1476 次工具调用**。

| 指标                     | 数值                                                                         |
| ------------------------ | ---------------------------------------------------------------------------- |
| `terminal_read`          | 565（38.3%），其中 `wait=true` 559（98.9%）                                  |
| 同任务同参数完全重复调用 | 524 / 1476（35.5%）                                                          |
| 单会话最高读取           | 199 次（15 分钟 e2e）、88 次（build）、60 次（一次 `pnpm test:e2e:all`）     |
| `run_terminal_command`   | 459（31.1%）；74/486 次请求 `timeoutMs` >120 秒，11 次真超时                 |
| `read_file`              | 126（8.5%）；额外读 56（44.4%），其中 78.6% 是不同 `offset`/`limit` 的分段读 |
| `read_file` 完全被前次范围覆盖 | 30 次，其中 25 次两次读之间无写/补丁                                    |
| 8 KiB 投影截断 `read_file` | 6 / 126（4.8%），2 次触发 `read_tool_result` 补读                          |
| `update_plan`            | 25（1.7%），无连续同参数重复                                                 |
| 子代理工具调用           | 568，93% 是 `run_terminal_command`                                           |

上界估算（notes）：每个会话读取折叠到 1 次，1476 → 935（−36.7%）；终端密集任务
65 → 6（−91%）。该估算不是实测结论。

### 3.2 人工复测步骤（必须真实模型任务）

1. `pnpm test`、`pnpm build` 全绿。
2. 启动 dev server，用真实 provider 跑至少 3 个真实任务：一次 build、一次 test、
   一次 dev server 启动/交互（≥25% 指标要求样本覆盖这三类长命令）。
3. 任务结束后运行：
   ```bash
   node .scratch/source-reduction/stats.mjs
   node .scratch/source-reduction/readfile-stats.mjs
   ```
4. 记录：
   - 每条长命令的 `terminal_read` 次数（目标 ≤2）；
   - 主任务工具调用总数相对 1476 基线的降幅（目标 ≥25%）；
   - 任务成功率不降、总耗时不变差；
   - `read_file` 同范围、无编辑重复读（目标下降 20%，软观察）。
5. 把复测数字追加到本文件；若未达 ≥25%，按实测校准 ADR 0042 验收记录，**不改等待/投影设计**。

## 4. 真实应用 e2e（真实 Electron + 真实 PTY，mock 模型）

先 `pnpm build`，再依次运行（均通过，未修改 e2e 脚本或产品代码）：

| 命令                                                                  | 结果                                                                                                     |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @codexlike/desktop run test:e2e:terminal`               | ✅ 用户侧 + agent 侧链路通过（spawn/read×2/kill、消息流标记行、四工具结果回填）                           |
| `pnpm --filter @codexlike/desktop run test:e2e:terminal-restart`       | ✅ 重启恢复、退出屏障、快照回读、归档确认路径通过                                                         |
| `pnpm --filter @codexlike/desktop run test:e2e:tool-result-specials`   | ✅ 主/子通用卡、分组、计划、终端聚合、委派保存故障可见且状态准确                                         |

说明：e2e 日志中的 `conpty_console_list_agent.js: AttachConsole failed` 是 node-pty
子进程的既有 stderr 噪音，不影响主流程断言与退出码。现有 mock 里的 `wait:true` 调用
在新语义下按 idle 工作；本轮三个场景均未因多等 2 秒静默或重试次数变化失败。

## 5. 护栏

- **全量单测**：`pnpm --filter @codexlike/agent-core test` →
  **64 个测试文件 / 879 项测试全部通过**，41.82s。
- **票 01–04 定向复跑**：`terminal-sessions.test.ts`、`result-snapshot-budget.test.ts`、
  `read-file-budget.test.ts`、`terminal-session-manager.test.ts`、
  `terminal-sessions-task.test.ts` 共 138 项通过。
- **脚本化任务成功率**：7/7（见 §2.4）。
- **真实任务成功率 / 总耗时护栏**：本轮未执行，待 §3 人工抽样。

## 6. 验收口径对照（ADR 0042）

| ADR 0042 验收项                                               | 本轮状态                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 脚本化场景覆盖持续输出后静默、完全静默、会话退出、`output`/`none`、中断保留输出 | **通过**（§1）                                                           |
| 真实任务单命令 `terminal_read` ≤2                              | **未执行**（机制验证中新策略均为 1，但不算真实任务指标）                 |
| 真实任务主任务工具调用相对基线下降 ≥25%                        | **未执行、未声明达成**                                                   |
| 任务成功率不降、总耗时不变差                                   | 单测与脚本化任务无失败；真实任务护栏**未执行**                           |
| `read_file` 投影脚本断言                                       | **通过**（票 04 测试复跑 + §2.3 观察）                                   |
| 真实任务「同范围、无编辑」重复读下降 20%（软观察）             | **未执行**，不作硬门禁                                                   |

**未校准项**：ADR 0042 的真实任务指标保持原口径；本轮没有实测数据，因此不修改验收
记录、不声称达成，也不回退等待/投影设计。

## 7. 复核方式

```bash
# 等待模式组合栈场景
pnpm --filter @codexlike/agent-core exec vitest run \
  --config ../../.scratch/source-reduction/wait-modes.config.mjs

# 脚本化 A/B 抽样（默认只打印摘要，不写文件）
pnpm --filter @codexlike/agent-core exec vitest run \
  --config ../../.scratch/source-reduction/sampling.config.mjs

# 需要重新生成受版本控制的 sampling-results.json（generatedAt/durationMs
# 每次运行都会变）时，显式打开写文件开关：
SR_WRITE_SAMPLING=1 pnpm --filter @codexlike/agent-core exec vitest run \
  --config ../../.scratch/source-reduction/sampling.config.mjs

# 票 04 投影测试
pnpm --filter @codexlike/agent-core exec vitest run \
  tests/tools/result-snapshot-budget.test.ts tests/tools/read-file-budget.test.ts

# 全量
pnpm --filter @codexlike/agent-core test
```
