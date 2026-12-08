# 03: 加载期中止退出、静默启动唤出与致命故障兜底

**What to build:** 补全「启动加载页」在异常与特殊启动模式下的完整生命周期行为（ADR 0046 / ADR 0025）：在主进程完成装配并将控制权正式移交「托盘驻留」与「退出屏障」之前，用户通过任务栏关闭或 `Alt+F4` 关闭窗口时直接中止启动、安全清理已打开资源并退出进程（不隐藏到托盘、不弹退出确认），移交后恢复既有托盘驻留行为；「开机启动」（`--hidden`）静默装配期间若收到第二实例激活，复用统一的显窗与延迟最大化恢复逻辑，显出窗口后自然承接启动加载页直至就绪，而后台隐藏态已完成装配后再点托盘打开则直接呈现已就绪工作台；主进程核心初始化抛出未捕获致命错误（如本地数据库无法打开）时，进入 `failed` 状态且阻止后续托盘与退出屏障接管，加载页原地切为简洁错误态，展示可读错误原因与不可拖动的「关闭应用」按钮（点击经专用退出通道直接退出进程），同时保证搜索配置解密失败、单个 MCP 连接失败等非致命错误仍维持既有降级。

**Blocked by:** 01: 主窗口提前显窗与启动加载页贯通（核心主链路）

**Status:** done

- [x] 主进程装配完成并移交托盘驻留前，关闭主窗口直接中止后续启动步骤、清理已分配资源并退出进程，不进入托盘驻留；移交完成后点击关闭恢复 ADR 0025 隐藏到托盘语义
- [x] `--hidden` 静默启动保持窗口隐藏、不展示启动加载页；静默装配尚未结束时收到第二实例激活，显窗并正确补全延迟最大化，承接启动加载页直至就绪；后台隐藏态完成装配后再显窗直接可见就绪工作台
- [x] 主进程核心初始化抛出未捕获致命异常时，启动协调器切入 `failed` 态并附带可读错误信息，不继续注册托盘驻留或覆盖窗口关闭语义
- [x] 搜索配置解密失败、单个 MCP 服务连接失败等非致命异常仍维持既有降级，正常进入 `ready` 与工作台
- [x] 渲染层收到 `failed` 状态时，启动加载页原地切换为简洁错误态（展示可读原因与不可拖动的「关闭应用」按钮），点击按钮触发退出通道直接退出进程
- [x] 补充主进程生命周期单测（中途关闭中止、移交边界、`--hidden` 延迟最大化唤出、致命失败与关闭退出）及前端错误态单测，desktop / ui 全量单测与构建通过

## Comments

### Downstream handoff from Ticket 01 (`13af3dc`)

- **State machine already supports `failed`**: `StartupState` in `packages/desktop/src/lifecycle/startup.ts` (re-exported via `@codexlike/desktop/ipc`) already defines `{ phase: "failed"; error: string }`, and `startup.markFailed(error)` is terminal and notifies `startup-ipc.ts`.
- **Main-process hooks in `packages/desktop/src/bootstrap.ts`**:
  - `startup = createStartupCoordinator()` is created at the top of `app.whenReady()`, right before `createMainWindow(themePreference, launchState, startup)`.
  - Attach the pre-handoff `win.on("close", ...)` abort handler right after `createMainWindow` and detach it cleanly when handing off to `createTrayResidency` + `registerApplicationExit` (and skip tray/exit registration if startup was aborted or failed!).
  - For `--hidden` second-instance activation before `trayResidency` exists: `bootstrap.ts` currently falls back to `win.show(); win.focus();` without `pendingMaximize`; share a single show/pendingMaximize helper between the pre-tray `second-instance` path and `createTrayResidency`.
  - Keep non-fatal `.catch(...)` blocks for `refreshSearchSource()` and `mcpService.startup()` intact; wrap Phase 2 fatal initialization in `try/catch` to call `startup.markFailed(error)` and skip tray/exit handoff.
- **IPC & Preload**:
  - `IPC.application` already has `startupState` and `startupChanged`. When adding the fatal-error quit channel (e.g., `IPC.application.quitOnStartupFailure` or similar), remember to update BOTH `packages/ui/src/dev/browser-stub.ts` AND `packages/ui/tests/browser-stub.test.ts` (if event-aliased) — `browser-stub.test.ts` enforces 100% IPC table coverage.
  - Follow `registerStartupIpc`'s `owned(event)` check (`event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame`).
- **UI error state & drag region**:
  - `StartupGate` already passes `state={bootState}` (`StartupState`) into `<StartupScreen>`.
  - `packages/ui/index.html` already includes `.startup-screen-no-drag, .startup-screen-no-drag * { -webkit-app-region: no-drag; }` so the error message container and 「关闭应用」 button inside `StartupScreen` won't be blocked by the full-page drag region.
- **Pitfall to watch**: Do NOT append query parameters to the entry URL in `createMainWindow` (`window/navigation-policy.ts` keeps `search` in `isEntry()`). Initial theme uses `webPreferences.additionalArguments` (`formatInitialThemeArg` / `parseInitialThemeArg`).
