import { isUnsupportedComActivation } from "./lifecycle/notification-activation";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  safeStorage,
  screen,
  shell,
  type IpcMainInvokeEvent,
} from "electron";

import {
  createAgentResourceSnapshot,
  createBrowserTaskManager,
  createBrowserTools,
  createBuiltinTools,
  createTaskManager,
  createSqliteTaskStore,
  createTavilySearchSource,
  createTerminalSessionManager,
  createWorktreeService,
  hasModelOf,
  resolveModelOf,
  type SearchSource,
} from "@codexlike/agent-core/node";

import {
  createProfileStore,
  type ProfileStore,
  type SafeStorageLike,
} from "./profiles/profile-store";
import { registerProviderProfileHandlers } from "./profiles/profile-ipc";
import { registerFileHandlers } from "./files/file-ipc";
import { registerGitHandlers } from "./git/git-ipc";
import { createWorktreeAdmission } from "./git/worktree-admission";
import { createSearchSettingsStore } from "./search/search-settings-store";
import { registerSearchSettingsHandlers } from "./search/search-settings-ipc";
import {
  createTerminalSettingsStore,
  resolveTerminalShell,
  type TerminalSettings,
} from "./terminal/terminal-settings-store";
import { registerTerminalSettingsHandlers } from "./terminal/terminal-settings-ipc";
import { createNodePtyPort } from "./terminal/node-pty-port";
import { ensureGitBashInitFile } from "./terminal/git-bash-init";
import { registerTerminalSessionHandlers } from "./terminal/terminal-session-ipc";
import {
  aliveSessionCount,
  persistExitedSessionSnapshots,
  recordTerminalSessionEvent,
  settleTerminalSessionRowsOnStartup,
  settleTerminalSessionsOnStartup,
} from "./terminal/terminal-lifecycle";
import { createOpenerSettingsStore } from "./openers/opener-settings-store";
import { createOpenerLauncher } from "./openers/opener-launcher";
import { registerOpenerHandlers } from "./openers/opener-ipc";
import {
  createThemeSettingsStore,
  isThemeName,
  type ThemeName,
  type ThemeSettingsStore,
} from "./theme/theme-settings-store";
import { formatInitialThemeArg } from "./theme/initial-theme-arg";
import { createDisplaySettingsStore } from "./display/display-settings-store";
import { registerDisplaySettingsHandlers } from "./display/display-settings-ipc";
import {
  createLaunchStateStore,
  isLaunchView,
  isWorkbenchTarget,
  type LaunchState,
  type LaunchStateStore,
} from "./launch-state/launch-state-store";
import {
  MIN_WINDOW_SIZE,
  resolveLaunchBounds,
} from "./launch-state/display-geometry";
import { trackWindowLaunchState } from "./launch-state/window-save";
import { registerNotificationHandlers } from "./notifications/notification-ipc";
import { createTaskNotifications } from "./notifications/task-notifications";
import {
  createNativeNotificationAdapter,
  createRecordingNotificationAdapter,
} from "./notifications/native-adapter";
import { registerTaskHandlers } from "./tasks/task-ipc";
import { createSqliteInputQueueStore } from "./tasks/input-queue-store";
import { createSqliteTaskQueueStore } from "./tasks/task-queue-store";
import { registerApplicationExit } from "./lifecycle/exit-ipc";
import {
  createStartupCoordinator,
  type StartupCoordinator,
} from "./lifecycle/startup";
import { registerStartupIpc } from "./lifecycle/startup-ipc";
import {
  createStartupLifecycle,
  type StartupLifecycle,
} from "./lifecycle/startup-lifecycle";
import { configureTestDataPaths } from "./lifecycle/test-data-paths";
import {
  createTraySettingsStore,
  type TraySettings,
} from "./tray/tray-settings-store";
import { registerTraySettingsHandlers } from "./tray/tray-settings-ipc";
import { shouldStartHidden, syncLoginItem } from "./tray/login-item";
import { createTrayResidency, type TrayResidency } from "./tray/tray-residency";
import { registerWindowControls } from "./window/window-controls";
import { registerNavigationPolicy } from "./window/navigation-policy";
import {
  createWindowRevealer,
  type WindowRevealer,
} from "./window/window-revealer";
import { taskScreenshotDir } from "./tasks/screenshots";
import { createComputerUseTool } from "./computer-use/tool";
import {
  createSubagentSettingsStore,
  type SubagentSettings,
  type SubagentSettingsStore,
} from "./subagents/subagent-settings-store";
import { createAgentSettingsStore } from "./execution/agent-settings-store";
import { registerAgentSettingsHandlers } from "./execution/agent-settings-ipc";
import { IPC } from "./shared/ipc";
import { normalizeModelInput } from "./shared/model-value";
import { createMcpStore } from "./mcp/mcp-store";
import { createMcpService } from "./mcp/mcp-service";
import { createMcpOAuth } from "@codexlike/agent-core/node";
import { createMcpOAuthVault } from "./mcp/mcp-oauth-vault";
import { createWorkspaceMcpStore } from "./mcp/workspace-mcp-store";
import { registerMcpHandlers } from "./mcp/mcp-ipc";
import { createCredentialStorage } from "./storage/credential-storage";
import { registerVoiceHandlers } from "./voice/voice-ipc";

/**
 * 把 Electron safeStorage（async API，Electron 45 起同步版已弃用）
 * 适配为存储层的 SafeStorageLike。
 */
function asSafeStorageLike(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    encryptString: (plainText) => safeStorage.encryptStringAsync(plainText),
    decryptString: async (encrypted) => {
      const { result } = await safeStorage.decryptStringAsync(encrypted);
      return result;
    },
  };
}

/** 应用数据目录（spec 约定：`~/.codexlike/`；CODEXLIKE_HOME 供 E2E 隔离） */
function dataDir(): string {
  return process.env.CODEXLIKE_HOME ?? join(homedir(), ".codexlike");
}

/**
 * 管理数据库文件名（ADR 0014：session→task 改名启用新库文件）。
 * 旧 session-workbench.db 不读取、不迁移、不删除，新库从零初始化。
 */
