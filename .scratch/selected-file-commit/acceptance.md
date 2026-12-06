# 勾选文件提交：跨票验收记录

日期：2026-12-06。状态：实现、组合验证、最终审查修复及独立复核完成；五票与规格已关单。

最终产品修复提交为 `c184460`，合入集成分支后为 `607be20`；两者 `packages` tree 均为 `fc25b9fff266d2860b403a2160a5f03b0a843729`。最终检查共 2606 passed、2 明确 skip（core 907／desktop 731／UI 968），三个相关真实 Electron 场景通过。Standards 原 P3 与 Spec 原 P2 均获原审查代理独立复核确认解决，增量无新增明确问题；原始发现及复核记录见 [REVIEW.md](REVIEW.md)。本次最终关单只修改文档，不改变已验证产品树。

## 基线与隔离

05 工作树 `codex/selected-commit-05` 先完成 `pnpm install --frozen-lockfile`（exit 0），再从 `74278a1` 快进合入集成 `920aad1`（exit 0），未重置分支。可复核 `git rev-parse b9fb510:packages` 与 `git rev-parse 920aad1:packages` 均为 `2235f9d8cae60d5a764c460dc30fd9c3f060e9a5`：01–04 最后已验证产品树完全相同。04 的 core 901 passed + 1 Windows skip、desktop 731 passed + 1 既有 skip、UI 968 passed、类型/lint/build/changes 成功作为基线；05 新增改动另行验证。

全部 Git 场景使用临时仓库及测试 Git 身份；Electron 使用临时 home、临时任务数据库和本地 HTTP mock Provider Profile。未读取真实用户配置／凭据，未调用付费模型。hooks 测试仅安装在临时仓库中。工作树协调只约束本应用的执行准入，不保证任意外部写入下的事务性。

## 验收矩阵

以下链接指向可执行测试及明确测试名称；不是仅以 mock 返回成功替代 commit tree/index 断言。

