# 后台任务通知：探索事实与实施导航

2026-12-06。只读源码调查；未读取真实用户数据，未发送真实系统通知。产品规则以 ADR 0043 为准；规格及逐票验收不应引用这里的临时行号。

## 任务事件与收尾

- `packages/desktop/src/tasks/task-ipc.ts`：`registerTaskHandlers` 中 `emit` 经 `liveTasks.accept` 后补 `activityOf` 并向窗口发送。不要在 `accept` 前订阅，否则旧执行或停止后已拒绝事件可能误通知。
- 同模块 `pushTaskEvent` 处理目标等离流事件；`createTaskInputQueues` 的 `onChange` 使用 `acceptQueue` 独立下发，任务排队也有独立 `onChange`。不是所有消息都经过同一个发送函数。检索：`rg -n 'function emit|pushTaskEvent|acceptQueue|onChange' packages/desktop/src/tasks/task-ipc.ts`。
- `beginExecution().end()` 释放执行登记并唤醒输入队列、任务排队；`sendingId` 表示队首正在准备或发送。`assistant-done` 时任务尚未完成此收尾，不能此时直接当作队列最终空闲。检索：`rg -n 'beginExecution|releaseStreamWaiters|sendingId|queues.onIdle' packages/desktop/src/tasks/task-ipc.ts`。
- `packages/desktop/src/tasks/live-tasks.ts`：`accept` 将普通终态映射成 completed/interrupted/failed，Stop 后迟到 done 被转换为 aborted。`compact-finished` 同样是某种操作结束，但不应误当本次普通回复结束。
- 主代理流事件来源为 `packages/agent-core/src/task/agent-task.ts`。`tool-result.isError` 不代表整个执行失败；`assistant-aborted` 不代表用户需要处理的系统异常。

## 用户交互

- `packages/agent-core/src/interaction/controller.ts` 的实际等待发出 `interaction-request`；自动批准通常只发 resolved，不能因兼容审批事件再通知一次。
- 同目录 types 定义 approval/questions、source、pending/resolved/cancelled 及 task/turn/toolCall 身份。使用真实待处理请求集合判断等待期间，不按卡片可见性或每个请求逐条弹。
- 子代理中断可能保留部分报告并标记 completed，不能用 `subagent-report.ok` 判断主任务完成。首版仅通知其实际待回应请求。

## 目标

- `packages/desktop/src/tasks/goal-orchestrator.ts`：`afterTurn` 在普通回合结束后独立完成判定；`pauseIfActive`、`goal-changed` 表达目标停止与完成。
- `packages/desktop/src/tasks/task-ipc.ts` 的 `activityOf` 会让目标验证期间与轮间仍算 running；不要把普通 `assistant-done` 当目标完成。
- 暂停原因并非所有路径都通过事件完整暴露；需区分用户 Stop、回合失败、连续判定不可用、空转、预算及续跑发起失败。必要时补充宿主内部结构化结局，不把文案或所有 paused 状态当异常。
- 既有真实组合测试参考 `packages/desktop/tests/tasks/goal-harness.ts` 与同目录 goal-_-ipc 测试；队列测试参考 input-queue-_-ipc 与 task-queue-*。

## 窗口可见与导航

- `packages/desktop/src/tray/tray-residency.ts` 的 `showMainWindow` 已处理最小化、隐藏启动时延迟最大化、show/focus；复用，不另写一套唤窗逻辑。
- `packages/ui/src/App.tsx` 的顶层 view 决定设置页/工作台；设置页会卸载 WorkspacePage。导航须处理尚未挂载的工作台，避免只修改 activeTaskId 却没打开任务或丢失请求。
- `packages/ui/src/pages/WorkspacePage.tsx` 的 `openTask` 是正常任务打开路径。已有 launchState 是持久现场，不是实时焦点和可见性协议。导航请求需有消费与过期处理，不能靠旧启动现场顶替。
- WorkspacePage 在当前任务终态后会 markViewed，未检查真实窗口焦点；隐藏窗口下 unread 也可能消失。因此本功能不能把 unread 作为发送/免打扰依据，也不顺便重构未读。
- 参考 App/WorkspacePage、任务删除、归档恢复、启动现场与隐藏窗口相关 UI/E2E；确保通知点击不会覆盖未保存的设置、问答和输入队列编辑草稿，继续复用正常导航保存路径。

## 设置与系统外部动作

- 已有类型化 IPC 位于 `packages/desktop/src/shared/ipc.ts`，preload 负责渲染端桥接。设置模块有本地存储、IPC、真实 React UI 三段现成惯例。
- `packages/desktop/src/tray/tray-settings-store.ts` 与 `tray-settings-ipc.ts` 可参考布尔设置验证，但不要机械复制「坏文件回默认」策略造成读取失败后覆盖已有设置。通知配置只包含非敏感偏好，不读取凭据。
- 设置页分类和搜索由 `packages/ui/src/pages/SettingsLayout.tsx` 管理，新增通知入口须接入既有分类/搜索而非只堆孤立开关。
- 生产代码现有的系统提醒只有托盘首次隐藏的 `displayBalloon`；没有任务通知模块。原生发送集中在宿主外部动作 adapter，自动化替换此 adapter，仍走真实任务和导航链路。
- 打包配置 `packages/desktop/scripts/electron-builder.template.yml` 已有 `appId: com.codexlike.app`，输出 NSIS 安装版与 zip 便携版。不要仅凭存在 appId 就声称两种产物的原生通知与点击均可用；实施时核对所用 Electron 版本的官方通知文档及 Windows 身份要求，再实机验证。
- 不要为测试引入未授权后台驻留服务或退出后激活；这些不在设计范围。

## 验证纪律

- 新 worktree 先 `pnpm install --frozen-lockfile`。改主进程、Core 或 UI 后重建再跑 Electron E2E，禁止通过旧 dist 验收新源码。
- 默认测试覆盖真实事件归并、队列/目标/交互到系统发送 adapter 的链路；外部通知替身支持记录请求、失败及触发 click，普通测试不刷用户桌面。
- 本地 mock 模型和隔离 CODEXLIKE_HOME 沿用既有 E2E。原生打包实机验证另列结果，缺少环境据实留为 ready-for-human，不把 mock 通过写成原生投递成功。
- 检查命令直接运行取得退出码，不接 tail 等管道。相关交互面 E2E 必须实跑，逐票记录命令和结果。
