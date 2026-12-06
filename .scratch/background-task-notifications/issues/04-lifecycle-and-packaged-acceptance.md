# 04: 通知生命周期、降级诊断与打包验收

**What to build:** 用户点击旧通知、归档或已删除任务通知时得到正确的当前结果；重启、开关切换和退出不会补发或重放任务。系统通知故障可在设置中排查，且不影响工作。完成跨票组合与 Windows 打包实机验收。

**Blocked by:** 01（审批/问答与设置）、02（普通结局与队列）、03（目标结局）

**Status:** ready-for-human

依据：父规格的 User Stories 23、25–33 及完整 Testing Decisions；ADR 0009、0012、0025、0043。先读父目录 spec.md、notes.md 与前三票衔接 Comments，复用已经交付的通知/导航链路。

- [x] 点击旧请求通知时打开任务当前状态，不重放已处理审批/问答；已归档任务只读查看，不自动恢复；已删除任务提示「任务已删除」，不新建或恢复记录。
- [x] 通知点击覆盖隐藏、最小化、失焦、设置页及工作台尚未挂载情况，沿用正常导航保存草稿与阅读现场。异步查询期间任务归档/删除也不能错误打开旧可执行状态。
- [x] 通知设置跨真实进程重启保留；启动恢复的历史完成、失败、中断、目标暂停与交互取消不补发，之后的新事件照常提醒。
- [x] 切离已发生事件的任务、重新开启总开关或分类开关均不补发；仍在等待期间不因设置切换或界面重挂载再次提醒。
- [x] 系统通知不支持、发送抛错等可检测原因在设置中可见；既有设置读写失败也可见。未知系统投递结果不伪装成成功送达或确定失败，不无限重试或反复弹错误。
- [x] 故障注入验证通知发送、诊断及点击导航失败均不阻塞任务、交互结算或退出；退出期间的迟到事件/点击不得重开执行或干扰退出屏障。
- [x] 关闭主窗口继续驻留并接收新事件提醒；真正退出没有额外通知进程或服务，不实现旧通知冷启动，重启不重放工具。
- [x] 跨票默认回归验证并行任务彼此隔离：一个任务前台免打扰不影响另一个后台任务，任务删除不影响其他任务的去重与导航。
- [x] 新通知专项 Electron E2E 纳入既有全套测试入口；基于最终新鲜构建运行专项、相关设置/队列/目标/退出场景，检查脚本直接取退出码。前三票各自的回归仍进入默认测试。
- [x] 对最终版本完成必要 typecheck、默认测试、lint、ADR/定位器检查与构建，在父目录 acceptance.md 记录每项命令、退出码、运行范围及产物身份；未执行项明确标记，不沿用旧构建成绩。
- [ ] Windows 安装版和便携版分别验证原生通知实际展示、静音/声音、点击定位、托盘驻留、系统通知禁用/勿扰与退出行为；核对当前 Electron 官方要求及应用身份，不能以 mock 成功代替原生验收。
- [x] 无实机、缺少所需产物或受系统策略阻止时，在 acceptance.md 和本票 Comments 写清已验证范围、阻塞原因及剩余人工步骤，未完成的实机项保持未勾选并按需转 ready-for-human，不冒称整票 done。

## 验收记录要求

acceptance.md 区分自动化真实链路（系统动作替身）、Electron 真实窗口导航以及原生 Windows 投递三种证据。人工操作仅限确需用户完成的系统设置或实机步骤，代理能完成的构建与隔离测试继续自行执行。

全部验收满足后逐项勾选本票；前置票不因本票尚有实机项而丢失各自已完成证据。工单整理与 Git 提交分别处理，不提交其他会话已有修改。

## Comments

- 2026-12-06：已获用户批准发布；本票补齐生命周期行为并完成组合验收，不替代前三票各自默认回归及相关 E2E。

- 2026-12-06 票 01 衔接：`notifications/notification-ipc.ts` 提供运行期 pending 导航及 acknowledge、实时 presented task 和设置诊断；App 顶层监听并切回 workspace，Workspace 正常 openTask 消费（先 tasks.view 查存在，缺失本地提示「任务已删除」）。旧 click、设置页重挂、草稿保存和隐藏/最小化均已有真实 Electron E2E；归档/删除竞态、重启与退出全组合请本票继续补。退出 releaseResources 调用 host.close + notifications.close；close 禁用迟到 click 并 best-effort 关闭本次 native 实例，完整 freeze/取消退出/在途事件仍需本票检视。
- 2026-12-06 平台约束（务必读）：`C:/Users/leffss/AppData/Local/Temp/codex-notification-platform-notes-20261206.md`。Electron45.2.3 Notification 构造可自动补快捷方式/COM注册，NSIS 与 zip 都不能凭静态 appId 判成功或失败。本票已显式 `app.setAppUserModelId("com.codexlike.app")`；仅实例 click、未接全局 handleActivation；普通 E2E 完整替换 adapter，不是仅 stub show。
- 2026-12-06 冷激活待本票实施：Electron 的 LocalServer32 可在退出后由旧 toast 发起 exe，并附 `-Embedding`。应在 Windows packaged 的最早 bootstrap、单实例锁/whenReady/任务恢复之前精确拒绝 -Embedding（可兼容 /Embedding、忽略大小写），`app.exit(0)` 且保证后续不初始化；second-instance 也不得因 COM argv 唤窗。勿删用户注册表或快捷方式。可用隔离参数模拟测试快速退出、无窗口/恢复/adapter初始化，但不得写成已实测原生 COM；允许系统短暂创建 exe，保证不回工作台、不恢复或常驻，不宣称系统永不拉起进程。
- 2026-12-06 共用测试/设置：`tests/tasks/notification-ipc.test.ts`、`e2e/notifications.mjs`；`NotificationAdapter.send` 返回 disposer（原生实例保留至运行期 close），recording adapter 的 records/click/fail 仅在隔离测试装配。通知设置 `notification-settings.json` 全局持久；get 返回 `{settings|null,error|null,diagnostic|null}`，读失败不可用默认覆盖，重读可恢复。`notifications-diagnostic` 是稳定诊断入口，当前展示同步发送与原生 failed 检测结果，不声称确定送达。安装版/zip 原生发送、操作中心 click、静音/声音/勿扰需分别实机记录；票01未做真实桌面投递。

