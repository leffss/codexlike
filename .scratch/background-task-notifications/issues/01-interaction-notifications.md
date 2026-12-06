# 01: 审批与问答通知、点击返回任务及通知设置

**What to build:** 用户离开任务后，主代理或子代理提出执行审批或对话内交互问答时收到系统提醒；点击可从隐藏窗口或设置页回到对应任务并正常回应。设置中能控制通知分类与声音，偏好跨重启保留。本票贯通真实任务等待、宿主判断、系统通知与 UI 导航，交付可演示的完整链路。

**Blocked by:** None (can start immediately)

**Status:** done

依据：父规格的 User Stories 1–11、21–27、30–32；ADR 0043。先读父目录 spec.md、notes.md 与 decisions.md，符号导航和既有测试惯例见 notes.md。

- [x] 主代理和子代理的真实审批/问答首次进入待回应状态时，按所属任务发「需要回应」通知；自动批准与兼容事件不产生重复提醒。
- [x] 窗口聚焦且正在查看对应任务时免打扰；失焦、隐藏、最小化、查看其他任务、设置页或新建态均正确判断。不得使用 unread 或历史选择替代实际查看状态。
- [x] 同任务仍有待处理请求期间，新增审批/问答不重复提醒；全部处理完后重新进入等待可以再次通知。请求取消也更新等待期间状态。
- [x] 只观察已接受的事件；重复事件、旧执行事件及被 Stop 拒绝的迟到请求不会重复或错误提醒。去重不以系统实际展示为前提。
- [x] 通知仅含当前任务标题与事件类型，不带项目、问答、命令、模型回复或详细错误；发送不抢焦点。
- [x] 点击复用既有唤窗和正常任务打开行为，从设置页切回工作台，工作台尚未挂载也不丢导航；不直接回答或批准，不破坏现有草稿保存行为。
- [x] 设置提供总开关、需要回应/执行结束/异常停止分类开关、声音开关。默认总开关及分类全开、声音关闭，应用级持久化；分类开关对本票已经交付的事件立即生效，其余分类供后续票接入。
- [x] 设置进入既有设置页分类与搜索；读取或保存失败明确可见，不因读失败覆盖已有配置。诊断展示有稳定入口供票 04 补齐。
- [x] 系统发送集中于宿主外部动作 adapter，Agent Core 保持零 Electron 依赖；通知发送失败不阻塞任务或交互。本票交付原生发送基本链路，普通自动化仅替换外部发送及窗口动作。
- [x] 默认回归通过真实隔离存储、任务管理与用户交互验证通知数量、内容、开关、请求合并与点击导航；替身支持记录发送、模拟 click 及发送抛错，不向真实桌面刷通知。
- [x] 重建最终产物后实跑相关 Electron E2E，覆盖主/子代理等待、隐藏窗口、查看其他任务、设置页点击返回；将命令、退出码与实际结果写入 Comments。

## 衔接要求

事件观察须允许后续票接入普通结局、队列收尾与目标状态，避免另建与真实任务脱节的状态机。新能力按行为所需扩展，不先铺无行为通用框架。

完成时向票 02 与票 04 的 Comments 追加接入符号、设置契约、通知发送/点击测试入口和交互定位注意事项；不要只留在实现者报告。

## Comments

- 2026-12-06：用户已确认测试 seam、拆票与发布；本票为当前唯一无阻塞实施入口，尚未实施。

- 2026-12-06 实施：`notifications/task-notifications.ts` 仅消费 `task-ipc.ts` 中 `liveTasks.accept` 已接受的交互事件；按 task/request 身份合并等待期，取消/回应解除等待，自动批准无 request 不提醒。`notification-ipc.ts` 通过真实窗口焦点/可见/最小化及 Workspace 实时上报判断免打扰；设置/新建页上报空展示。原生动作集中在 `native-adapter.ts`，只保留运行期实例 click/close，Windows AUMID 为 `com.codexlike.app`。
- 2026-12-06 设置/导航：`CodexLikeApi.notifications` 提供 get/set、present、pending/onNavigate/acknowledge。设置落 `notification-settings.json`，默认总开关及三分类开启、声音关闭；读取错误显示且阻止覆盖，重新读取可恢复；App 保留导航至 Workspace 挂载后再由正常 openTask 消费，草稿保存路径不变。浏览器 dev stub 已补桥；失败诊断入口 `notifications-diagnostic`。
- 2026-12-06 TDD：逐切片观察到缺设置模块、缺交互通知模块、缺通知 IPC、设置搜索无结果、读取错误不能重试等 red，最小实现后对应 green。默认宿主测试 `pnpm --filter @codexlike/desktop exec vitest run tests/tasks/notification-ipc.test.ts` 退出 0（10 项）；经真实隔离 SQLite/TaskManager、本地模型、用户交互与类型化 IPC 验证等待/取消/重复事件/自动批准/最小内容/前台规则/持久化/损坏配置/发送失败；仅替换系统发送与窗口外部动作。UI 设置测试退出 0（17 项），browser-stub 契约测试退出 0（23 项）。
- 2026-12-06 Electron 验证：最终主进程/UI 重新 `pnpm build` 退出 0 后，`node packages/desktop/e2e/notifications.mjs` 退出 0；真实主代理 write_file 审批 → 系统 adapter 替身 → click → UI 批准 → 继续完成，另覆盖主/子问答合并、当前任务免扰、其他任务、设置页返回及草稿、隐藏/最小化/失焦、旧 click、分类开关/不补发、声音参数与发送故障诊断。失焦用第二原生窗口取得实际焦点变化；Playwright 对异步持久开关采用 click 后等待结果。脚本已纳入 `test:e2e:all`，普通自动化完全不构造 Electron.Notification、不向桌面投递。
- 2026-12-06 默认检查：`pnpm typecheck`、`pnpm lint`、`pnpm check:e2e-locators` 均退出 0（lint 仅既有 8 条 warning）。首次 `pnpm test` 在 Core 无关 git-service「双点前缀合法文件」5 秒超时（906 pass、1 skip）；未改该用例或放宽超时，已单独复跑退出 0（38/38）。首轮正常 hook 的 Core（907 pass、1 skip）与 desktop（741 pass、1 skip）通过，UI 的两条无 window 静态渲染测试发现新增分区直接访问 window；已补与既有分区相同的无窗口降级并针对性复跑。完整默认回归及最终构建由本票正常 pre-commit hook 串行执行，以退出码阻断失败提交；不绕过 hook。
- 2026-12-06 原生投递边界：自动化只能证明 adapter 参数、行为与导航，不证明 Windows banner/Action Center/声音/勿扰。NSIS 与 zip 实机验收、Electron45 COM `-Embedding` 冷激活拒绝及完整退出竞态归票 04，详见其衔接 Comments；本票交付基本原生 adapter，未声称原生验收成功。
