# Startup Screen 探索笔记（实现者复用指针）

供多票实现子代理直接复用的代码库定位与约定（按符号名 + grep 定位，不依赖易漂移的行号）。

## 1. 主进程启动装配（`packages/desktop/src/`）

- 入口：`main.ts` 先检查 `isUnsupportedComActivation`，通过后 `void import("./bootstrap")`。
- 核心装配在 `bootstrap.ts` 的 `app.whenReady().then(async () => { ... })`：
  - 单实例锁与测试数据路径（`configureTestDataPaths`、`requestSingleInstanceLock`、`second-instance`）在顶层；`startHidden = shouldStartHidden(process.argv)`。
  - 当前 `themeSettingsStore.get()` 与 `launchStateStore.get()` 均为轻量本地 JSON 读（复用 `storage/json-file.ts`），适合提至 `whenReady()` 最早期，读完即调用 `applyNativeTheme` 与 `createMainWindow`。
  - `WINDOW_BACKGROUND` 定义浅/深窗口底色（`#ffffff` / `#1f1e1c`），与 `packages/ui/src/styles.css` 的 `--canvas` 一致（ADR 0006 / ADR 0028）。
  - 耗时/核心装配项：`createSqliteTaskStore`、`refreshSearchSource`（非致命 catch）、`mcpService.startup()`（阻塞连接全部已配置 MCP server，配置读错 catch 降级；**保持阻塞语义不变**）、`createTaskManager` + 遗留任务恢复、`settleTerminalSessionRowsOnStartup` / `settleTerminalSessionsOnStartup`、全量 IPC handler 注册、`taskRuntime.startInputQueues()`、`taskRuntime.pumpTaskQueue()`。
  - 托盘与退出移交：`createTrayResidency`（`tray/tray-residency.ts`）与 `registerApplicationExit`（`lifecycle/exit-ipc.ts`）。注意 `pendingMaximize: startHidden && launchState?.maximized === true`——若 `second-instance` 在 `trayResidency` 装配前到达，需复用同一套延迟最大化显窗逻辑。
- **导航策略注意（`window/navigation-policy.ts`）**：
  - `documentUrl()` 仅剥离 `hash`、**保留 `search`**，所以不要随意往入口 URL 拼 query 参数以免破坏 `isEntry()` 判定；向渲染端首帧同步注入初始主题优先用 `webPreferences.additionalArguments`（由 `preload.ts` 同步读取暴露）或等价不改入口 document URL 的方式。

## 2. 预加载桥与 IPC 契约（`packages/desktop/src/`）

- IPC 通道与类型集中定义于 `shared/ipc.ts`（`IPC.application` 与 `CodexLikeApi["application"]`）。
- 预加载暴露在 `preload.ts`（`contextBridge.exposeInMainWorld("codexlike", ...)`，`contextIsolation: true`，`nodeIntegration: false`）。
- 来源帧校验先例见 `window/window-controls.ts`（`owned(event)` 校验 `event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame`）与 `lifecycle/exit-ipc.ts`。

## 3. 前端入口、双主题与工作台冷启动（`packages/ui/`）

- 入口静态文档：`packages/ui/index.html`，内联 `<script>` 在模块脚本前同步设置 `document.documentElement.dataset.theme`（当前读 `localStorage.getItem("codexlike.theme")`）并挂本机 dev 诊断错误监听。
- 品牌图标参考：`packages/desktop/build/icon.png`（深藏青圆角矩形内青色 `>` + 薄荷绿 `_`），入口 HTML 可用精简内联 SVG 零延迟呈现。
- 主题 token：`packages/ui/src/styles.css` 的 `[data-theme="light"]` / `[data-theme="dark"]` 与 `lib/theme.tsx`（`ThemeProvider`）。
- 前端挂载入口：`packages/ui/src/main.tsx`（当前在 `import.meta.env.DEV && window.codexlike === undefined` 时动态导入 `./dev/browser-stub`，随后直接调 `window.codexlike.launchState.get().then(render, ...)`）。
  - 注意：`packages/ui/src/dev/browser-stub.ts` 需补齐新增的 `window.codexlike.application` 启动握手字段，避免 `browser-stub.test.ts` 与纯浏览器预览报错。
- 顶层壳与工作台冷启动：
  - `App.tsx` 的 `AppShell` 区分 `view === "workspace" | "settings"`。
  - `WorkspacePage.tsx` 冷启动 `useEffect`（grep `coldStart` / `initialTargetRef`）：并行拉取 `tasks.list()`、`providerProfiles.list()`、`projects.list()`，随后按 `initialTarget` / 回退链调用 `openTask(...)` 或 `startCreateTask(...)`——这是工作台首屏数据就绪的精确收口点（注意 `try / finally` 兜底上报一次就绪，且组件切换回工作台时不重复触发启动加载页）。

## 4. 测试与构建约定

- 构建与测试顺序（见根 `AGENTS.md`）：改 `agent-core` 需先 build；改 `desktop` 或 `ui` 后跑 E2E 前必须全仓 `pnpm build`（`e2e/launch-target.mjs` 会校验 `src → dist` mtime 新鲜度）。
- 检查命令直接运行取退出码，不接 `| tail` 管道。
- E2E 夹具先例：`packages/desktop/e2e/helpers.mjs`（`launchApp`、`closeApp`）、`packages/desktop/e2e/mcp.mjs`（引用 `packages/agent-core/tests/mcp/fixtures/fake-mcp-server.mjs`）、`packages/desktop/e2e/launch-state.mjs`、`packages/desktop/e2e/theme.mjs`。
- 既有单测先例：`packages/desktop/tests/lifecycle/close-to-tray.test.ts`、`packages/ui/tests/window-controls-ui.test.tsx`、`packages/ui/tests/browser-stub.test.ts`。
