# 03：同 Git 工作树执行保护与提交互斥

**What to build:** 同一个 Git 工作树内，任务活动阻止界面提交，提交期间暂缓新执行／续跑，结束后正常恢复；不同 Worktree 仍可并行。用户看到明确原因，消息和排队顺序不丢失。

**Blocked by:** 01（勾选文件提交闭环与原暂存保留）

**Status:** done

依据：已定稿规格与决策；宿主执行准入、输入队列、任务排队和目标续跑定位见 [探索笔记](../notes.md)。不能将 UI 禁用视作真正互斥。

- [x] 按真实 Git 工作树识别共享提交状态；同树不同子目录被保护，独立 Worktree 不因共享 common-dir 被误锁。
- [x] 当前或其他同树任务执行、等待审批／问答、目标正在续跑时，界面显示原因并禁用提交；仍可看 diff 与勾选，不自动停止任务。
- [x] 主进程在提交准入时复核活动事实；旧 UI 或直接宿主调用不能穿透。
- [x] 提交准入与同树新执行／续跑准入不能互相穿透检查窗口；提交期间第二次界面提交被拒绝。
- [x] 覆盖普通直发、新任务首条、任务排队启动、输入队列自动发出和目标后续迭代，不能只守当前任务的一条发送路径。
- [x] 提交期间到来的执行意图仅暂缓，不丢文本、不重复发出；释放后按照既有队列／目标语义唤醒，不能新增会改变 FIFO 或暂停含义的暗规则。
- [x] 独立 Worktree 任务正常运行；只有终端会话存活不阻止提交，也不杀开发服务器或用户终端。
- [x] 成功、失败、前置拒绝和 hook 拒绝等路径均释放本次占用并唤醒可继续工作；不遗留永久禁用。
- [x] 外部编辑器、已有终端和其他 Git 客户端不被宣称受应用锁保护，提交前内容／仓库复核继续有效。
- [x] 宿主级回归覆盖两个子目录竞争、不同 Worktree、等待回应、目标续跑及队列在提交前后唤醒；用可控事件协调真实竞争窗口，不能以 sleep 或单个布尔 mock 代替。
- [x] UI 原因与宿主结果一致；相关真实 Electron 多任务／目标／排队组合场景实跑通过，既有任务并发与队列语义不回归。

## Comments

- 2026-12-05 票 01 交接：提交宿主入口仍是 `registerGitHandlers` 的 `IPC.git.commit`，已改为 `taskId,message,paths,checkToken`；可信 `checks` snapshot map 位于宿主注册函数内。core `commitSelected` 负责所有 Git 操作及最后 hooks gate。请在宿主提交入口准入后持有实际工作树级占用、整个 await commitSelected 的 finally 释放；不要把 Git 临时 index/真实 index.lock 当应用任务执行互斥。`GitStatus.blockedReason` 目前仅特殊 Git 操作，可扩展显示执行保护但不要覆盖 core 的禁用原因。当前尚无执行准入保护，UI 局部 busy 不能代替本票。

- 2026-12-05：依赖 01 的提交入口与操作结果约定，不依赖 02 的选择记忆。代码涉及队列和目标多个入口，必须先画清准入与释放顺序，再改现有协调处，不新增通用调度框架。

- 2026-12-06 实现与验证：`main.ts` 为 taskRuntime / Git IPC 装配同一个 `createWorktreeAdmission`。异步以 `git rev-parse --absolute-git-dir` + realpath 准备工作树身份（非 common-dir），随后同步复查 `management.execution` 的真实活动事实和提交 owner；提交准入持有到 `commitSelected` 与失败复核的 finally。状态原因只补充 core 未提供原因的情况，保留 02 的 HMAC `readCheck`、凭证 epoch 和刷新复用语义。
- 2026-12-06 执行路径：普通直发按任务串行接受准备结果，提交期借用既有输入队列；满员先经原 taskQueue.gate 保持全局 FIFO，内部输入/任务队首等待原 dispatch Promise；暂停期间插话、目标恢复、目标后续轮、implementPlan 和 compact 在实际占位前等待并同步复查。释放只重泵，不调用带插话完成副作用的 onIdle；release 重泵撞在途 pump 时保留一次唤醒。Stop、goal clear、归档/删除、任务队首 abort 和退出停止令等待失效，目标恢复等待发生在 active transition 之前。
- 2026-12-06 TDD 证据：先出现 Git IPC 活动禁用原因缺失红；新任务首条提交期 `execution.running=true` 红；满员且提交期首条 `activity.queued=false` 的 FIFO 红；各 slice 实现后绿。真实临时仓库 / manager / IPC 回归覆盖同树子目录问答、linked Worktree 独立提交、TCP 栅栏真实 pre-commit hook 在途二次提交拒绝/输入暂缓/hook 拒绝后自动继续、提交期首条和后续输入保序、FIFO 等待队首移除、目标恢复 Stop 取消、目标 verifying 与两轮 profile 栅栏窗口拒绝提交。
- 2026-12-06 最终定向：desktop test 的 selected-commit-ipc、task-queue-ipc、goal-controls-ipc、goal-continuation-ipc、input-queue-ipc、implement-plan-ipc 六文件共 77 tests，exit 0；desktop typecheck exit 0；pnpm lint exit 0（既有 8 warnings）；pnpm build exit 0。整合 ff8af12 后真实 Electron changes（含两票组合复核、同树子目录活动原因/禁用、直接 IPC 拒绝、结束后实际 commit/未选暂存保留/重启清空）、goal-continuation、input-queue-pause 均 exit 0；构建后执行 E2E，未并行重建 core。
- 2026-12-06 边界：协调仅约束应用内执行准入；外部终端、编辑器和其他 Git 客户端仍可写入。终端存活未加入 management.execution，也不终止用户终端；core 的内容与仓库复核继续承担外部并发检测。本票不宣称完成 04 消息生成或 05 的整套跨票矩阵。

- 2026-12-06 正常 pre-commit 全仓回归补充：首次 core 900/900 通过，desktop 仅 workbench-ipc 的删除抢先发送用例因首个输入新增微任务而提前返回不同错误字样。保留首个 send 原有同步准备入口，仅有前一个准备 Promise 时才串联后续输入；沿用既有“已移除”契约，且保持后续输入顺序。该现成失败用例作为红，修复后与原六个定向文件一起复验；未改测试断言或绕过 hooks。

- 2026-12-06 补充红绿结果：归档先于准备完成的既有用例随后发现通用取消原因覆盖了原“归档”提示；取消等待保留归档/已移除的具体原因后，与 workbench-ipc 合计七文件 107 tests 全绿（exit 0）。首个输入保留同步入口，后续输入仍串联，既有删除/归档竞争用例断言保持原样。