const WORKBENCH_DB_FILENAME = "task-workbench.db";

let mainWindow: BrowserWindow | null = null;

// 开机静默驻留（ADR 0025）：登录项以 --hidden 启动本应用时不弹主窗口；
// 手动打开不带该参数，永远正常弹窗。
const startHidden = shouldStartHidden(process.argv);

// 单实例锁（ADR 0025）：驻留托盘后误开第二实例会出现两个托盘图标、两套
// 任务队列；第二实例的启动意图是把应用调到眼前——激活已有主窗口后自行退出。
// 仅打包环境启用（与登录项的 dev 防线一致）：开发/e2e 的 electron.exe 共用
// 默认 userData，启用会把本机并行实例误判成第二实例。
// 测试路径在 ready 和单实例锁之前配置，避免碰到日常应用的缓存或实例。
configureTestDataPaths(app, process.env);
const hasSingleInstanceLock =
  !app.isPackaged || app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();
// 托盘控制器与显窗恢复器槽位（可变绑定延后到 whenReady 装配，同 pumpTaskQueue 模式）：
// 第二实例激活与托盘单击共用同一 WindowRevealer，确保 --hidden 静默启动在托盘装配前
// 收到第二实例唤出时同样补全 pendingMaximize 且不重复最大化。
let trayResidency: TrayResidency | null = null;
let mainWindowRevealer: WindowRevealer | null = null;
let pendingSecondInstanceShow = false;
let startupLifecycle: StartupLifecycle | null = null;
app.on("second-instance", (_event, argv) => {
  if (isUnsupportedComActivation(process.platform, app.isPackaged, argv))
    return;
  if (startupLifecycle?.isAborted()) return;
  if (mainWindowRevealer) {
    mainWindowRevealer.show();
    return;
  }
  // 阶段一建窗尚未完成：记下唤出意图，建窗后立刻经同一 revealer 显窗并补全最大化
  pendingSecondInstanceShow = true;
});

/** 各主题的窗口底色（页面加载前可见；与 styles.css 的 --canvas 保持一致，星云浅色/深色） */
const WINDOW_BACKGROUND: Record<ThemeName, string> = {
  light: "#f7f8ff",
  dark: "#151524",
};

/** 原生侧同步（原生控件/滚动条跟随应用主题而非系统；未配置默认浅色，ADR 0006） */
function applyNativeTheme(theme: ThemeName | null): void {
  const resolved = theme ?? "light";
  nativeTheme.themeSource = resolved;
}

function createMainWindow(
  theme: ThemeName | null,
  launch: LaunchState | null,
  startup: StartupCoordinator,
  onQuitOnFailure: () => void | Promise<void>
): BrowserWindow {
  const initialThemeArg = formatInitialThemeArg(theme);
  const options: Electron.BrowserWindowConstructorOptions = {
    width: 1280,
    height: 800,
    // 窗口底线（票04）：用户拖拽缩小不低于该尺寸；与启动现场恢复路径
    // （resolveLaunchBounds 缺省 minSize）同用 MIN_WINDOW_SIZE 单一来源。
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    title: "CodexLike",
    frame: false,
    // 开机静默驻留（ADR 0025）：--hidden 启动不显示窗口，驻留托盘待唤出
    show: !startHidden,
    backgroundColor: WINDOW_BACKGROUND[theme ?? "light"],
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload 需要 require('electron') 的 contextBridge
      ...(initialThemeArg ? { additionalArguments: [initialThemeArg] } : {}),
    },
  };
  // 启动现场（票01）：有窗口 bounds 现场则按恢复 bounds 建窗（显示器校验纯函数
  // 负责无交集回退与尺寸收紧——票04 起收紧目标即窗口底线 MIN_WINDOW_SIZE，
  // 存储的越界恢复值建窗前显式夹紧）；无 bounds（含无现场）维持默认 1280×800 居中。
  if (launch?.bounds !== undefined) {
    Object.assign(
      options,
      resolveLaunchBounds({
        saved: launch.bounds,
        workAreas: screen.getAllDisplays().map((display) => display.workArea),
        primaryWorkArea: screen.getPrimaryDisplay().workArea,
      })
    );
  }
  const win = new BrowserWindow(options);
  win.webContents.on("context-menu", (_event, params) => {
    if (params.isEditable || !params.selectionText || !params.editFlags.canCopy)
      return;
    Menu.buildFromTemplate([{ label: "复制", role: "copy" }]).popup({
      window: win,
    });
  });
  win.webContents.session.setPermissionRequestHandler(
    (contents, permission, callback, details) => {
      callback(
        contents === win.webContents &&
          (permission === "clipboard-sanitized-write" ||
            (permission === "media" &&
              "mediaTypes" in details &&
              details.mediaTypes?.includes("audio") === true &&
              details.mediaTypes?.includes("video") !== true))
      );
    }
  );
  win.webContents.session.setPermissionCheckHandler(
    (contents, permission, _origin, details) =>
      contents === win.webContents &&
      (permission === "clipboard-sanitized-write" ||
        (permission === "media" && details.mediaType === "audio"))
  );
  // maximized 为真：先按正常态 bounds 建窗再 maximize（取消最大化可回到现场 bounds）。
  // 静默驻留启动（--hidden）例外：maximize() 会强制显示窗口，改由托盘在
  // 首次唤出时补恢复（createTrayResidency 的 pendingMaximize，ADR 0025）。
  if (launch?.maximized === true && !startHidden) {
    win.maximize();
  }

  registerWindowControls(win);
  registerStartupIpc({
    window: win,
    coordinator: startup,
    onQuitOnFailure,
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  // 打包时由 extraResources 提供静态界面；开发目录的生产构建（含 E2E）使用 ui/dist。
  const entryFile = app.isPackaged
    ? join(process.resourcesPath, "ui-dist", "index.html")
    : join(__dirname, "..", "..", "ui", "dist", "index.html");
  // 必须先注册保护，连首次加载的重定向也不能替换工作台。
  registerNavigationPolicy(
    win.webContents,
    devServerUrl || pathToFileURL(entryFile).href
  );
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(entryFile);
  }

  return win;
}

