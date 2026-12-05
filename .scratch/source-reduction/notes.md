# 探索笔记：source-reduction（D. 源头减量）

## 验收基线（2026-12-05，本机 `~/.codexlike/task-workbench.db`）

样本：9 个主任务工具调用 ≥20 次的多步任务，主任务共 **1476 次工具调用**。

| 指标                           | 数值                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------- |
| `terminal_read`                | 565（38.3%），其中 `wait=true` 559（98.9%）                                  |
| 同任务同参数完全重复调用       | 524 / 1476（35.5%）                                                          |
| 单会话最高读取                 | 199 次（15 分钟 e2e）、88 次（build）、60 次（一次 `pnpm test:e2e:all`）     |
| `run_terminal_command`         | 459（31.1%）；74/486 次请求 `timeoutMs` >120 秒，11 次真超时                 |
| `read_file`                    | 126（8.5%）；额外读 56（44.4%），其中 78.6% 是不同 `offset`/`limit` 的分段读 |
| `read_file` 完全被前次范围覆盖 | 30 次，其中 25 次两次读之间无写/补丁                                         |
| 8 KiB 投影截断 `read_file`     | 6 / 126（4.8%），2 次触发 `read_tool_result` 补读                            |
| `update_plan`                  | 25（1.7%），无连续同参数重复                                                 |
| 子代理工具调用                 | 568，93% 是 `run_terminal_command`                                           |

上界估算：每个会话的读取折叠到 1 次，1476 → 935（−36.7%）；终端密集任务 65 → 6（−91%）。

根因：终端会话是持久 PTY shell，命令结束只返回提示符、会话不退出；`terminal_read` 的 `wait=true` 在任一新增输出时返回，一条有限长命令被拆成几十上百个工具轮次。ADR 0033 的「长命令不用反复轮询」在实现里没有兑现。

## 关键符号

- `packages/agent-core/src/tools/terminal-sessions.ts`：`terminal_read` 工具定义（`grep -n 'name: "terminal_read"' packages/agent-core/src/tools/terminal-sessions.ts`）、等待循环 `readWithWait`（`grep -n "async function readWithWait" packages/agent-core/src/tools/terminal-sessions.ts`）、`TERMINAL_USAGE_POLICY`（`grep -n "export const TERMINAL_USAGE_POLICY" packages/agent-core/src/tools/terminal-sessions.ts`）、`spawn_terminal` / `terminal_write` 描述（`grep -n "SPAWN_TERMINAL\|name: \"terminal_write\"" packages/agent-core/src/tools/terminal-sessions.ts`）。
- `packages/agent-core/src/terminal/manager.ts`：`spawn`（`grep -n "spawn(request" packages/agent-core/src/terminal/manager.ts`）、`read` 水位与 `waiters`（`grep -n "waiters" packages/agent-core/src/terminal/manager.ts`）、`finishSession`（`grep -n "function finishSession" packages/agent-core/src/terminal/manager.ts`）。PTY 经 `PtyPort` 注入，`process.onExit` 只在 shell 退出时触发；无命令完成信号。
- `packages/agent-core/src/tools/result-snapshot.ts`：`TOOL_RESULT_TEXT_BUDGET = 8192`（`grep -n "export const TOOL_RESULT_TEXT_BUDGET" packages/agent-core/src/tools/result-snapshot.ts`）、`projectToolResult`（`grep -n "export function projectToolResult" packages/agent-core/src/tools/result-snapshot.ts`）、`captureToolResult`（`grep -n "export function captureToolResult" packages/agent-core/src/tools/result-snapshot.ts`）、`read_tool_result` 定义（`grep -n 'name: "read_tool_result"' packages/agent-core/src/tools/result-snapshot.ts`）。
- `packages/agent-core/src/tools/terminal.ts`：`run_terminal_command` 定义（`grep -n 'name: "run_terminal_command"' packages/agent-core/src/tools/terminal.ts`），一次性进程、阻塞到退出；输出 30k 字符截断；超时默认/上限来自 `execution-settings.ts`。
- `packages/agent-core/src/task/execution-settings.ts`：`DEFAULT_COMMAND_TIMEOUT_SECONDS = 30`、`DEFAULT_MAX_COMMAND_TIMEOUT_SECONDS = 120`，设置层上限 1800 秒；`DEFAULT_MAX_TOOL_ROUNDS = 200`（`grep -n "DEFAULT_COMMAND_TIMEOUT_SECONDS\|DEFAULT_MAX_COMMAND_TIMEOUT_SECONDS\|DEFAULT_MAX_TOOL_ROUNDS" packages/agent-core/src/task/execution-settings.ts`）。
- `packages/agent-core/src/task/agent-task.ts`：每回合 system prompt 拼装点（`grep -n "TERMINAL_USAGE_POLICY" packages/agent-core/src/task/agent-task.ts`）；子代理侧在 `subagent.ts`（`grep -n "TERMINAL_USAGE_POLICY" packages/agent-core/src/task/subagent.ts`）。
- 现有相关测试：`packages/agent-core/tests/tools/terminal-sessions.test.ts`、`tests/tools/result-snapshot-budget.test.ts`、`tests/tools/read-file-budget.test.ts`、`tests/terminal/terminal-session-manager.test.ts`、`tests/terminal/terminal-sessions-task.test.ts`。