| 行为                                | 证据与实际观察                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 所选整文件、未选部分暂存            | [GitService 实仓库](../../packages/agent-core/tests/git/git-service.test.ts)「提交所选完整版本并保留未选部分暂存」断言 HEAD 所选完整正文、未选 HEAD 原文、原 index blob/assume-unchanged 标志与磁盘；[changes Electron](../../packages/desktop/e2e/changes.mjs) 真实提交后分别读取未选 README 的 HEAD/index/磁盘三版本。                                                                         |
| 新增/修改/删除/范围内 rename/子目录 | 同一 GitService 文件「子目录支持新增、删除、范围内重命名及特殊文件名」验证实际 tree 与范围外 index；「提交 untracked + 修改」验证哈希/最终状态。[selectedDiff](../../packages/agent-core/tests/git/selected-diff.test.ts) 覆盖相同选择的新增/删除/rename patch 与字面路径、二进制及超大输入边界。                                                                                                |
| 跨范围 rename                       | GitService 子目录用例将已提交文件移出范围，检查 blockedReason 并拒绝普通提交，不产生半个 rename。                                                                                                                                                                                                                                                                                                |
| 特殊 Git 状态/恢复                  | 05 新增 GitService `it.each(merge,rebase,cherry-pick)`，真实制造三种操作冲突，确认禁止普通提交、diff 可读，再用外部 `--abort` 恢复 HEAD，重新检查并实际提交；已有 MERGE_HEAD 标记用例检查空选择/越界拒绝及特殊操作禁用。                                                                                                                                                                         |
| 默认选择/计数/diff 独立             | [RailPanel UI](../../packages/ui/tests/rail-diff-refresh-ui.test.tsx)「默认不选，查看 diff 不勾选」与 changes Electron 的 checkbox/计数/空选择禁用。                                                                                                                                                                                                                                             |
| 内容变化/新文件/消失/rename         | RailPanel 刷新逐文件 fingerprint 失效保留未变选择；GitService 已选消失/内容改变拒绝；changes Electron 实际改同路径内容、新建未选文件，局部取消且草稿保留。                                                                                                                                                                                                                                       |
| 分支/HEAD/index                     | GitService `it.each(content,index,branch,HEAD)` 和 [真实 Git IPC](../../packages/desktop/tests/git/selected-commit-ipc.test.ts) 的 repository invalidation；RailPanel repositoryState/branch 刷新清空选择；Electron 外部 switch 后清空并编辑核对。                                                                                                                                               |
| 任务切换/晚到提交/重启              | RailPanel「task selections survive returning and unmount」按任务保留并保护当前任务；[消息 UI](../../packages/ui/tests/selected-message-ui.test.tsx) 切换/返回及过期请求；changes 完整关闭/启动 Electron 后选择为空，goal-continuation 重启回看原记录。                                                                                                                                           |
| 可信宿主检查                        | selected-commit-ipc 拒绝伪造/错任务凭证、空范围，真实复核文件，成功退休旧凭证；生成同样校验可信范围。                                                                                                                                                                                                                                                                                            |
| 消息仅所选 diff/用量                | selected-commit-ipc 本地 HTTP 捕获正文证明未选内容及任务历史缺席，并核对真实任务用量；changes 捕获实际生成请求中 README 与其两种暂存/磁盘正文均不存在。                                                                                                                                                                                                                                          |
| 晚到 HTTP/范围/编辑确认             | selected-commit-ipc held HTTP 期间实际改磁盘，响应后拒绝过期消息但计入 usage；消息 UI deferred IPC 覆盖同范围重请求、范围变化、手改和切任务的晚到成功/错误/finally；changes 内容/分支变化后保留草稿、真实重新编辑确认再实际提交。                                                                                                                                                                |
| 同树子目录/等待回应/独立 Worktree   | [任务 IPC 组合](../../packages/desktop/tests/tasks/task-queue-ipc.test.ts)「同树子目录的真实运行与等待问答阻止IPC提交，独立Worktree不互锁」使用真实 manager/本地 HTTP/临时 linked Worktree，另一树可实际提交；changes 在另一子目录活动时验证可勾选、按钮原因及直接 IPC 拒绝，活动结束再提交。                                                                                                    |
| hook 在途/重复提交/输入唤醒         | 同一任务 IPC 文件 TCP 栅栏真实 pre-commit hook：第二次 commit 拒绝、send 不执行、hook 拒绝后原输入自动发出且 HEAD 不变；首条/后续输入保序只执行一次。                                                                                                                                                                                                                                            |
| 任务排队/取消                       | 同一任务 IPC 文件「提交等待保留全局FIFO队首」验证等待队首不被绕过，移除队首后独立工作区后继推进；已有准备中 Stop/删除/归档竞争继续保持原契约。                                                                                                                                                                                                                                                   |
| 目标续跑/取消/释放                  | [goal-controls IPC](../../packages/desktop/tests/tasks/goal-controls-ipc.test.ts) 提交期 goalResume 等待、Stop 撤销、release 后再恢复；目标 verifying/轮间准备保持占位拒绝提交。[goal-continuation Electron](../../packages/desktop/e2e/goal-continuation.mjs) 多轮/验证/队列互锁及重启；[input-queue-pause Electron](../../packages/desktop/e2e/input-queue-pause.mjs) 用户暂停/插话/恢复语义。 |
| 存活终端                            | 05 扩充 changes：真实 `terminals.create` 创建用户 PTY，刷新后提交仍可用；实际 commit 后该会话仍 running，最后由测试显式 kill 收尾。                                                                                                                                                                                                                                                              |
| 正常 hooks/原暂存/外部修改/不重试   | GitService 真实 hooks 覆盖正常参数/cwd/stdin、无 HEAD、拒绝一次、候选/磁盘改写、真实 index 外部改写、post-index-change 委托、reference-transaction gate、已创建提交后的 index.lock 不删除及后置 warning。任务 IPC hook barrier 证明失败后应用准入释放；消息 UI 验证错误不重试且仍可手写。                                                                                                        |
| 最终 cleanup 故障                   | 05 [真实提交回归](../../packages/agent-core/tests/git/commit-cleanup.test.ts) 仅在 OS 文件系统删除边界注入 EBUSY；Git 真正创建提交并更新 index 后，仍返回 committed:true + 真实 hash + 警告，tree 正确且只有一次提交；真实 pre-commit 原拒绝与 cleanup EBUSY 同时出现时，保留原拒绝原因且 HEAD 不新增。未将 OS 故障注入宣称为已实测所有 Windows 占用情形。                                       |