/**
 * 注册子代理全局设置的 IPC 指令（工单 13；票 02 升级模型级）。
 * 设置经内存缓存注入 SubagentsConfig（逐次解析），保存后对下一次委派即时生效；
 * providerProfileId 非空时必须在 Provider Profile 列表中真实存在（引用有效性在边界校验），
 * model 非 null 时必须在该 Profile 的模型列表内（null = 未选具体模型，解析时回退第一项）。
 */ function registerSubagentSettingsHandlers(options: {
  store: SubagentSettingsStore;
  profiles: ProfileStore;
  onSaved: (settings: SubagentSettings) => Promise<void>;
}): void {
  const { store, profiles, onSaved } = options;
  ipcMain.handle(IPC.subagentSettings.get, () => store.get());
  ipcMain.handle(
    IPC.subagentSettings.set,
    (_e: IpcMainInvokeEvent, input: unknown) => {
      if (typeof input !== "object" || input === null) {
        throw new Error("子代理设置输入不合法");
      }
      const { providerProfileId, model, maxConcurrent } = input as Record<
        string,
        unknown
      >;
      const profileId =
        providerProfileId === null || providerProfileId === ""
          ? null
          : String(providerProfileId);
      if (model !== null && model !== undefined && typeof model !== "string") {
        throw new Error("子代理模型（model）必须是字符串或 null");
      }
      // 归一后的具体模型名（null = 未选具体模型）；与 send/compact 的
      // IPC 边界共用 normalizeModelInput 单一口径（review 修复 2）
      const modelName = normalizeModelInput(model);
      return (async () => {
        if (profileId !== null) {
          const profile = (await profiles.list()).find(
            (p) => p.id === profileId
          );
          if (!profile) {
            throw new Error(
              "所选 Provider Profile 不存在，请重新选择子代理模型"
            );
          }
          if (modelName !== null && !hasModelOf(profile, modelName)) {
            throw new Error(
              "所选模型不在该 Provider Profile 的模型列表中，请重新选择"
            );
          }
        }
        const settings = await store.set({
          providerProfileId: profileId,
          model: modelName,
          maxConcurrent: Number(maxConcurrent),
        });
        await onSaved(settings);
        return settings;
      })().catch((error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      });
    }
  );
}

/**
 * 注册外观主题偏好的 IPC 指令（ADR 0006）。
 * 保存后同步原生窗口底色与 nativeTheme（渲染端由 ThemeProvider 换 data-theme）。
 */
function registerThemeSettingsHandlers(options: {
  store: ThemeSettingsStore;
  onSaved: (theme: ThemeName) => void;
}): void {
  const { store, onSaved } = options;
  ipcMain.handle(IPC.themeSettings.get, () => store.get());
  ipcMain.handle(
    IPC.themeSettings.set,
    (_e: IpcMainInvokeEvent, input: unknown) => {
      // IPC 边界不信任渲染进程：只接受 light / dark 枚举
      if (!isThemeName(input)) {
        throw new Error("主题偏好必须是 light / dark 之一");
      }
      return store
        .set(input)
        .then((theme) => {
          onSaved(theme);
          return theme;
        })
        .catch((error: unknown) => {
          throw error instanceof Error ? error : new Error(String(error));
        });
    }
  );
}

/**
 * 注册启动现场的 IPC 指令（票03）：冷启动查询 + 工作台目标/视图变更上报。
 * 目标/视图切换是低频事件，上报即时合并落盘（patch 不清窗口现场，票01/02 维护）。
 */
function registerLaunchStateHandlers(store: LaunchStateStore): void {
  ipcMain.handle(IPC.launchState.get, () => store.get());
  ipcMain.handle(
    IPC.launchState.setWorkbenchTarget,
    (_e: IpcMainInvokeEvent, input: unknown) => {
      // IPC 边界不信任渲染进程：目标形状校验后进 store
      if (!isWorkbenchTarget(input)) {
        throw new Error("工作台目标必须是任务 id 或新建草稿 + 项目 id");
      }
      return store.patch({ workbenchTarget: input }).catch((error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      });
    }
  );
  ipcMain.handle(
    IPC.launchState.setView,
    (_e: IpcMainInvokeEvent, input: unknown) => {
      if (!isLaunchView(input)) {
        throw new Error("顶层视图必须是 workspace / settings 之一");
      }
      return store.patch({ view: input }).catch((error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      });
    }
  );
}