## 已定决策（ADR 0042）

- `terminal_read` 等待模式：`none`（默认立即）、`output`（有新输出即返回）、`idle`（看到输出后静默 2 秒；等待期间完全无输出则等到超时；会话退出立即返回）。`wait=true` 改为 `idle` 别名。
- 超时：`output` 默认 10 秒/上限 60 秒；`idle` 默认 60 秒/上限 10 分钟；超时返回已累积输出 + 仍在运行；中断保留已读输出；已退出会话立即返回。
- 路由：短命令 `run_terminal_command`；有限长命令 `spawn_terminal` + `terminal_read waitFor:"idle"`；交互/后台用 `output`。`run_terminal_command` 120 秒上限不提高；夹紧时提示改用会话 + `idle`。
- `read_file`：仅对 `read_file` 超 8 KiB 时保留连续前缀窗口（约 7 KiB 正文）替代前 12 条裁切；不新增 `version`、不做机械读取缓存；描述增加「未变化不要重读」引导。
- 默认开启、无设置开关、无数据迁移；主任务与子代理共用工具层；不加运行时硬预算。

## 现状约束

- 会话是持久 PTY，命令结束 ≠ 会话退出；`exit` 不能作为命令完成信号。
- 管理器只有输出水位、`waiters` 与 shell 退出事件；没有 OSC 133 / 提示符解析，无法精确检测命令完成。`idle` 是启发式信号，结果必须明确「会话仍在运行」。
- `terminal_read` 当前对 `timeoutMs` 上限夹到 60 秒；模型常传 300000–600000，实际被静默夹紧。
- `read_file` 无缓存/版本；大文件 2000 行、128 KiB 输出、8 MiB 扫描上限。
- 工具结果投影 8 KiB 对 `read_file` / `grep` / `glob` / `apply_patch` 取前 12 条；`read_file` 的 12 条是逐行裁切，信息损失大。
- 没有通用「同工具+同参数」去重；只有 200 工具轮次上限兜底。

## 验证命令

- 构建：`pnpm --filter @codexlike/agent-core run build`
- 终端/投影相关单测：`pnpm --filter @codexlike/agent-core exec vitest run tests/tools/terminal-sessions.test.ts tests/tools/result-snapshot-budget.test.ts tests/tools/read-file-budget.test.ts tests/terminal/terminal-session-manager.test.ts tests/terminal/terminal-sessions-task.test.ts`
- 全量 agent-core：`pnpm --filter @codexlike/agent-core test`
- desktop e2e（终端交互面）：`pnpm --filter @codexlike/desktop run test:e2e:terminal`、`test:e2e:terminal-restart`；消息流锚点：`test:e2e:process-segments`
- 统计复测：`node .scratch/source-reduction/stats.mjs`、`node .scratch/source-reduction/readfile-stats.mjs`

## 已知风险

- `idle` 的 2 秒静默窗口会在正常构建停顿处提前返回；结果标注「会话仍在运行」，模型可继续等待。若真实任务频繁误判，再调大窗口。
- `wait=true` 改为 `idle` 是破坏性语义变更；交互式场景最多多等 2 秒，需要检查现有测试与提示词中的 `wait=true` 预期。
- `read_file` 的引导是软约束，调用数下降不保证；验收只设观察值。
- 中断时保留已读输出需要调整 `readWithWait` 的返回值契约，不能只返回 `"aborted"`。
- 旧任务的 `terminal_read` 锚点与历史数据不迁移；新行为只影响新跑任务。