## 本票增补与执行记录

05 的必要修复：最终 `rmSync(temp)` 在 finally 抛错会遮掉已创建的提交。通过批准的 `GitService.commitSelected` seam，真实 Git + 文件系统清理故障注入先复现 EBUSY（exit 1），再最小修复为在已成功结果上附加清理警告（exit 0）。不撤销真实提交或工作区，不自动重试。首次正常 commit 因 finally 内重抛 cleanup 异常违反 no-unsafe-finally 被 lint 拒绝（exit 1），未形成提交；随后清理错误只附加返回 warning、原操作异常保持原样，双重失败回归及 lint 均 exit 0。最终产品源码再次冻结统一 build 并复验受影响的 changes。另新增三种真实特殊操作恢复测试、存活终端 Electron 组合及用户 README 说明。

命令均直接执行并读取进程退出码，没有 `tail` 或吞退出码的管道。

| 命令                                                                                                                                                        | 结果                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm build`（合入后初次）                                                                                                                                  | exit 0，统一 core/desktop/UI。                                                                                                 |
| `pnpm --filter @codexlike/desktop run test:e2e:changes`（初次）                                                                                             | exit 0，含消息/范围复核/同树保护/实际 commit/index/重启。                                                                      |
| `pnpm --filter @codexlike/desktop run test:e2e:goal-continuation`（初次）                                                                                   | exit 0，含重启恢复。                                                                                                           |
| `pnpm --filter @codexlike/agent-core test -- tests/git/commit-cleanup.test.ts`                                                                              | 修复前 exit 1（EBUSY 遮掉成功），修复后 exit 0（1 passed）。                                                                   |
| `pnpm --filter @codexlike/desktop run test:e2e:input-queue-pause`（修复源码后、重建前）                                                                     | exit 1，freshness guard 正确拒绝旧 core dist；未计作通过。                                                                     |
| 三个 Git 定向文件并跑                                                                                                                                       | exit 1：39 passed、1 Windows skip、既有空选择/特殊标记用例超 5000ms；未改超时或跳过断言，后续串行复验。                        |
| `pnpm --filter @codexlike/agent-core test -- tests/git/git-service.test.ts`                                                                                 | exit 0，37 passed，72.68 秒。                                                                                                  |
| `pnpm --filter @codexlike/agent-core test -- tests/git/commit-cleanup.test.ts tests/git/git-service.test.ts tests/git/selected-diff.test.ts --maxWorkers=1` | exit 0，40 passed + 1 Windows skip，79.45 秒；不修改全局 worker 或超时。                                                       |
| `pnpm build`（最终产品源码冻结后）                                                                                                                          | exit 0，完整 core/desktop/UI；随后不并行重建 core。                                                                            |
| `pnpm check:adr` / `pnpm check:e2e-locators`                                                                                                                | 各 exit 0。                                                                                                                    |
| 新增存活终端组合的首次 changes                                                                                                                              | exit 1：刷新后立即读取 isEnabled 时仍处 loading，可信 token 正在复核；测试改为等待按钮恢复后断言，不修改产品保护或增加 sleep。 |

真实 Git 命令有进程启动成本；单文件本身约 73 秒，并跑时既有 5000ms 用例出现一次超时，串行 79 秒通过。此记录不把超时归因给其他工作树或其他代理；全仓正常检查仍按仓库默认配置执行。

最终冻结构建上的 `pnpm --filter @codexlike/desktop run test:e2e:changes`、`test:e2e:goal-continuation`、`test:e2e:input-queue-pause` 均 exit 0。changes 包含真实用户 PTY 存活、实际提交后仍 running、显式 kill 收尾；两项重启观察分别在 changes 和 goal-continuation 内完成。

正常 `git commit` 的 pre-commit 依次执行 `check:adr`、`check:e2e-locators`、`lint`、`lint-staged`、`typecheck`、`test`、desktop build、UI build，全部 exit 0 后才形成此提交。全仓结果：core 906 passed + 1 Windows symlink skip；desktop 731 passed + 1 既有 skip；UI 968 passed。未设置 HUSKY=0、未使用 --no-verify 或更改检查配置。

## 限制与审查边界

本机 Windows 新建文件 symlink 因 EPERM 明确 skip；不能宣称已验证 POSIX 链接行为。原有 desktop skip 保留。未运行全部 Electron 套件或打包发行验证，本票聚焦改动面板、目标续跑、输入队列暂停及相关重启组合；changes 与 goal-continuation 均已列入 desktop `test:e2e:all`，input-queue-pause 保留现有专项脚本。全量单测不替代本票真实 Electron。

通过的 Electron 运行仍有非致命日志：终端显式 kill 收尾时 node-pty 的 ConPTY console-list helper 报 `AttachConsole failed`；goal-continuation 关闭应用时一次在途 git:status 读取遇到已 finalized 的 SQLite statement。两者未使场景失败；终端在提交后存活、最终提交/index、目标/队列和重启断言均已通过。本票不据此宣称整个终端适配器或退出期日志已无问题。

任意外部编辑器、既有终端及其他 Git 客户端仍可能并发写入；应用不提供跨进程全局锁。hooks 或外部修改不会被无条件回滚。本节为验收实现时的限制；后续审查修复与最终关闭见下方及 REVIEW.md。

## 最终双轴审查修复验证（2026-12-06）

基线 `a9f3669`；[REVIEW.md](REVIEW.md) 分 Standards / Spec 记录原始发现与处理。P2：合法 `..notes` 被父目录前缀误判而使整个 status 失败，在已确认的真实 GitService seam 先红灯复现，再改为完整父目录段判断。status / selectedDiff / commitSelected 回归证明合法名可列出、检视及单独提交，普通未选文件保留。P3：四个发送分支复用一个 `QueueEnqueueInput` 快照，保留准入、await 与占位顺序。

所有重型命令串行执行，直接取退出码：真实 Git/清理/selected-diff/workspace 安全四文件 50 passed + 1 既有 Windows 文件 symlink skip（exit 0，87.13 秒）；宿主准入/真实 Git IPC/输入队列/任务排队/目标/live-task 九文件 116 passed（exit 0，92.34 秒）；全仓 typecheck 与 lint 各 exit 0（lint 8 个既有 warnings）。产品源码冻结后统一 `pnpm build` exit 0，再分别实跑 Electron changes、goal-continuation、input-queue-pause，全部 exit 0。changes 现有完整 fixture 改为合法 `..notes`，保留真实写盘、消息生成、范围复核、commit/index、存活终端及重启断言；goal-continuation 同样验证重启。

边界未扩大：父目录越界、绝对路径与链接 realpath 校验保留，既有 workspace 安全回归全过；文件 symlink 的 Windows skip 不代表 POSIX 行为已验证。changes 终端 kill 收尾仍有既有非致命 ConPTY AttachConsole failed 日志；不在本轮泛化修复。未跑全部 Electron 或打包发行。本次不更改 05/spec 状态，最终关闭由父代理处理。
