# 02: 普通执行结束与失败通知，合并输入队列连续回复

**What to build:** 普通任务执行结束后用户收到一次可点击的结束通知；有输入队列继续执行时等到真正空闲再提醒。本次执行失败立即提醒，主动停止、可恢复的工具报错和子代理独立结果不制造误报。

**Blocked by:** 01（审批与问答通知、点击返回任务及通知设置）

**Status:** done

依据：父规格的 User Stories 12–13、16–20、21–24、29、32；ADR 0043。上下文见父目录 spec.md、notes.md；开始前读票 01 的交付衔接 Comments。

- [x] 普通任务本次回复正常结束且真正空闲时发「执行结束」通知，沿用前台免打扰、最小内容、点击导航、分类开关与声音规则。
- [x] 输入队列有即将执行的消息时不逐次提醒；最后一条回复结束且队列没有继续执行工作时只提醒一次。
- [x] 队首已取走、正在读取配置或准备发送、sendingId 非空等中间状态不误判为空闲，不因结束与队列变更多路事件重复通知。
- [x] 本次执行失败立即发「异常停止」，不等待后续排队消息。队列准备或续发失败也不会静默丢失提醒或误报正常结束。
- [x] 主动 Stop、停止后迟到 done、单次工具出错但 agent 继续运行、子代理独立完成/失败、Compact 结束均不会误发普通完成或失败通知。
- [x] 目标仍在执行、验证或准备续跑期间，不发普通回复结束通知；目标成果和护栏通知由票 03 接入，不把目标中间回合当普通空闲。
- [x] 相同执行结局多路重复出现只提醒一次；关闭总开关/对应分类、前台免打扰、后续切离任务或重新开启开关均不补发旧事件。
- [x] 默认集成回归通过真实任务与输入队列验证至少两条连续排队消息、队首准备阶段、执行失败、用户 Stop 竞态、重复事件、目标中间回合免打扰与分类过滤。
- [x] 重建产物后实跑相关 Electron E2E，验证后台连续回复只提醒一次、失败及时可见、点击进入真实任务；现有输入队列与停止场景不回归，Comments 记录退出码与结果。

## 衔接要求

必须根据真实执行收尾与队列状态作出判断，不以固定延迟猜测队列已空。与目标暂停相关的执行失败保留稳定关联身份供下一票去重；不要复制另一套错误分类。

完成时向票 03 与票 04 的 Comments 追加执行结局、队列收尾观察点、重复消费防护及相关默认测试/E2E 接入说明。

## Comments

- 2026-12-06：已获用户批准发布，待票 01 完成后实施。

- 2026-12-06 票 01 衔接：系统发送策略在 `packages/desktop/src/notifications/task-notifications.ts#createTaskNotifications`，通过 `registerTaskHandlers({ notifications })` 注入。`emit` 和 `pushTaskEvent` 均在 liveTasks.accept 及 activityOf 归并后调用 observe；当前只处理 interaction-request/resolved，不能在原始 manager 事件前订阅。队列 onChange/执行 end 收尾还需本票接入，尤其 sendingId 已取走但尚未发送不能报空闲。请扩展此共用路径，不另建旁路状态机。
- 2026-12-06 设置契约：`NotificationSettings { enabled, interaction, completion, failure, sound }`（全 boolean），默认前四 true、sound false；`CodexLikeApi.notifications.get/set` 返回 `{ settings|null, error|null, diagnostic|null }`，读取失败不覆盖旧文件。completion/failure 开关已呈现在设置页并持久化，待本票/票03接入行为；发送体只允许任务当时 title + 固定事件类型，silent=!sound。
- 2026-12-06 测试入口：`tests/tasks/notification-ipc.test.ts` 使用真实 goal-harness（真实 SQLite/TaskManager、本地模型），新增 notifications 装配参数；只假系统发送/窗口动作。`e2e/notifications.mjs` 已纳入 all，隔离 CODEXLIKE_HOME+CODEXLIKE_TEST_USER_DATA 时 main 装配 recording adapter；主进程测试边界 `globalThis.codexlikeTestNotifications.records/click(index)/fail`，不构造原生 Notification。重建全部产物再跑 E2E；UI testid 为 notifications-{enabled,interaction,completion,failure,sound} 与 notifications-diagnostic。通知点击经 App pending/onNavigate → Workspace 正常 openTask → acknowledge，勿直接改 activeTaskId 或重放请求。

- 2026-12-06 交付核销：普通回复只在执行登记释放并完成真实队列收尾后提醒；连续两条排队消息与 profile 准备闸/sendingId 在默认真实宿主集成中覆盖。accepted error 按 executionId 即时异常提醒；输入队列/任务排队准备失败保留消息并提醒，容量回压以结构化类型排除。Stop、迟到终态、工具失败、子代理报告、Compact 与目标执行/验证/续跑均有回归。总开关、对应分类、前台过滤均消费旧事件，无补发；声音与最小内容共用票 01 发送链路。
- 2026-12-06 TDD 记录：先新增普通完成测试（预期通知一条，实际零条，退出 1）再实现；连续队列切片通过后新增执行失败测试（预期异常停止，实际零条，退出 1）再接入 accepted error；任务排队准备失败测试亦先红（零通知，退出 1）再接真实准备结局。未 mock TaskManager/输入队列/目标编排，只替换系统外部动作与本地模型边界，默认 goal-harness 输入队列改用同库独立 SQLite 连接。
- 2026-12-06 验证：通知与输入队列定向 `pnpm --filter @codexlike/desktop test tests/tasks/notification-outcomes-ipc.test.ts tests/tasks/notification-ipc.test.ts tests/tasks/input-queue-ipc.test.ts`（当时 35 tests）退出 0；新增任务排队准备失败单切片退出 0；`pnpm --filter @codexlike/desktop typecheck` 退出 0。最终 `pnpm build` 退出 0 后串行实跑 `test:e2e:input-queue`、`test:e2e:input-queue-pause`、`test:e2e:interrupt`、`test:e2e:notifications`，全部退出 0。通知场景验证后台连续三轮只发一条、失败时后续队列仍运行、点击打开真实任务、Stop 无通知；用隔离记录 adapter，未向真实 Windows 发送通知。完整默认检查由本次正常 commit hooks 串行执行。
- 2026-12-06 下游：票 03/04 Comments 已追加共用结局方法、失败去重身份、目标护栏应另取身份、队列明确收尾观察点与默认/E2E 入口。原生安装/便携投递和完整生命周期仍按票 04 验收。
