# 勾选文件提交：探索笔记

调查日期：2026-12-05。仅记录源码事实、接入点和实施风险；产品行为以 decisions.md 与 spec.md 为准。以下均未在本轮执行测试，不代表已验证机制可行。

## 代码导航

| 关注点         | 位置与符号                                                                                                                | 当前事实／注意事项                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Git 行为       | packages/agent-core/src/git/git-service.ts：GitService、createGitService、commitAll、workspacePrefixInRepo、diffFile      | 当前 commitAll 全量 add -A；status 子目录过滤但提交不限范围；diff 比较 HEAD 与磁盘，状态类型合并 index/workdir |
| 文件展示与勾选 | packages/ui/src/components/RailPanel.tsx；pages/WorkspacePage.tsx：selectedChangePath                                     | 当前选择仅检视 diff，不能用它代替提交集合                                                                      |
| 提交 UI        | packages/ui/src/components/GitActions.tsx：commit、generateMessage                                                        | 当前无选择参数；仅以局部忙态禁用，未按宿主执行态保护                                                           |
| 刷新           | packages/ui/src/lib/use-git-status.ts：sameStatus、readStatus                                                             | 每 5 秒及聚焦刷新；同路径／类型可能沿用旧 diff，需内容复核                                                     |
| Git IPC        | packages/desktop/src/git/git-ipc.ts：registerGitHandlers；shared/ipc.ts；preload.ts                                       | 校验任务存在和消息，未限制执行态；生成用所有状态文件列表                                                       |
| 消息生成       | packages/agent-core/src/git/commit-message.ts：buildCommitMessagePrompt、generateCommitMessage                            | 当前采用任务记录和文件名列表，不读取选中 diff；需改为明确选择及有界 diff，保留 usage                           |
| 执行准入       | packages/desktop/src/tasks/task-ipc.ts：registerTaskHandlers、sendMessage 调用；task-queue.ts：createTaskQueueCoordinator | 直发、任务排队准备后的同步占位都需调查；不能只守一条 IPC 路径                                                  |
| 输入队列       | packages/desktop/src/tasks/input-queue.ts                                                                                 | 与任务排队不同；提交释放后须按既有语义唤醒，不丢失／重放消息                                                   |
| 目标续跑       | packages/desktop/src/tasks/goal-orchestrator.ts                                                                           | 覆盖普通执行到完成判定、下一轮续跑等窗口；不得让暂停语义改变                                                   |
| 现有共享提示   | packages/desktop/src/tasks/workspace-sharing.ts：sameWorkspaceDirectory、workspaceSharing                                 | 只比较真实目录相同，不能直接当 Git 工作树级保护                                                                |
| 装配           | packages/desktop/src/main.ts：registerTaskHandlers、registerGitHandlers                                                   | 需要共享宿主协调事实，但不能把 Electron 依赖引入 core                                                          |

验证性搜索：rg -n 'commitAll|workspacePrefixInRepo|diffFile' packages/agent-core/src/git/git-service.ts。
执行入口搜索：rg -n 'sendMessage|pump|gate|isRunning|start' packages/desktop/src/tasks。

## 已有测试入口

- packages/agent-core/tests/git/git-service.test.ts：真实临时仓库，现有 status／diff／commitAll 先例。当前提交测试未覆盖选择、部分暂存与子目录提交范围。
- packages/ui/tests/rail-diff-refresh-ui.test.tsx：检视路径刷新、任务切换、迟到请求和同路径 diff。
- packages/desktop/e2e/changes.mjs：真实 Electron 改动面板、生成消息、提交与外部变化；需要新增选择场景并更新旧“提交全部”假设。
- packages/desktop/package.json：既有 test:e2e:changes 对应脚本、全套 test:e2e:all 以及目标、队列、审批专项；新增脚本须检查是否纳入套件。
- 测试用户数据、Git 配置和模型凭据必须隔离；不访问真实 ~/.codexlike，不运行真实仓库 hooks，不调用真实付费模型。

## 约束与实现前必须验证的风险

1. 未选文件包括已暂存和部分暂存。比较 index 的实际内容和标志，不只比较 status 显示文本；保留与 HEAD 相对的语义不能等同于复制一份旧 index 就万事大吉。
2. 用路径选择提交仍需调查已有暂存、rename、hook 与初始无 HEAD 仓库的 Git 行为；不得未经试验选定某种命令为最终策略。
3. hooks 可以编辑／暂存文件，也可能在提交已创建后输出错误。区分提交结果与后置失败，不能自动重复提交；不无条件还原 hook 的改动。
4. 外部索引变化、Git 自身 index.lock 与应用内执行互斥是不同机制。不要删除不属于本次操作的锁文件，不把读取时校验当跨进程锁。
5. 同 Git 工作树的多个子目录共享 index；独立 Worktree 即便 common-dir 相同也有各自 HEAD／index，不能相互误锁。
6. 跨范围 rename 的源路径和目标路径都要检查；只按新路径过滤会丢失越界事实。删除不能依赖文件仍存在；路径传参应支持空格、中文和以连字符开头的合法文件名，拒绝路径逃逸。
7. 文件检视、勾选、生成消息与提交的版本关系需要清楚；先确定可信检查状态的归属，不靠前端自己报“未变化”。
8. 终端会话可能继续写入；仅存活不阻止提交不等于安全证明。仍执行内容复核并明确外部并发保证的限度。
9. 提交占用与排队／输入队列／目标续跑交互要有释放和唤醒；不能持有占用等待永远无法结束的执行，不能通过忙轮询补救。
10. 票 01 需提供基础提交前校验及可扩展的宿主接入；票 02 负责完整刷新生命周期；票 03 补齐执行准入互斥。各切片未集成前不声明全功能可交付。

## 构建与验证

- 新 worktree 先 pnpm install --frozen-lockfile，之后再跑任何检查。
- core 源码改变后重建 core dist；相关 Electron E2E 前构建 desktop 与 UI 最新产物。
- 直接运行检查并取退出码，不接 tail 等管道。一般检查为 pnpm typecheck、pnpm lint、pnpm test；脚本实际名称以 package.json 为准。
- 交互面变化必须实跑相关 Electron E2E；跨票最终集成补同树互斥、原暂存保留、hooks、重启、消息晚到等组合场景。
- 本轮仅文档，无构建或测试结果。
