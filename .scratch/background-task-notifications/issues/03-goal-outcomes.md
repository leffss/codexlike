# 03: 目标完成与异常暂停通知，合并关联故障

**What to build:** 目标模式只在真正完成或因异常需要用户处理时提醒。中间回合和完成判定未通过后的正常续跑保持安静；目标完成后即使输入队列立即继续执行，也立即提醒成果。

**Blocked by:** 02（普通执行结束与失败通知，合并输入队列连续回复；其前置票 01 必须已完成）

**Status:** done

依据：父规格的 User Stories 14–18、21–24、29、32；ADR 0035、0043。上下文见父目录 spec.md、notes.md；开始前读票 02 的结局分类与队列衔接 Comments。

- [x] 目标实际转为已完成时立即发「目标已完成」通知，沿用执行结束分类、最小内容、免打扰及点击规则。
- [x] 完成判定通过后，即使普通输入队列立即续发，目标完成通知也不被吞掉；目标完成后新消息最终结束属于后续普通工作，不与目标成果混为一件事。
- [x] 中间 assistant-done、验证中、判定未通过后的续跑、单次判定不可用但仍继续运行均不发完成或异常通知。
- [x] 预算受限、空转未达成、连续判定不可用导致暂停、执行或续跑发起失败等需要用户处理的停止发异常通知，内容只有任务标题与可辨认的事件类型。
- [x] 用户主动暂停、Stop、清除目标与应用退出收尾不作为异常通知；原因采用真实结构化结局，不从中文文案或 paused 状态单独猜测。
- [x] 同一回合失败及其触发的目标暂停只发一次异常通知，目标重复状态快照或重复消费不重复发送。
- [x] 重启恢复的暂停或完成历史不补发，正常恢复后新发生的目标事件仍能提醒；本票不改变目标自动续跑、预算优先序或输入队列规则。
- [x] 默认集成回归通过真实目标编排、任务管理及队列验证上述结局与竞态，覆盖目标完成后队列开跑、失败后关联暂停和用户 Stop 后迟到事件。
- [x] 重建产物后实跑相关目标 Electron E2E，验证只提醒最终成果、护栏停止及时提醒、通知点击不恢复目标；Comments 记录命令、退出码与结果。

## 衔接要求

如现有目标事件缺乏可靠暂停原因，补充最小的宿主内部结局表达，不给用户引入新目标状态，不新增模型调用或通知持久日志。

完成时向票 04 的 Comments 追加目标结局身份、异常合并规则、启动恢复过滤方式及跨票测试入口。

## Comments

- 2026-12-06：已获用户批准发布，依赖票 02 的普通执行结局与重复防护完成后实施。

- 2026-12-06 票 02 衔接：`createTaskNotifications` 仍是唯一发送策略；新增 `begin(taskId)`、`stop(taskId)`、`settle(taskId, record, idle)` 与 `failure(record, identity)`。accepted `error` 用 **executionId** 消费异常身份；目标因同一执行错误暂停时，传同一 executionId 到 `failure` 即去重（过滤/发送失败也消费，不补发）。目标护栏在成功回合后发生时应另给目标状态变化身份，不能复用已被 assistant-done 消费的 executionId；目标完成与具体暂停原因仍由票 03 接入，不从 paused/中文文本猜测。
- 2026-12-06 票 02 队列收尾：普通 assistant-done 仅形成候选（目标循环中不形成）；`beginExecution.end` 释放登记、唤醒队列后，以及输入队列/任务排队 onChange 都经 `settleNotification` 检查：无宿主执行、目标循环、任务排队、sendingId，且无可继续的输入队列。队首准备与 inflight 清除都覆盖，不用延迟。新准备/执行与 Stop 清候选。输入队列准备失败身份 `queue:${entry.id}`，任务排队准备失败身份 `task-queue:${createdAt}:${position}`；保留条目重试不会重复弹同一失败。容量回压用 `ExecutionCapacityError`，不是异常提醒。
- 2026-12-06 票 02 测试入口：`notification-outcomes-ipc.test.ts` 用真实 TaskManager/SQLite 输入队列/本地模型，涵盖连续两条队列与 profile 准备闸、执行/队列准备失败、Stop 迟到终态、工具失败、子代理完成/失败、Compact 成功/失败、目标验证与续跑准备、分类与前台过滤；共用 goal-harness 默认接真实 SQLite 输入队列，可按需 `enableSubagents`。`e2e/notifications.mjs` 增加连续三轮只发一次、失败不等后续队列、真实点击导航与 Stop，不发送原生系统通知。

- 2026-12-06 票 03 实施：`settleAfterStream` 消费真实 `GoalBoundaryResult`，在注销执行登记/唤醒队列前发送目标完成；护栏仅接受 `blocked`、`verification-unavailable`，回合失败复用 accepted error 的 executionId。`goal-orchestrator.onFailure` 仅在续跑/恢复启动失败或编排兜底真正把 active 目标暂停时触发，用户已暂停/清除及退出不触发；不改六态、模型调用、预算优先序与队列规则。
- 2026-12-06 TDD：逐切片先见缺失目标完成、预算/空转/连续不可用、续跑准备失败、系统凭据解密失败的红灯再最小实现。`pnpm --filter @codexlike/desktop test tests/tasks/notification-goal-outcomes-ipc.test.ts` 最终退出码 0，15 条通过；真实 TaskManager/SQLite/输入队列/目标编排，仅替换外部通知、系统 safeStorage 与本地模型。另覆盖失败关联暂停去重、重复快照、Stop/清除/退出迟到判定、重启历史暂停、新完成、总开关/分类/前台过滤、发送失败隔离及点击导航。
- 2026-12-06 Electron：`pnpm build` 退出码 0 后 `pnpm --filter @codexlike/desktop run test:e2e:notifications` 退出码 0（最终源码再次重建后复跑通过），目标中间回合安静、完成后队列继续仍立即提醒、后续普通工作独立提醒、预算护栏及时提醒、点击仍预算受限不恢复。`test:e2e:goal-continuation` 退出码 0（首次在集成测试重建 core 后被产物新鲜度检查拒绝，重建后通过）；`test:e2e:goal-budget` 首跑恢复按钮矩阵瞬态失败，原样独立复跑退出码 0，未改测试/放宽；退出时偶见既有 git:status 已关闭 statement 日志，无对应断言失败。所有系统通知均完整替换为 recording adapter，未刷真实桌面、未访问真实凭据或数据。原生安装版/便携版投递留票 04。

- 2026-12-06 最终新鲜构建的 `pnpm --filter @codexlike/desktop run test:e2e:goal-idle` 退出码 0（空转阈值、队列释放及重启保留未达成）。提交使用正常串行 hooks，覆盖 ADR/定位器/lint/格式/typecheck/默认测试/最终 desktop 与 UI 构建。