void app.whenReady().then(async () => {
  // 单实例锁未抢到（第二实例）：不装配（app.quit 已在途），立即返回
  if (!hasSingleInstanceLock) return;
  Menu.setApplicationMenu(null);

  // 阶段一（ADR 0046 单窗口提前显窗）：仅读取轻量的主题偏好与启动现场，
  // 立即按原位置/尺寸/最大化状态与主题底色创建并显示主窗口，首帧直接呈现启动加载页；
  // 其余耗时服务装配、MCP 启动、任务与队列恢复及业务 IPC 注册全部在阶段二后台完成。
  const startup = createStartupCoordinator();
  const themeSettingsStore = createThemeSettingsStore({ dir: dataDir() });
  const themePreference = await themeSettingsStore.get().catch((error) => {
    console.warn("[main] 阶段一读取主题偏好失败，已回退浅色主题：", error);
    return null;
  });
  applyNativeTheme(themePreference);
  const launchStateStore = createLaunchStateStore({ dir: dataDir() });
  const launchState = await launchStateStore.get().catch((error) => {
    console.warn("[main] 阶段一读取启动现场失败，已回退默认窗口：", error);
    return null;
  });
  const win = createMainWindow(themePreference, launchState, startup, () =>
    startupLifecycle?.quitFromFailure()
  );
  mainWindow = win;
  const revealer = createWindowRevealer({
    window: win,
    pendingMaximize: startHidden && launchState?.maximized === true,
  });
  mainWindowRevealer = revealer;
  if (pendingSecondInstanceShow) {
    pendingSecondInstanceShow = false;
    revealer.show();
  }
  const lifecycle = createStartupLifecycle({
    window: win,
    app,
    coordinator: startup,
    revealWindow: () => revealer.show(),
  });
  startupLifecycle = lifecycle;

  await lifecycle.run(async (ctx) => {
    // 阶段二单一资源收尾登记（移交前中止/致命失败与移交后退出屏障共享同一清单，
    // 避免双处维护漂移）：移交后服务资源在 app.quit 前释放、存储句柄在 will-quit 关库；
    // 移交前中止或失败由 ctx.onCleanup 按 LIFO 逆序全部收尾。
    const storageClosers: Array<() => void> = [];
    const serviceReleasers: Array<() => void | Promise<void>> = [];
    const registerStorage = (close: () => void): void => {
      storageClosers.push(close);
      ctx.onCleanup(close);
    };
    const registerService = (release: () => void | Promise<void>): void => {
      serviceReleasers.push(release);
      ctx.onCleanup(release);
    };

    // 启动现场（票02）：建窗后立即挂接窗口事件追踪——加载期拖动/缩放同样防抖落盘；
    // maximize/unmaximize 及时记录（bounds 始终正常态）；退出屏障请求时 flush。
    const launchStateTracking = trackWindowLaunchState({
      win,
      store: launchStateStore,
    });
    registerService(() => launchStateTracking.dispose());

    // 三种凭据共享格式分派、在途去重与有限缓存（ADR 0027）；只在需要时调用系统加密。
    const credentialStorage = createCredentialStorage({
      legacy: asSafeStorageLike(),
    });
    // ADR 0014：session→task 改名启用新库文件（task-workbench.db），旧 session-workbench.db
    // 不读、不删、不迁移；启动现场（workbench_state）在新库从零开始。
    const persistence = createSqliteTaskStore(
      join(dataDir(), WORKBENCH_DB_FILENAME)
    );
    registerStorage(() => persistence.close());

    // 搜索源（工单 10）：key 存设置页（safeStorage 加密），内存缓存供 web_search 逐次解析；
    // 未配置时 searchSource 为 null → 工具返回「未配置搜索源」中文指引，任务不崩。
    const searchSettings = createSearchSettingsStore({
      dir: dataDir(),
      safeStorage: credentialStorage,
    });
    let searchSource: SearchSource | null = null;
    let searchSettingsError: Error | null = null;
    const refreshSearchSource = async () => {
      searchSource = null;
      let settings;
      try {
        settings = await searchSettings.get();
        searchSettingsError = null;
      } catch {
        searchSettingsError = new Error(
          "搜索配置无法读取或解密，请在设置页检查；原配置已保留"
        );
        throw searchSettingsError;
      }
      searchSource =
        settings.apiKey === ""
          ? null
          : createTavilySearchSource({
              apiKey: settings.apiKey,
              // E2E 隔离钩子（与 CODEXLIKE_TEST_WORKSPACE 同款模式）：指向本地 mock
              baseUrl: process.env["CODEXLIKE_TAVILY_URL"],
            });
      return settings;
    };
    // 配置不可解密时仍建窗：设置读取保留错误，禁止把损坏数据当未配置而覆写。
    await refreshSearchSource().catch(() => {
      console.warn("[search] 配置读取失败，搜索已停用；请在设置页检查");
    });
    ctx.throwIfAborted();

    // 终端设置（code review 修复 1 + 执行设置票04）：shell 偏好与命令超时两项，
    // 内存缓存逐次解析注入终端工具——设置页保存后无需重启即对下一次命令生效；
    // shell 未配置时 CODEXLIKE_SHELL 环境变量兜底（E2E/自动化兼容），最终默认 Git Bash。
    const terminalSettingsStore = createTerminalSettingsStore({
      dir: dataDir(),
    });
    let terminalSettings: TerminalSettings = await terminalSettingsStore.get();
    ctx.throwIfAborted();

    /**
     * 生效 shell 偏好的统一 resolver（code review 修复轮收敛：原先四处装配
     * 各写一份同款 lambda）：设置项优先、CODEXLIKE_SHELL 环境变量兜底（E2E/
     * 自动化兼容），最终默认 Git Bash。逐次解析读 terminalSettings 内存缓存
     * ——设置页保存后无需重启即对下一次命令/会话生效。消费方：终端工具与
     * 终端会话工具组（createBuiltinTools）、工作区打开器（registerOpenerHandlers）、
     * 终端 IPC（registerTerminalSessionHandlers）。
     */
    const resolveShellPreference = () =>
      resolveTerminalShell(
        terminalSettings.shell,
        process.env["CODEXLIKE_SHELL"]
      );

    // 消息流显示设置（ADR 0041 二期票 06）：只看正文开关，默认关闭。
    // 渲染端 Provider 启动时读取，开关变化由渲染端即时应用并异步落盘。
    const displaySettingsStore = createDisplaySettingsStore({ dir: dataDir() });
    // 浏览器工具组（工单 11）：Playwright headless Chromium 任务级复用；
    // 首次使用自动下载（进度打到主进程日志，镜像默认 npmmirror）。
    const browserManager = createBrowserTaskManager({
      progress: (line) => console.log(`[browser] ${line}`),
    });
    registerService(() => browserManager.close());
    const browserTools = createBrowserTools({
      manager: browserManager,
      // 截图保存到任务数据目录（约定路径，重启后 UI 仍可读回）
      screenshotDirFor: (taskId) => taskScreenshotDir(dataDir(), taskId),
    });

    // 终端会话服务（ADR 0033 票03）：宿主级常驻单例（browser-manager/mcpService
    // 装配先例）。管理器本身即按 sessionId 的会话注册表（状态机与进程树 kill，
    // 02 票适配器保证 kill 后死透）——不再建平行 kill Map（02 票 Comments 设计
    // 依据，interrupt-registry 形态的类比已由管理器承载）。05 票 agent 五工具
    // 经 host 注入复用同一单例；会话创建强制 cwd = 任务工作区（终端 IPC 面不
    // 接受任意 cwd 参数——ADR 0004），shell 跟随执行设置（下方 shell resolver）。
    const terminalSessions = createTerminalSessionManager({
      port: createNodePtyPort({
        // git-bash 托管 init（单行提示符适配窄面板，git-bash-init.ts）：每次
        // 启动覆盖生成（内容随版本演进），spawn 参数用 MSYS POSIX 形态
        gitBashInitFile: ensureGitBashInitFile(app.getPath("userData"))
          .msysPath,
      }),
    });
    registerService(() => terminalSessions.killAll());
    // 剪贴板读桥（终端粘贴用）：navigator.clipboard.readText 在文档无 OS 焦点
    // 时静默返回空串，主进程 clipboard.readText 无此约束（shared/ipc ClipboardApi）
    ipcMain.handle(IPC.clipboard.read, () => clipboard.readText());
    // 快照落库桥（ADR 0033 票08）：spawn 即写 terminal_sessions 骨架行（status=
    // running，进程中途被杀也有「曾开过」留痕），exit 事件定格快照后推进终态。
    // 须在任何会话可 spawn（建窗 / agent 工具）之前注册——whenReady 内首个
    // 消费方都在本桥之后；退出屏障 flush 的兜底写入见 releaseResources。
    terminalSessions.onEvent((event) => {
      recordTerminalSessionEvent(persistence, event);
    });

    const builtinTools = createBuiltinTools({
      env: process.env,
      // shell 逐次解析：统一 resolver（见上方 resolveShellPreference）
      shell: resolveShellPreference,
      // 命令超时逐次解析（执行设置票04，与 shell 注入同构）：秒 → 毫秒换算后注入
      defaultTimeoutMs: () => terminalSettings.commandTimeoutSeconds * 1000,
      maxTimeoutMs: () => terminalSettings.maxCommandTimeoutSeconds * 1000,
      // 终端会话五工具（ADR 0033 票05）：复用上方宿主级单例与 shell resolver，
      // agent spawn 的会话与用户手开的会话共用同一注册表；env 白名单过滤在工具层
      terminalSessions: {
        manager: terminalSessions,
        shell: resolveShellPreference,
        // 宿主完整环境（白名单过滤在工具层 filterEnv）：05 票装配遗漏——缺省
        // 时 agent spawn 拿到空环境块，node-pty 对空 env 的 CreateProcess
        // 间歇性报「Cannot create process, error code: 87」（09 票 e2e 揭示）
        env: process.env,
      },
      webSearch: {
        searchSource: () => {
          if (searchSettingsError) throw searchSettingsError;
          return searchSource;
        },
      },
    });

    // 子代理全局设置（工单 13）：内存缓存注入 SubagentsConfig（逐次解析），
    // 设置页保存后对下一次委派即时生效（无需重启任务）
    const subagentSettingsStore = createSubagentSettingsStore({
      dir: dataDir(),
    });
    const profileStore = createProfileStore({
      dir: dataDir(),
      safeStorage: credentialStorage,
    });
    let subagentSettings = await subagentSettingsStore.get();
    ctx.throwIfAborted();
    const refreshSubagentSettings = async () => {
      subagentSettings = await subagentSettingsStore.get();
    };

    // 执行设置（ADR 0017，GLOSSARY「执行设置」）：内存缓存注入 createTaskManager
    // （逐次解析），主任务在回合开始时快照读取——设置页保存后对下一个回合生效，
    // 进行中回合不受中途调小影响（无需重启任务）。其中任务并发上限（任务并发
    // 上限票 01，GLOSSARY「任务并发上限」）不经 agent-core，由主进程任务发送
    // 闸门直接读缓存消费（ADR 0022）
    const agentSettingsStore = createAgentSettingsStore({ dir: dataDir() });
    let agentSettings = await agentSettingsStore.get();
    ctx.throwIfAborted();
    const refreshAgentSettings = async () => {
      agentSettings = await agentSettingsStore.get();
    };

    // MCP（工单 12）：stdio server 的配置存储 + 连接管理；启动时连接全部已配置
    // server（失败不拖垮应用，状态在设置页可见）。任务工具 = 内置 + 启用的 MCP 工具，
    // 工厂逐次解析——设置页启停/断线重连对后续消息即时生效。
    const mcpService = createMcpService({
      openUrl: async (url) => {
        if (
          process.env.CODEXLIKE_TEST_URL_BROWSER === "local" &&
          process.env.CODEXLIKE_HOME &&
          new URL(url).hostname === "127.0.0.1"
        ) {
          // Deterministic test adapter; native verification omits this variable entirely.
          mkdirSync(dataDir(), { recursive: true });
          appendFileSync(
            join(dataDir(), "url-browser.jsonl"),
            JSON.stringify({ origin: new URL(url).origin }) + "\n"
          );
          const response = await fetch(url, { redirect: "error" });
          await response.arrayBuffer();
        } else await shell.openExternal(url);
      },
      inspectUrl: async (url) => {
        await dialog.showMessageBox({
          type: "info",
          title: "检查 MCP 外部目标",
          message: "完整目标地址（仅本次显示，不保存）",
          detail: url,
          buttons: ["返回确认"],
          noLink: true,
        });
      },
      oauth: createMcpOAuth({
        storage: createMcpOAuthVault({
          dir: dataDir(),
          safeStorage: credentialStorage,
        }),
        openBrowser: async (url) => {
          // Local deterministic E2E adapter; actual production URLs always use the system browser.
          if (
            process.env.CODEXLIKE_TEST_OAUTH_BROWSER === "capture" &&
            process.env.CODEXLIKE_TEST_OAUTH_HTTP === "1" &&
            new URL(url).hostname === "127.0.0.1"
          ) {
            mkdirSync(dataDir(), { recursive: true });
            appendFileSync(
              join(dataDir(), "oauth-browser.jsonl"),
              JSON.stringify({ url }) + "\n"
            );
          } else await shell.openExternal(url);
        },
        allowLoopbackHttp:
          process.env.CODEXLIKE_TEST_OAUTH_HTTP === "1" &&
          !!process.env.CODEXLIKE_HOME,
      }),
      store: createMcpStore({ dir: dataDir(), safeStorage: credentialStorage }),
      workspaceStore: createWorkspaceMcpStore({
        dir: dataDir(),
        safeStorage: credentialStorage,
      }),
      snapshotDir: join(dataDir(), "mcp-resource-snapshots"),
      // MCP 超时逐次解析（执行设置票 07，ADR 0017）：秒 → 毫秒换算在宿主侧
      // （与终端超时注入同构），设置页保存后对下一次连接/工具调用即时生效
      callTimeoutMs: () => agentSettings.mcpCallTimeoutSeconds * 1000,
      connectTimeoutMs: () => agentSettings.mcpConnectTimeoutSeconds * 1000,
    });
    registerService(() => mcpService.shutdown());
    await mcpService.startup().catch(() => {
      // overview 保持读取错误，旧配置不清空；service 已关闭失效配置的工具入口。
      console.warn("[mcp] 配置读取失败，MCP 已停用；请在设置页检查");
    });
    ctx.throwIfAborted();

    // 任务工具工厂（主任务与子代理共用）：MCP 启用集 + 浏览器五件工具（工单 11）
    const taskTools = (context: { workspacePath: string }) => [
      ...mcpService.taskTools(builtinTools, context.workspacePath),
      ...browserTools,
    ];
    // 每条消息发现一次规范与技能；预览和运行使用同一规则，执行中的快照不被预览替换。
    const resourcesFor = (record: { workspacePath: string }) =>
      createAgentResourceSnapshot({
        workspacePath: record.workspacePath,
        globalDir: dataDir(),
        // E2E 隔离兼容来源，不扫描测试机器的真实 ~/.agents。
        compatibleGlobalDir: process.env["CODEXLIKE_TEST_AGENTS_HOME"],
      });
    // 截图附图开关（工单 11）：端点支持图片输入时设 CODEXLIKE_ATTACH_TOOL_IMAGES=1，
    // 截图以 image_url 附给模型；默认关闭走降级路径（输出文本含文件路径）。
    const attachToolImages = ["1", "true"].includes(
      (process.env["CODEXLIKE_ATTACH_TOOL_IMAGES"] ?? "").toLowerCase()
    );
    const computerUse =
      process.platform === "win32"
        ? createComputerUseTool({
            attachToolImages,
            screenshotDirFor: (taskId) => taskScreenshotDir(dataDir(), taskId),
          })
        : null;
    const manager = createTaskManager({
      persistence,
      tools: (context) =>
        computerUse ? [...taskTools(context), computerUse] : taskTools(context),
      resourcesFor,
      terminalSessions,
      attachToolImages,
      // 主任务工具轮次上限（执行设置 ADR 0017）：resolver 逐次解析内存缓存，
      // agent-core 在回合开始时快照——设置改动即时落盘，下一个回合按新值执行
      toolRoundsLimit: () => agentSettings.maxToolRounds,
      // /compact 保留轮数（执行设置票 03，ADR 0017）：resolver 逐次解析内存缓存，
      // agent-core 在每次 compact 执行时读取（无回合快照）——改动对下一次压缩生效
      compactKeepRounds: () => agentSettings.compactKeepRounds,
      // 模型请求重试次数（模型请求重试票 03，ADR 0024）：resolver 逐次解析内存
      // 缓存，对话回合开始快照、compact 逐次读取——改动对后续执行生效，进行中
      // 执行不受影响
      modelMaxRetries: () => agentSettings.modelMaxRetries,
      // 自动压缩开关与触发水位（ADR 0047）：低开销内存 resolver，供主任务跨轮与
      // 单回合工具循环在每次模型调用前直接查询（不跨 IPC）
      autoCompactEnabled: () => agentSettings.autoCompactEnabled,
      autoCompactThresholdPercent: () =>
        agentSettings.contextWarningThresholdPercent,
      subagents: {
        // 子代理工具集 = 完整任务工具（内置 + MCP + 浏览器，同一工厂逐次解析；
        // 编排器剔除 spawn_subagent 防递归）
        tools: taskTools,
        settings: () => subagentSettings,
        // 子代理工具轮次上限（执行设置票 02，ADR 0017）：resolver 逐次解析内存缓存，
        // 子代理开始运行时快照——设置改动即时落盘，下一次委派按新值执行
        toolRoundsLimit: () => agentSettings.maxSubagentToolRounds,
        // 子代理模型请求重试（模型请求重试票 03，ADR 0024）：与主任务同一全局
        // 设置，子代理开始运行时快照（与轮次上限同一快照点）
        modelMaxRetries: () => agentSettings.modelMaxRetries,
        // 子代理静默自动压缩开关与触发水位（ADR 0047，供票 04 消费）
        autoCompactEnabled: () => agentSettings.autoCompactEnabled,
        autoCompactThresholdPercent: () =>
          agentSettings.contextWarningThresholdPercent,
        // 子代理模型（票 02 模型级）：设置页选到的 (Profile, 具体模型)；
        // null = 同主模型（跟随主任务当前所用模型，同 Profile 同模型）。
        // model 未配置或已从列表删除时回退该 Profile 列表第一项（resolveModelOf）
        resolveModel: async () => {
          const { providerProfileId, model } = subagentSettings;
          if (providerProfileId === null) {
            return null;
          }
          const found = (await profileStore.list()).find(
            (p) => p.id === providerProfileId
          );
          if (!found) {
            return null;
          }
          return { profile: found, model: resolveModelOf(found, model) };
        },
      },
    });
    const store = profileStore;

    // 托管 Worktree（工单 09）：worktree 模式任务的隔离副本根目录
    // （~/.codexlike/worktrees，CODEXLIKE_HOME 隔离由 dataDir 统一解析）
    const worktreeService = createWorktreeService({
      worktreesDir: join(dataDir(), "worktrees"),
    });

    // manager 初始化已取消全部遗留交互；非空闲任务再恢复为 idle，不恢复工具执行。
    // 同时兼容旧库的 waiting-approval 状态。
    for (const record of manager.list()) {
      if (record.status !== "idle") manager.get(record.id);
    }

    // 重启收尾（ADR 0033 票07，spec「重启后不恢复」）：清空终端注册表——内存
    // 注册表在新进程启动时本应为空（此调用是防御性收尾），UI 的 list-for 初始
    // 拉取从此无幽灵会话（04 票事件驱动下无需额外通知）。
    // 【08 票衔接挂点·已接通】库层收尾先行：terminal_sessions 表中残留 running
    // 的行（崩溃进程的骨架行）按已退出置终态（exitedAt 用收尾时刻，exitCode/
    // 快照缺省）——在 UI 恢复「已退出」列表（view 并行字段从库读）之前完成。
    settleTerminalSessionRowsOnStartup(persistence, new Date().toISOString());
    await settleTerminalSessionsOnStartup(
      terminalSessions,
      manager.list().map((record) => record.id)
    );
    ctx.throwIfAborted();

    // 新库不认识旧任务，不以此将旧 Worktree 当孤儿回收；磁盘文件独立保留。

    registerProviderProfileHandlers(store);
    registerVoiceHandlers({ getWindow: () => mainWindow, dataDir: dataDir() });
    registerSearchSettingsHandlers(searchSettings, refreshSearchSource);
    registerSubagentSettingsHandlers({
      store: subagentSettingsStore,
      profiles: profileStore,
      onSaved: refreshSubagentSettings,
    });
    // 任务排队推进通道（任务并发上限票 02）：设置保存在 taskRuntime 装配前
    // 注册，闭包经可变槽位延后绑定——onSaved 时 taskRuntime 必已就绪。
    let pumpTaskQueue: () => void = () => {};
    registerAgentSettingsHandlers({
      store: agentSettingsStore,
      onSaved: async () => {
        await refreshAgentSettings();
        // 上限调大：排队任务立即补位开跑（ADR 0022 生效语义；调小只拦新，
        // pump 按新上限判定自然无事可做，不中断运行中的）。
        pumpTaskQueue();
      },
    });
    registerTerminalSettingsHandlers({
      store: terminalSettingsStore,
      onSaved: (settings: TerminalSettings) => {
        terminalSettings = settings;
      },
    });
    // 工作区打开器（GLOSSARY）：标题栏分裂按钮的候选探测与打开；
    // 真实启动依赖在此装配（explorer 走 shell.openPath，编辑器 detach spawn，
    // 终端 wt/-d 或 shell/cwd 继承——见 opener-launcher 启动风格注释）
    registerOpenerHandlers({
      async readIcon({ id, exePath }) {
        const path =
          id === "explorer" &&
          process.platform === "win32" &&
          process.env.SystemRoot
            ? join(process.env.SystemRoot, "explorer.exe")
            : exePath;
        if (!path) return;
        const icon = await app.getFileIcon(path, { size: "normal" });
        return icon.isEmpty() ? undefined : icon.toDataURL();
      },
      store: createOpenerSettingsStore({ dir: dataDir() }),
      // 无 wt 时终端退化链起点用生效 shell 偏好（与 run_terminal_command 同源，
      // 设置页保存后对下一次展开/打开即时生效——见上方 terminalSettings 缓存）
      terminalShell: resolveShellPreference,
      launch: createOpenerLauncher({
        openPath: (path) => shell.openPath(path),
        spawnProcess: (command, args, options) =>
          spawn(command, args, {
            detached: true,
            stdio: "ignore",
            // 编辑器/资源管理器隐藏控制台闪烁；终端打开器显式传 false 弹出窗口
            windowsHide: options?.windowsHide ?? true,
            cwd: options?.cwd,
          }),
      }),
    });
    registerThemeSettingsHandlers({
      store: themeSettingsStore,
      onSaved: (theme: ThemeName) => {
        applyNativeTheme(theme);
        // 已打开窗口的底色同步（页面加载完成前穿透可见的原生层）
        mainWindow?.setBackgroundColor(WINDOW_BACKGROUND[theme]);
      },
    });
    registerDisplaySettingsHandlers({ store: displaySettingsStore });
    registerMcpHandlers(
      mcpService,
      (id) => manager.get(id)?.record.workspacePath
    );
    // 输入队列（票 01 / ADR 0013）：与管理库同文件的独立连接（ADR 0014 新库文件名）
    const queueStore = createSqliteInputQueueStore(
      join(dataDir(), WORKBENCH_DB_FILENAME)
    );
    registerStorage(() => queueStore.close());
    // 任务排队持久化（任务并发上限票 05 / ADR 0022）：同一库文件的独立连接，
    // 排队跨重启不丢；存量库无 task_queue 表时建空表（读取侧天然兼容）。
    const taskQueueStore = createSqliteTaskQueueStore(
      join(dataDir(), WORKBENCH_DB_FILENAME)
    );
    registerStorage(() => taskQueueStore.close());
    const admission = createWorktreeAdmission();
    if (process.platform === "win32")
      app.setAppUserModelId("com.codexlike.app");
    const notificationHost = await registerNotificationHandlers({
      dir: dataDir(),
      getWindow: () => mainWindow,
      showWindow: () => revealer.show(),
    });
    registerService(() => notificationHost.close());
    ctx.throwIfAborted();
    const notificationAdapter =
      process.env.CODEXLIKE_TEST_USER_DATA && process.env.CODEXLIKE_HOME
        ? createRecordingNotificationAdapter()
        : createNativeNotificationAdapter(notificationHost.onError);
    const notifications = createTaskNotifications({
      ...notificationHost,
      adapter: notificationAdapter,
    });
    registerService(() => notifications.close());
    const taskRuntime = registerTaskHandlers({
      mcpService,
      notifications,
      admission,
      manager,
      profiles: store,
      getWindow: () => mainWindow,
      getWindows: () => BrowserWindow.getAllWindows(),
      dataDir: dataDir(),
      browserManager,
      worktreeService,
      resourcesFor,
      queueStore,
      // 任务并发上限（票 02，ADR 0022）：resolver 逐次解析内存缓存，主进程
      // 发送闸门直接消费（不经 agent-core）——设置保存后刷新缓存并补跑排队
      //（onSaved 里的 pumpTaskQueue）。
      concurrencyLimit: () => agentSettings.taskConcurrencyLimit,
      taskQueueStore,
      // 终端会话注册表（ADR 0033 票07）：任务归档「先杀后归档」挂点——归档
      // 确认已由渲染端完成（存活会话提示后关闭），handler 在写入归档前终止
      // 该任务全部存活会话并等待 exit。
      terminalSessions,
    });
    pumpTaskQueue = taskRuntime.pumpTaskQueue;
    // 终端会话 IPC（ADR 0033 票03）：创建/输入/resize/kill + 字节流专用通道
    // + 生命周期事件桥（manager.onEvent → taskRuntime.pushTaskEvent → task:events，
    // live-tasks 白名单放行 terminal 类）。cwd 经 workspaceFor 从任务记录取
    // （任务工作区单一来源）；shell 逐次解析与 run_terminal_command 同源。
    registerTerminalSessionHandlers({
      sessions: terminalSessions,
      workspaceFor: (taskId) =>
        manager.get(taskId)?.record.workspacePath ?? null,
      shell: resolveShellPreference,
      // 恢复回看兜底（ADR 0033 票08）：注册表未命中时查库行，已退出会话的
      // 快照作为 buffered 回放（重启后只读回看的现路径接通）
      restoredSession: (sessionId) => persistence.terminalSession(sessionId),
      getWindow: () => mainWindow,
      pushTaskEvent: taskRuntime.pushTaskEvent,
    });
    // 改动面板 + git 集成（工单 05）
    registerGitHandlers({ manager, profiles: store, admission });
    // 渲染层文件导出（复制旁的「导出 Markdown」）
    registerFileHandlers({ getWindow: () => mainWindow });
    // 托盘驻留（ADR 0025，GLOSSARY「托盘驻留」「开机启动」）：提前读完设置再启动
    // 队列与正式移交，确保移交前中止时绝不启动输入队列或任务排队。
    const traySettingsStore = createTraySettingsStore({ dir: dataDir() });
    const traySettings = await traySettingsStore.get();
    ctx.throwIfAborted();

    // 启动现场（票03）：目标/视图上报与冷启动查询通道在就绪握手前注册完毕。
    registerLaunchStateHandlers(launchStateStore);

    // 开机启动开关变更的统一收尾：登录项 + 托盘菜单勾选 + 通知渲染层
    // （设置页 IPC 与托盘菜单双入口共用，GLOSSARY「开机启动」；设置页
    // 已打开时经 tray-settings:changed 实时刷新 checkbox）
    const afterLaunchAtLoginChange = (enabled: boolean): void => {
      syncLoginItem(app, enabled);
      trayResidency?.setLaunchAtLoginChecked(enabled);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.traySettings.changed, enabled);
      }
    };

    // 全部服务装配与业务 IPC 注册均已完成：原子摘除启动期关闭拦截、
    // 移交托盘驻留与退出屏障、启动输入队列与任务排队，并推进启动协调器至 ready。
    const handedOff = ctx.handoff(() => {
      trayResidency = createTrayResidency({
        window: win,
        // dist/main.cjs 与 build/icon.ico 同级（打包后在 asar 内，Electron 可直读）
        iconPath: join(__dirname, "..", "build", "icon.ico"),
        initialLaunchAtLogin: traySettings.launchAtLogin,
        revealer,
        settings: traySettingsStore,
        onToggleLaunchAtLogin: (enabled) => {
          void traySettingsStore
            .set({ launchAtLogin: enabled })
            .then(() => afterLaunchAtLoginChange(enabled));
        },
        quit: () => app.quit(),
      });
      registerTraySettingsHandlers({
        store: traySettingsStore,
        onSaved: (saved: TraySettings) =>
          afterLaunchAtLoginChange(saved.launchAtLogin),
      });

      registerApplicationExit({
        window: win,
        // 终端存活并入退出屏障（ADR 0033 票07）：hasWork 计入存活终端会话——
        // 只有存活会话而无运行任务时同样弹确认（「N 个终端会话将关闭」）；
        // freeze/thaw/stopAndDrain 语义不变（会话清理由 releaseResources 的
        // killAll 承担，03 票已并）。
        runtime: {
          ...taskRuntime,
          hasWork: () =>
            taskRuntime.hasWork() ||
            aliveSessionCount(
              terminalSessions,
              manager.list().map((record) => record.id)
            ) > 0,
        },
        // 确认状态携带存活终端数（渲染端「N 个终端会话将关闭」提示行数据面）
        terminalSessionCount: () =>
          aliveSessionCount(
            terminalSessions,
            manager.list().map((record) => record.id)
          ),
        flushPendingWrites: () => launchStateTracking.flush(),
        minimizeToTray: () => {
          void trayResidency?.minimizeToTray();
        },
        showMainWindow: () => revealer.show(),
        closeStorage: () => {
          for (const close of [...storageClosers].reverse()) {
            try {
              close();
            } catch (error) {
              console.warn("[main] 关闭存储失败：", error);
            }
          }
        },
        releaseResources: async () => {
          await Promise.allSettled(
            [...serviceReleasers].reverse().map(async (release) => {
              await release();
            })
          );
          // 【08 票衔接挂点·已接通】屏障 flush 快照写入：killAll 返回即 exit
          // 齐全（各会话快照已定格），逐条把现存任务的 exited 记录（含 64KB
          // 快照文本）落 terminal_sessions 表——事件桥漏写的行由此兜底，须在
          // app.quit（closeStorage 关库）之前完成。
          persistExitedSessionSnapshots(
            persistence,
            terminalSessions,
            manager.list().map((record) => record.id)
          );
        },
      });

      // 输入队列恢复（票 04 / ADR 0013）：须在托盘与退出屏障移交成功后启用，
      // 避免移交失败回滚关闭 SQLite 时撞上已启动队列；暂停态队列由持久标志保持不消费。
      taskRuntime.startInputQueues();
      // 任务排队恢复（任务并发上限票 05 / ADR 0022）：启动时泵一次——重启前
      // 排队的任务按原顺序自动开跑（上限内，执行中判定此时为空）；中断出队的
      // 条目已在持久层清除，不会复活。此后由名额释放/上限调大触发推进。
      void taskRuntime.pumpTaskQueue();
    });

    if (!handedOff) return;
    console.log(`[main] CodexLike 已启动，数据目录：${dataDir()}`);
  });
});
