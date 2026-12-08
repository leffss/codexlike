# 02: 工作台首屏数据就绪后再退场

**What to build:** 将「启动加载页」的退场时机从「主界面首次挂载」精确推进到「首屏数据完整可交互」（ADR 0046）：主进程发出 `ready` 握手后，前端在全屏加载覆盖层之下挂载主界面（退场前由加载层拦截下层交互），并根据「启动现场」顶层视图决定退场时机——工作台视图须等任务、项目与提供商配置列表拉取完成，且初始「工作台目标」（记住的任务、归档任务、新建任务或目标失效后的回退目标）完成首次加载后再退场；设置页视图在首帧挂载后立即退场。就绪后零人为延迟触发约 150–200ms 透明淡出，淡出结束后彻底移除加载层节点交还焦点；若工作台冷启动拉取意外抛错，兜底触发退场，绝不永久锁死在加载遮罩后。

**Blocked by:** 01: 主窗口提前显窗与启动加载页贯通（核心主链路）

**Status:** done

- [x] 「启动现场」指向工作台且目标为已有任务（含归档任务）时，加载页持续覆盖直到列表拉取与该任务首次加载完成，期间下层不可交互，完成后零延迟简短淡出并彻底卸载
- [x] 「启动现场」指向工作台且目标为「新建任务」或记住的任务已删除触发回退链时，加载页等到最终回退目标就绪后再淡出卸载
- [x] 「启动现场」指向设置页时，主进程就绪且设置页首帧挂载后加载页立即淡出卸载
- [x] 工作台首屏数据拉取发生意外异常时，加载页仍能兜底退场卸载，不永久卡死界面
- [x] 切出工作台进设置页再返回工作台时，不重新出现启动加载页
- [x] 补充前端组件单测覆盖上述工作台任务目标、新建任务/回退目标、设置页目标与首屏异常兜底路径，ui 单测与构建通过

## Comments

### Downstream handoff from Ticket 01 (`13af3dc`)

- **Ready hook already wired**: `StartupGate` (`packages/ui/src/components/StartupGate.tsx`) already manages `overlayPhase: "visible" | "fading" | "hidden"`, keeps the `<App />` wrapper `inert={overlayPhase !== "hidden"}`, and passes a stable, one-shot `onInitialReady` callback to `<App initialView={...} initialTarget={...} onInitialReady={handleInitialReady} />`.
- **Where to hook in**: In `packages/ui/src/App.tsx` (`AppShell`), replace the temporary mount-time `useEffect` calling `onInitialReady` by forwarding a one-shot callback to:
  - `WorkspacePage` when initial view is `"workspace"` (invoke inside the cold-start `useEffect`'s `try/finally` after parallel `tasks.list()` / `providerProfiles.list()` / `projects.list()` AND initial target `openTask(...)` / `startCreateTask(...)` settle; ensure switching back from Settings does not re-trigger or re-show the overlay).
  - `SettingsPage` when initial view is `"settings"` (invoke once on first mount).
- **Testing & DOM hooks**:
  - Overlay test id: `data-testid="startup-screen"`
  - Overlay attributes: `data-phase="booting" | "ready" | "failed"`, `data-overlay-state="visible" | "fading"` (unmounted when `"hidden"`)
  - Fade duration constant: `STARTUP_FADE_DURATION_MS = 180` in `StartupScreen.tsx`; `StartupGate` accepts `fadeFallbackMs` and `renderApp` props for deterministic unit tests.
