# 02: 普通执行结束与失败通知，合并输入队列连续回复

**What to build:** 普通任务执行结束后用户收到一次可点击的结束通知；有输入队列继续执行时等到真正空闲再提醒。本次执行失败立即提醒，主动停止、可恢复的工具报错和子代理独立结果不制造误报。

**Blocked by:** 01（审批与问答通知、点击返回任务及通知设置）

**Status:** ready-for-agent

依据：父规格的 User Stories 12–13、16–20、21–24、29、32；ADR 0043。上下文见父目录 spec.md、notes.md；开始前读票 01 的交付衔接 Comments。

- [ ] 普通任务本次回复正常结束且真正空闲时发「执行结束」通知，沿用前台免打扰、最小内容、点击导航、分类开关与声音规则。
- [ ] 输入队列有即将执行的消息时不逐次提醒；最后一条回复结束且队列没有继续执行工作时只提醒一次。
- [ ] 队首已取走、正在读取配置或准备发送、sendingId 非空等中间状态不误判为空闲，不因结束与队列变更多路事件重复通知。
- [ ] 本次执行失败立即发「异常停止」，不等待后续排队消息。队列准备或续发失败也不会静默丢失提醒或误报正常结束。
- [ ] 主动 Stop、停止后迟到 done、单次工具出错但 agent 继续运行、子代理独立完成/失败、Compact 结束均不会误发普通完成或失败通知。
- [ ] 目标仍在执行、验证或准备续跑期间，不发普通回复结束通知；目标成果和护栏通知由票 03 接入，不把目标中间回合当普通空闲。
- [ ] 相同执行结局多路重复出现只提醒一次；关闭总开关/对应分类、前台免打扰、后续切离任务或重新开启开关均不补发旧事件。
- [ ] 默认集成回归通过真实任务与输入队列验证至少两条连续排队消息、队首准备阶段、执行失败、用户 Stop 竞态、重复事件、目标中间回合免打扰与分类过滤。
- [ ] 重建产物后实跑相关 Electron E2E，验证后台连续回复只提醒一次、失败及时可见、点击进入真实任务；现有输入队列与停止场景不回归，Comments 记录退出码与结果。

## 衔接要求

必须根据真实执行收尾与队列状态作出判断，不以固定延迟猜测队列已空。与目标暂停相关的执行失败保留稳定关联身份供下一票去重；不要复制另一套错误分类。

完成时向票 03 与票 04 的 Comments 追加执行结局、队列收尾观察点、重复消费防护及相关默认测试/E2E 接入说明。

## Comments

- 2026-12-06：已获用户批准发布，待票 01 完成后实施。

- 2026-12-06 票 01 衔接：系统发送策略在 `packages/desktop/src/notifications/task-notifications.ts#createTaskNotifications`，通过 `registerTaskHandlers({ notifications })` 注入。`emit` 和 `pushTaskEvent` 均在 liveTasks.accept 及 activityOf 归并后调用 observe；当前只处理 interaction-request/resolved，不能在原始 manager 事件前订阅。队列 onChange/执行 end 收尾还需本票接入，尤其 sendingId 已取走但尚未发送不能报空闲。请扩展此共用路径，不另建旁路状态机。
- 2026-12-06 设置契约：`NotificationSettings { enabled, interaction, completion, failure, sound }`（全 boolean），默认前四 true、sound false；`CodexLikeApi.notifications.get/set` 返回 `{ settings|null, error|null, diagnostic|null }`，读取失败不覆盖旧文件。completion/failure 开关已呈现在设置页并持久化，待本票/票03接入行为；发送体只允许任务当时 title + 固定事件类型，silent=!sound。
- 2026-12-06 测试入口：`tests/tasks/notification-ipc.test.ts` 使用真实 goal-harness（真实 SQLite/TaskManager、本地模型），新增 notifications 装配参数；只假系统发送/窗口动作。`e2e/notifications.mjs` 已纳入 all，隔离 CODEXLIKE_HOME+CODEXLIKE_TEST_USER_DATA 时 main 装配 recording adapter；主进程测试边界 `globalThis.codexlikeTestNotifications.records/click(index)/fail`，不构造原生 Notification。重建全部产物再跑 E2E；UI testid 为 notifications-{enabled,interaction,completion,failure,sound} 与 notifications-diagnostic。通知点击经 App pending/onNavigate → Workspace 正常 openTask → acknowledge，勿直接改 activeTaskId 或重放请求。
