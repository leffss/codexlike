# 04: 启动加载页真实 Electron E2E 验收与启动回归

**What to build:** 新增真实 Electron 隔离启动的「启动加载页」端到端验收场景，验证主窗口提前显窗、慢主进程装配覆盖、首屏就绪退场、未就绪中途关闭直接退出、`--hidden` 静默启动跳过加载页以及深色主题空缓存首帧无闪白；将新场景接入桌面包 E2E 脚本，并实跑既有启动相关 E2E 场景确认全量零回归。

**Blocked by:** 02: 工作台首屏数据就绪后再退场, 03: 加载期中止退出、静默启动唤出与致命故障兜底

**Status:** done

- [x] 正常冷启动 E2E：验证按「启动现场」尺寸与主题提前显示主窗口，启动加载页无窗口控制按钮、无阶段文案，就绪后自动淡出卸载且工作台直接可交互
- [x] 慢主进程装配 E2E（复用延时 fake MCP server 夹具）：验证主进程等待 MCP 启动期间主窗口已可见并停留在启动加载页，MCP 启动完成后自动淡出进入工作台且 MCP 工具可用
- [x] 加载期中途关闭 E2E：慢启动尚未就绪时关闭窗口，验证应用进程直接退出而不是隐藏驻留托盘
- [x] 开机静默启动（`--hidden`）E2E：验证窗口保持隐藏、不展示启动加载页
- [x] 深色主题空缓存首帧 E2E：仅预置深色主题配置且清空渲染缓存启动，验证加载页首帧即为深色主题，无浅色闪白
- [x] 新场景接入桌面包 E2E 脚本，实跑本场景及既有启动/窗口/托盘/主题/MCP 相关 E2E 场景全部通过（遵循先全仓 build、直接取退出码不接管道）

## Comments

### Downstream handoff from Ticket 02 (`31a4211`)

- **DOM / testid signals**:
  - Overlay container: `[data-testid="startup-screen"]` (single node throughout boot — static `#startup-screen-boot` from `index.html` is removed synchronously in `StartupGate`'s `useLayoutEffect` on React mount).
  - Attributes on `[data-testid="startup-screen"]`:
    - `data-phase="booting" | "ready" | "failed"`
    - `data-overlay-state="visible" | "fading"` (node is completely detached/unmounted once fade finishes — wait for `locator('[data-testid="startup-screen"]').waitFor({ state: "detached" })` to confirm interactive readiness).
  - Underlying app wrapper (`StartupGate`'s `<div className="h-full" inert={overlayBlocking}>`): carries the `inert` attribute during both `"visible"` and `"fading"` phases, and drops `inert` simultaneously when `[data-testid="startup-screen"]` unmounts.
- **Fade timing**:
  - `STARTUP_FADE_DURATION_MS = 180` (`opacity` transition `180ms`), with a fallback unmount timer at `200ms` in `StartupScreen.tsx`.
  - Zero artificial minimum hold delay: workspace transitions to `"fading"` once `tasks.list()` / `providerProfiles.list()` / `projects.list()` and initial target (`openTask` / `startCreateTask`) settle; settings view transitions immediately on first mount.
- **Pitfalls for E2E**:
  - Asserting `[data-testid="startup-screen"]` detached guarantees both first-screen data load and `inert` removal are complete.
  - Navigating Workspace ↔ Settings after initial startup never re-mounts `[data-testid="startup-screen"]`.

### Downstream handoff from Ticket 03 (`15ac28a`)

- **IPC Channels**:
  - `IPC.application.startupState` = `"application:startup-state"`
  - `IPC.application.startupChanged` = `"application:startup-changed"`
  - `IPC.application.quitOnStartupFailure` = `"application:quit-on-startup-failure"` (exposed at `window.codexlike.application.quitOnStartupFailure()`; validates main-window mainFrame and rejects unless `coordinator.state().phase === "failed"`).
- **DOM / `data-testid` Selectors (Error State)**:
  - Overlay root: `[data-testid="startup-screen"]` — attributes `data-phase="booting" | "ready" | "failed"`, `data-overlay-state="visible" | "fading" | "hidden"`. Switches `role="status"` → `role="alert"` when `failed`.
  - Error container: `.startup-screen__error.startup-screen-no-drag` (applies `-webkit-app-region: no-drag`).
  - Readable error text: `[data-testid="startup-error-message"]`.
  - Quit button: `[data-testid="startup-quit-button"]` (text: `关闭应用`).
  - No window controls (`window-minimize` / `window-maximize` / `window-close`) are rendered in `booting` or `failed` states.
- **Early Close Behavior**:
  - Closing the main window before `ctx.handoff(...)` aborts remaining startup steps, runs LIFO cleanups (including `mcpService.shutdown()` aborting in-flight stdio MCP connects), skips tray/exit-barrier registration, destroys window, and exits process directly.
- **`--hidden` Silent Startup Behavior**:
  - Window is created with `show: false` and `pendingMaximize = startHidden && launchState?.maximized === true`.
  - Under `--hidden`, renderer loads in hidden window; once Phase 2 finishes (`ready`), `fadeFallbackMs` (`200ms`) unmounts overlay while hidden — revealing via tray later shows ready workbench directly.
- **Fatal Error Trigger for E2E (no test-only hook needed)**:
  - Creating a directory at `<CODEXLIKE_HOME>/task-workbench.db` before launch causes `createSqliteTaskStore` in Phase 2 to throw a real uncaught SQLite open error, naturally driving the `failed` state so `[data-testid="startup-error-message"]` and `[data-testid="startup-quit-button"]` can be verified in real Electron if desired.
- **Pitfalls**:
  - Run `pnpm build` after any desktop/ui source change before launching Electron E2E (`launchTarget` checks `src → dist` mtime freshness).
  - In E2E early-close tests using a slow fake MCP server, Playwright's `app.firstWindow()` resolves as soon as the early main window is created (during `booting`) — verify `[data-testid="startup-screen"][data-phase="booting"]` is visible before triggering close, then wait on `electronApp.process()` / `close` event to confirm the process actually exits rather than staying resident in tray.