- 2026-12-06 票 02 衔接：`createTaskNotifications` 仍是唯一发送策略；新增 `begin(taskId)`、`stop(taskId)`、`settle(taskId, record, idle)` 与 `failure(record, identity)`。accepted `error` 用 **executionId** 消费异常身份；目标因同一执行错误暂停时，传同一 executionId 到 `failure` 即去重（过滤/发送失败也消费，不补发）。目标护栏在成功回合后发生时应另给目标状态变化身份，不能复用已被 assistant-done 消费的 executionId；目标完成与具体暂停原因仍由票 03 接入，不从 paused/中文文本猜测。
- 2026-12-06 票 02 队列收尾：普通 assistant-done 仅形成候选（目标循环中不形成）；`beginExecution.end` 释放登记、唤醒队列后，以及输入队列/任务排队 onChange 都经 `settleNotification` 检查：无宿主执行、目标循环、任务排队、sendingId，且无可继续的输入队列。队首准备与 inflight 清除都覆盖，不用延迟。新准备/执行与 Stop 清候选。输入队列准备失败身份 `queue:${entry.id}`，任务排队准备失败身份 `task-queue:${createdAt}:${position}`；保留条目重试不会重复弹同一失败。容量回压用 `ExecutionCapacityError`，不是异常提醒。
- 2026-12-06 票 02 测试入口：`notification-outcomes-ipc.test.ts` 用真实 TaskManager/SQLite 输入队列/本地模型，涵盖连续两条队列与 profile 准备闸、执行/队列准备失败、Stop 迟到终态、工具失败、子代理完成/失败、Compact 成功/失败、目标验证与续跑准备、分类与前台过滤；共用 goal-harness 默认接真实 SQLite 输入队列，可按需 `enableSubagents`。`e2e/notifications.mjs` 增加连续三轮只发一次、失败不等后续队列、真实点击导航与 Stop，不发送原生系统通知。

- 2026-12-06 票 03 衔接：目标结局入口为 `settleAfterStream` 的真实 `GoalBoundaryResult`，目标完成在 `end()` 前即时调用 `goalCompleted(record, executionId)`，身份 `taskId:goal-completed:executionId`，不受后续队列影响；护栏成功回合使用 `goal-boundary:executionId` 区别于 assistant-done。失败回合及关联 paused 复用 accepted error 的 executionId 去重。续跑/恢复启动失败与编排兜底真正暂停 active 目标才经 `goal-orchestrator.onFailure` 发送，单次内部失败身份 `goal-failure:UUID`，不存在快照重复触发入口。
- 2026-12-06 票 03 恢复/观察点：不订阅 paused/completed 快照猜新结局，只有运行中的编排结果/失败回调能生成目标通知，故启动历史自然不补发；Stop、清除、退出已有抑制，单次 unavailable 与正常续跑安静。IPC `tasks.view().goal.status`、`tasks.messages()` 的 goal-verification、`tasks.execution().running` 与原生替身 `codexlikeTestNotifications.records/click/fail` 是稳定观察点。新测试 `tests/tasks/notification-goal-outcomes-ipc.test.ts`（15 条真实 TaskManager/SQLite/队列测试）进入默认 Vitest；goal-harness 现可注入外部 safeStorage 故障，未替换内部编排。`e2e/notifications.mjs` 新增目标两轮完成→队列续跑、预算护栏与点击不恢复，复用全套入口；通知/目标续跑/预算相关 Electron 场景已实跑。原生投递尚待本票独立验收。

- 2026-12-06 最终软件交付：实现 `8c273f7`，已同步 integration `2686264`。旧请求/归档删除竞态、退出冻结、设置读写失败、COM 参数拒绝及真实进程重启已验证；完整命令、退出码与最终 NSIS/zip SHA256 见 [acceptance.md](../acceptance.md)。安装器仅解包，未安装；Electron 窗口 E2E 完整替换系统通知动作，不能据此声称原生 banner、声音、操作中心或真实 COM 已通过。当前既有开始菜单身份指旧 exe，本轮保持不变；人工需在干净身份环境分别验证安装版与便携版的原生展示、声音、点击、通知禁用/勿扰、托盘及退出。故软件条目已勾选，原生实机项保持未勾选，票保持 ready-for-human，未关单。
