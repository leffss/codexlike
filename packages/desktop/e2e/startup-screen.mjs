// E2E（启动加载页，ADR 0046 / 票 04）：真实 Electron 隔离启动验收：
// ① 正常冷启动：按「启动现场」bounds 与浅色主题提前显窗，加载层自动淡出卸载，工作台直接可交互且视图往返不重挂、就绪后点关闭仍驻留托盘
// ② 慢主进程装配（复用 fake-mcp-server.mjs 的 hold/release 确定性门控）：MCP 连接阻塞期间主窗口已可见并停留在极简启动加载页（仅 CodexLike 字标 + 图标 + 动效，无窗口控制按钮、无阶段文案、整页可拖动），放行后自动淡出进入工作台且 MCP 工具立即可用
// ③ 加载期中途关闭：慢启动未就绪时关闭窗口直接退出进程（code=0），不隐藏驻留托盘，且回收在途 MCP 子进程
// ④ 开机静默启动（--hidden）：窗口全程保持隐藏、不触发延迟最大化，后台装配完成后静默卸载加载层
// ⑤ 深色主题空缓存首帧：清空 electron-user-data 后仅凭 theme-settings.json 启动，加载页首帧与原生窗口底色均为深色暖灰 #1f1e1c，无浅色闪白
// ⑥ 致命初始化失败：预置同名目录阻塞 SQLite 打开，加载页原地切为错误态展示可读原因与不可拖动的「关闭应用」按钮，点击后进程干净退出
// 运行：pnpm --filter @codexlike/desktop run test:e2e:startup-screen（需先全仓 build）。
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import process from "node:process";

import { DESKTOP_DIR } from "./launch-target.mjs";
import {
  WIN32_HTCAPTION,
  WIN32_HTCLIENT,
  assert,
  clientPointToScreen,
  closeApp,
  createProfileInSettings,
  launchApp,
  nativeHitTestPoints,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

const FAKE_MCP_FIXTURE = resolve(
  DESKTOP_DIR,
  "..",
  "agent-core",
  "tests",
  "mcp",
  "fixtures",
  "fake-mcp-server.mjs"
);

const TOLERANCE_POSITION = 4;
const TOLERANCE_SIZE = 12;

function normalizeHexRgb(raw) {
  const hex = String(raw).trim().replace(/^#/, "").toLowerCase();
  return `#${hex.length === 8 ? hex.slice(2) : hex}`;
}

function near(actual, expected, tolerance, label) {
  assert(
    Math.abs(actual - expected) <= tolerance,
    `${label}：期望 ${expected}（±${tolerance}），实际 ${actual}`
  );
}

function assertBoundsNear(actual, expected, label) {
  near(actual.x, expected.x, TOLERANCE_POSITION, `${label} x`);
  near(actual.y, expected.y, TOLERANCE_POSITION, `${label} y`);
  near(actual.width, expected.width, TOLERANCE_SIZE, `${label} 宽`);
  near(actual.height, expected.height, TOLERANCE_SIZE, `${label} 高`);
}

async function until(predicate, message, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await predicate();
    if (result) return result;
    assert(
      Date.now() < deadline,
      typeof message === "function" ? message() : message
    );
    await delay(30);
  }
}

function waitForProcessExit(app, timeoutMs = 10_000) {
  const child = app.process();
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolveExit, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`应用进程未在 ${timeoutMs}ms 内退出`)),
      timeoutMs
    );
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal });
    });
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function cleanupDir(dir) {
  try {
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  } catch {
    console.warn(`[e2e] 临时目录清理失败（不影响结果）：${dir}`);
  }
}

function clearDirectoryEntries(dir) {
  for (const name of readdirSync(dir)) {
    rmSync(join(dir, name), { recursive: true, force: true });
  }
}

/** 等待 fake-mcp-server 进入 tools/list 阻塞点，返回其真实 PID */
async function waitForMcpListingPid(lifecycleDir) {
  return until(() => {
    const listing = readdirSync(lifecycleDir).find((name) =>
      name.endsWith(".listing")
    );
    if (!listing) return null;
    const pid = Number.parseInt(listing.slice(0, -".listing".length), 10);
    return Number.isFinite(pid) ? pid : null;
  }, "延迟 fake MCP server 未进入 tools/list 阻塞点");
}

async function mainWindowSnapshot(app) {
  return app.evaluate(({ BrowserWindow, nativeTheme }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return {
      visible: win.isVisible(),
      maximized: win.isMaximized(),
      bounds: win.getBounds(),
      backgroundColor: win.getBackgroundColor(),
      themeSource: nativeTheme.themeSource,
    };
  });
}

/** 校验加载态启动加载页的极简纯净契约（无窗口按钮、无阶段文案、真实 Win32 整页可拖动） */
async function assertMinimalBootingOverlay(app, window, label) {
  const overlay = window.getByTestId("startup-screen");
  await overlay.waitFor({ state: "visible", timeout: 10_000 });
  assert(
    (await overlay.getAttribute("data-phase")) === "booting",
    `${label}：加载页应处于 booting 阶段`
  );
  assert(
    (await overlay.getAttribute("data-overlay-state")) === "visible",
    `${label}：加载页应处于 visible 状态`
  );
  assert(
    (await overlay.getAttribute("role")) === "status",
    `${label}：加载态 role 应为 status`
  );
  const text = ((await overlay.textContent()) ?? "").trim();
  assert(
    text === "CodexLike",
    `${label}：启动加载页不得包含阶段文案或百分比，仅展示 CodexLike 字标，实际 ${JSON.stringify(text)}`
  );
  const structure = await overlay.evaluate((el) => ({
    hasIcon: el.querySelector("svg.startup-screen__icon") !== null,
    hasProgress: el.querySelector(".startup-screen__progress") !== null,
    appRegion: getComputedStyle(el).getPropertyValue("-webkit-app-region"),
    buttonCount: document.querySelectorAll("button").length,
  }));
  assert(
    structure.hasIcon && structure.hasProgress,
    `${label}：加载页应包含品牌图标与加载动效，实际 ${JSON.stringify(structure)}`
  );
  assert(
    structure.appRegion === "drag",
    `${label}：启动加载页整页应为窗口拖动区，实际 ${structure.appRegion}`
  );
  // 真实 Win32 WM_NCHITTEST 命中校验（CODING_STANDARDS.md「行为断言」）：
  // 不仅检查 CSS -webkit-app-region，而是通过原生非客户区命中测试确认整个画布返回 HTCAPTION(2)。
  const overlayBox = await overlay.boundingBox();
  assert(overlayBox, `${label}：启动加载页不可见`);
  const canvasPoint = await clientPointToScreen(
    app,
    overlayBox.x + 80,
    overlayBox.y + 80
  );
  const centerPoint = await clientPointToScreen(
    app,
    overlayBox.x + overlayBox.width / 2,
    overlayBox.y + overlayBox.height / 2
  );
  let lastBootHits = [];
  await until(
    async () => {
      lastBootHits = await nativeHitTestPoints(app, [canvasPoint, centerPoint]);
      return (
        lastBootHits[0] === WIN32_HTCAPTION &&
        lastBootHits[1] === WIN32_HTCAPTION
      );
    },
    () =>
      `${label}：启动加载页画布 Win32 WM_NCHITTEST 应返回 HTCAPTION(${WIN32_HTCAPTION})，实际 ${JSON.stringify(lastBootHits)}`,
    5_000
  );
  assert(
    structure.buttonCount === 0,
    `${label}：加载期不应渲染任何按钮（含窗口控制按钮），实际 ${structure.buttonCount}`
  );
  for (const id of ["window-minimize", "window-maximize", "window-close"]) {
    assert(
      (await window.getByTestId(id).count()) === 0,
      `${label}：加载期不应渲染 ${id}`
    );
  }
  assert(
    (await window.getByTestId("workspace-topbar").count()) === 0,
    `${label}：主进程就绪前不应挂载工作台`
  );
}

/** ① 正常冷启动：预置启动现场 bounds + 浅色默认 → 提前显窗 → 加载页淡出卸载 → 工作台可交互且关闭驻留托盘 */
async function testNormalColdStart() {
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-startup-normal-"));
  mkdirSync(join(homeDir, "workspace"));
  const savedBounds = { x: 120, y: 90, width: 1080, height: 660 };
  writeFileSync(
    join(homeDir, "launch-state.json"),
    JSON.stringify({ bounds: savedBounds, maximized: false })
  );

  let app;
  try {
    const started = await launchApp({ homeDir, waitForReady: false });
    app = started.app;
    const window = started.window;

    const snap = await mainWindowSnapshot(app);
    assert(snap.visible, "正常冷启动应立即显示主窗口");
    assertBoundsNear(snap.bounds, savedBounds, "正常冷启动窗口尺寸与位置");
    assert(
      normalizeHexRgb(snap.backgroundColor) === "#ffffff",
      `浅色默认窗口底色应为 #ffffff，实际 ${snap.backgroundColor}`
    );

    // 启动加载页自动淡出卸载，不残留遮罩或 inert
    await window
      .getByTestId("startup-screen")
      .waitFor({ state: "detached", timeout: 15_000 });
    await window.getByTestId("workspace-topbar").waitFor({ timeout: 10_000 });
    assert(
      (await window.evaluate(
        () => document.documentElement.dataset.theme ?? "light"
      )) === "light",
      "正常冷启动未配置主题时应为浅色"
    );
    assert(
      (await window
        .getByTestId("settings-open")
        .evaluate((el) => el.closest("[inert]") === null)) === true,
      "启动加载页退场后工作台不应残留 inert"
    );

    // 工作台直接可交互，且工作台 ↔ 设置页往返不重挂启动加载页
    await window.getByTestId("settings-open").click();
    await window.getByTestId("settings-page").waitFor({ timeout: 10_000 });
    assert(
      (await window.getByTestId("startup-screen").count()) === 0,
      "切至设置页不应重挂启动加载页"
    );
    await window.getByTestId("settings-back").click();
    await window.getByTestId("workspace-topbar").waitFor({ timeout: 10_000 });
    assert(
      (await window.getByTestId("startup-screen").count()) === 0,
      "返回工作台不应重挂启动加载页"
    );

    // 就绪进入主界面后，点关闭仍遵循既有托盘驻留（隐藏窗口、进程存活）
    await window.getByTestId("window-close").click();
    await until(
      async () => !(await mainWindowSnapshot(app)).visible,
      "就绪后点关闭按钮应隐藏窗口驻留托盘"
    );
    const child = app.process();
    assert(
      child.exitCode === null && child.signalCode === null,
      "就绪后关闭窗口驻留托盘时进程必须存活"
    );

    await closeApp(app);
    app = null;
    console.log(
      "[e2e] 启动加载页 ① 正常冷启动（现场尺寸/淡出/可交互/托盘驻留）：OK"
    );
  } finally {
    await closeApp(app).catch(() => {});
    cleanupDir(homeDir);
  }
}

/** 为慢装配/中途关闭/深色首帧三组场景经真实设置页装配 mock provider + fake MCP server */
async function setupSlowMcpHome(homeDir, lifecycleDir, port) {
  const { app, window } = await launchApp({ homeDir });
  try {
    await window
      .getByTestId("startup-screen")
      .waitFor({ state: "detached", timeout: 15_000 });
    await window.getByTestId("settings-open").click();
    await createProfileInSettings(window, {
      name: "Startup Mock",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-e2e",
      models: ["mock-model"],
    });
    await window.getByTestId("settings-category-integrations").click();
    await window.getByTestId("mcp-add-server").click();
    await window.getByTestId("mcp-form-name").fill("fake");
    await window.getByTestId("mcp-form-command").fill(process.execPath);
    await window.getByTestId("mcp-form-args").fill(FAKE_MCP_FIXTURE);
    await window
      .getByTestId("mcp-form-env")
      .fill(`FAKE_MCP_LIFECYCLE_DIR=${lifecycleDir}`);
    await window.getByTestId("mcp-form-submit").click();
    await window
      .getByTestId("mcp-status-fake")
      .getByText("已连接")
      .waitFor({ timeout: 30_000 });
    await window.getByTestId("settings-back").click();
    await window.getByTestId("workspace-topbar").waitFor({ timeout: 10_000 });
  } finally {
    await closeApp(app);
  }
}

/** ② 慢装配 + ③ 加载期中途关闭 + ⑤ 深色主题空缓存首帧（复用同一延迟 fake MCP 夹具） */
async function testSlowBootEarlyCloseAndDarkFirstFrame() {
  const { server, port } = await startMockProvider((ctx, { index }) => {
    if (index === 1) {
      ctx.toolCallRound("call-startup-mcp", "mcp_fake_echo", {
        text: "startup-ready",
      });
      return;
    }
    ctx.textRound("慢启动完成后 MCP 工具已可用");
  });

  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-startup-slow-"));
  mkdirSync(join(homeDir, "workspace"));
  const lifecycleDir = join(homeDir, "mcp-lifecycle");
  mkdirSync(lifecycleDir);

  let app;
  try {
    await setupSlowMcpHome(homeDir, lifecycleDir, port);

    // ===== ② 慢主进程装配：MCP 连接期间停留在启动加载页，放行后自动进入且工具立即可用 =====
    clearDirectoryEntries(lifecycleDir);
    writeFileSync(join(lifecycleDir, "hold"), "hold");
    const savedBounds = { x: 130, y: 95, width: 1080, height: 660 };
    writeFileSync(
      join(homeDir, "launch-state.json"),
      JSON.stringify({ bounds: savedBounds, maximized: false })
    );

    const slow = await launchApp({ homeDir, waitForReady: false });
    app = slow.app;
    let window = slow.window;

    await waitForMcpListingPid(lifecycleDir);
    const snapDuringBoot = await mainWindowSnapshot(app);
    assert(snapDuringBoot.visible, "慢启动期间主窗口应已提前可见");
    assertBoundsNear(snapDuringBoot.bounds, savedBounds, "慢启动提前显窗尺寸");
    await assertMinimalBootingOverlay(app, window, "慢启动装配期");

    // 确认阻塞期间保持在启动加载页，不会提前退场
    await delay(250);
    assert(
      (await window
        .getByTestId("startup-screen")
        .getAttribute("data-phase")) === "booting",
      "MCP 尚未连接完成时必须停留在 booting 启动加载页"
    );

    // 放行 MCP tools/list → 主进程就绪 → 加载页淡出卸载 → 工作台直接可交互且 MCP 工具可用
    writeFileSync(join(lifecycleDir, "release"), "release");
    await window
      .getByTestId("startup-screen")
      .waitFor({ state: "detached", timeout: 15_000 });
    await window.getByTestId("workspace-topbar").waitFor({ timeout: 10_000 });
    for (const id of ["window-minimize", "window-maximize", "window-close"]) {
      assert(
        await window.getByTestId(id).isVisible(),
        `加载页退场后 ${id} 应可见`
      );
    }

    await prepareDraft(window, { approvalMode: "assist" });
    await window.getByTestId("composer-input").fill("验证慢启动后的 MCP 工具");
    await window.getByTestId("composer-send").click();
    await window
      .getByTestId("message-assistant")
      .last()
      .getByText("慢启动完成后 MCP 工具已可用")
      .waitFor({ timeout: 20_000 });
    const echoCard = window
      .locator('[data-testid="tool-call-card"][data-tool-name="mcp_fake_echo"]')
      .first();
    await echoCard.waitFor({ timeout: 10_000 });
    await echoCard.getByTestId("tool-call-toggle").click();
    const executionPidText = await echoCard
      .getByTestId("tool-call-output")
      .getByText(/pid: \d+/)
      .innerText({ timeout: 10_000 });
    // Legacy calls use an executor-owned session, separate from discovery.
    const executionPid = Number(/pid: (\d+)/.exec(executionPidText)?.[1]);
    assert(isPidAlive(executionPid), "工具应由仍存活的真实 MCP 进程执行");
    assert(
      readdirSync(lifecycleDir).includes(`${executionPid}.started`),
      "执行进程必须来自同一 MCP 夹具"
    );

    await closeApp(app);
    app = null;
    console.log(
      "[e2e] 启动加载页 ② 慢主进程装配（MCP 阻塞停留 + 放行退场 + 工具立即可用）：OK"
    );

    // ===== ③ 加载期中途关闭：未就绪时关闭窗口直接退出进程（不驻留托盘）并清理在途 MCP =====
    clearDirectoryEntries(lifecycleDir);
    writeFileSync(join(lifecycleDir, "hold"), "hold");

    const earlyClose = await launchApp({ homeDir, waitForReady: false });
    app = earlyClose.app;
    window = earlyClose.window;

    const earlyMcpPid = await waitForMcpListingPid(lifecycleDir);
    await assertMinimalBootingOverlay(app, window, "加载期中途关闭前");

    const exited = waitForProcessExit(app, 10_000);
    // 模拟任务栏关闭 / Alt+F4（触发主窗口原生 close 事件，不调用 app.quit）
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].close();
    });
    const exitResult = await exited;
    assert(
      exitResult.code === 0 && exitResult.signal === null,
      `加载期中途关闭应直接干净退出进程而非驻留托盘，实际 ${JSON.stringify(exitResult)}`
    );
    app = null;

    await until(
      () => !isPidAlive(earlyMcpPid),
      `加载期中止退出后在途 fake MCP 子进程（PID=${earlyMcpPid}）应已退出`,
      5_000
    );
    console.log(
      "[e2e] 启动加载页 ③ 加载期中途关闭（直接退出进程 + 清理在途 MCP）：OK"
    );

    // ===== ⑤ 深色主题空缓存首帧：清空渲染缓存、仅预置 theme-settings.json → 首帧即深色无闪白 =====
    clearDirectoryEntries(lifecycleDir);
    writeFileSync(join(lifecycleDir, "hold"), "hold");
    rmSync(join(homeDir, "electron-user-data"), {
      recursive: true,
      force: true,
    });
    writeFileSync(
      join(homeDir, "theme-settings.json"),
      JSON.stringify({ theme: "dark" })
    );

    const dark = await launchApp({ homeDir, waitForReady: false });
    app = dark.app;
    window = dark.window;

    await waitForMcpListingPid(lifecycleDir);
    await assertMinimalBootingOverlay(app, window, "深色首帧");

    const darkSnap = await mainWindowSnapshot(app);
    assert(
      normalizeHexRgb(darkSnap.backgroundColor) === "#1f1e1c",
      `深色主题原生窗口底色应为 #1f1e1c，实际 ${darkSnap.backgroundColor}`
    );
    assert(
      darkSnap.themeSource === "dark",
      `深色主题 nativeTheme.themeSource 应为 dark，实际 ${darkSnap.themeSource}`
    );

    const darkVisual = await window.evaluate(() => {
      const overlay = document.querySelector('[data-testid="startup-screen"]');
      const wordmark = overlay?.querySelector(".startup-screen__wordmark");
      return {
        initialTheme: window.codexlike?.initialTheme ?? null,
        datasetTheme: document.documentElement.dataset.theme ?? null,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        overlayBg: overlay ? getComputedStyle(overlay).backgroundColor : null,
        wordmarkColor: wordmark ? getComputedStyle(wordmark).color : null,
      };
    });
    assert(
      darkVisual.initialTheme === "dark" &&
        darkVisual.datasetTheme === "dark" &&
        darkVisual.bodyBg === "rgb(31, 30, 28)" &&
        darkVisual.overlayBg === "rgb(31, 30, 28)" &&
        darkVisual.wordmarkColor === "rgb(230, 228, 223)",
      `空缓存深色启动首帧应全程暖深灰（无浅色闪白），实际 ${JSON.stringify(darkVisual)}`
    );

    writeFileSync(join(lifecycleDir, "release"), "release");
    await window
      .getByTestId("startup-screen")
      .waitFor({ state: "detached", timeout: 15_000 });
    await window.getByTestId("workspace-topbar").waitFor({ timeout: 10_000 });
    assert(
      (
        await window.evaluate(() => ({
          theme: document.documentElement.dataset.theme,
          bg: getComputedStyle(document.body).backgroundColor,
        }))
      ).theme === "dark",
      "深色首帧退场后工作台应保持深色主题"
    );

    await closeApp(app);
    app = null;
    console.log(
      "[e2e] 启动加载页 ⑤ 深色主题空缓存首帧（原生底色 + 渲染首帧暖深灰无闪白）：OK"
    );
  } finally {
    await closeApp(app).catch(() => {});
    server.closeAllConnections();
    server.close();
    cleanupDir(homeDir);
  }
}

/** ④ 开机静默启动（--hidden）：主窗口全程保持隐藏、不展示启动加载页且延迟最大化不抢显 */
async function testHiddenSilentStartup() {
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-startup-hidden-"));
  mkdirSync(join(homeDir, "workspace"));
  writeFileSync(
    join(homeDir, "launch-state.json"),
    JSON.stringify({
      bounds: { x: 100, y: 80, width: 1080, height: 640 },
      maximized: true,
    })
  );

  let app;
  try {
    const started = await launchApp({
      homeDir,
      args: ["--hidden"],
      waitForReady: false,
    });
    app = started.app;
    const window = started.window;

    const initialSnap = await mainWindowSnapshot(app);
    assert(!initialSnap.visible, "--hidden 启动首帧主窗口必须保持隐藏");
    assert(
      !initialSnap.maximized,
      "--hidden 启动不得因 maximized=true 提前最大化抢显窗口"
    );

    // 后台完成阶段二装配并静默卸载加载层，窗口始终不显示
    await window
      .getByTestId("startup-screen")
      .waitFor({ state: "detached", timeout: 15_000 });
    await delay(250);

    const settledSnap = await mainWindowSnapshot(app);
    assert(!settledSnap.visible, "--hidden 装配完成后主窗口仍必须保持隐藏");
    assert(
      !settledSnap.maximized,
      "--hidden 装配完成后延迟最大化仍应等待用户显窗"
    );
    assert(
      (await window.getByTestId("workspace-topbar").count()) === 1,
      "--hidden 后台应已完成工作台挂载，待托盘唤出即直接可见"
    );

    await closeApp(app);
    app = null;
    console.log(
      "[e2e] 启动加载页 ④ 开机静默启动 --hidden（全程隐藏 + 静默卸载加载页）：OK"
    );
  } finally {
    await closeApp(app).catch(() => {});
    cleanupDir(homeDir);
  }
}

/** ⑥ 致命 SQLite 打开失败：原地切错误态，展示可读错误与不可拖动的「关闭应用」按钮并干净退出 */
async function testFatalStartupError() {
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-startup-fatal-"));
  mkdirSync(join(homeDir, "workspace"));
  // 与主进程默认库文件同名的目录，触发真实 createSqliteTaskStore 打开异常
  mkdirSync(join(homeDir, "task-workbench.db"));

  let app;
  try {
    const started = await launchApp({ homeDir, waitForReady: false });
    app = started.app;
    const window = started.window;

    const failedOverlay = window.locator(
      '[data-testid="startup-screen"][data-phase="failed"]'
    );
    await failedOverlay.waitFor({ state: "visible", timeout: 15_000 });
    assert(
      (await failedOverlay.getAttribute("role")) === "alert",
      "致命错误态 role 应为 alert"
    );
    assert(
      (await failedOverlay.getAttribute("data-overlay-state")) === "visible",
      "致命错误态不应自动退场"
    );

    const messageNode = window.getByTestId("startup-error-message");
    await messageNode.waitFor({ state: "visible", timeout: 5_000 });
    const errorText = ((await messageNode.textContent()) ?? "").trim();
    assert(errorText.length > 0, "致命错误态必须展示非空可读错误原因");

    const quitButton = window.getByTestId("startup-quit-button");
    await quitButton.waitFor({ state: "visible", timeout: 5_000 });
    assert(await quitButton.isEnabled(), "「关闭应用」按钮应可点击");
    assert(
      ((await quitButton.textContent()) ?? "").trim() === "关闭应用",
      "致命错误态按钮文案应为「关闭应用」"
    );
    assert(
      (await quitButton.evaluate((el) =>
        getComputedStyle(el).getPropertyValue("-webkit-app-region")
      )) === "no-drag",
      "「关闭应用」按钮必须为 no-drag，避免被整页拖动区拦截"
    );
    // 真实 Win32 WM_NCHITTEST 命中校验：错误区与「关闭应用」按钮必须返回 HTCLIENT(1)，
    // 错误区外空白画布仍返回 HTCAPTION(2)（保持整页可拖动）。
    const overlayBox = await failedOverlay.boundingBox();
    const errorBox = await failedOverlay
      .locator(".startup-screen__error")
      .boundingBox();
    const messageBox = await messageNode.boundingBox();
    const quitBox = await quitButton.boundingBox();
    assert(
      overlayBox && errorBox && messageBox && quitBox,
      "致命错误态关键区域不可见"
    );
    const openCanvasX = overlayBox.x + 80;
    const openCanvasY = overlayBox.y + 80;
    assert(
      openCanvasX < errorBox.x ||
        openCanvasX > errorBox.x + errorBox.width ||
        openCanvasY < errorBox.y ||
        openCanvasY > errorBox.y + errorBox.height,
      "空白画布探测点必须位于 .startup-screen__error 之外"
    );
    const quitPoint = await clientPointToScreen(
      app,
      quitBox.x + quitBox.width / 2,
      quitBox.y + quitBox.height / 2
    );
    const errorMessagePoint = await clientPointToScreen(
      app,
      messageBox.x + messageBox.width / 2,
      messageBox.y + messageBox.height / 2
    );
    const openCanvasPoint = await clientPointToScreen(
      app,
      openCanvasX,
      openCanvasY
    );
    let lastFatalHits = [];
    await until(
      async () => {
        lastFatalHits = await nativeHitTestPoints(app, [
          quitPoint,
          errorMessagePoint,
          openCanvasPoint,
        ]);
        return (
          lastFatalHits[0] === WIN32_HTCLIENT &&
          lastFatalHits[1] === WIN32_HTCLIENT &&
          lastFatalHits[2] === WIN32_HTCAPTION
        );
      },
      () =>
        `致命错误态 Win32 WM_NCHITTEST 期望 [按钮=HTCLIENT(${WIN32_HTCLIENT}), 错误区=HTCLIENT(${WIN32_HTCLIENT}), 空白画布=HTCAPTION(${WIN32_HTCAPTION})]，实际 ${JSON.stringify(lastFatalHits)}`,
      5_000
    );
    for (const id of ["window-minimize", "window-maximize", "window-close"]) {
      assert(
        (await window.getByTestId(id).count()) === 0,
        `致命错误态不应渲染 ${id}`
      );
    }
    assert(
      (await window.getByTestId("workspace-topbar").count()) === 0,
      "致命错误态不应挂载工作台"
    );

    const exited = waitForProcessExit(app, 10_000);
    await quitButton.click();
    const exitResult = await exited;
    assert(
      exitResult.code === 0 && exitResult.signal === null,
      `点击「关闭应用」后进程应直接干净退出，实际 ${JSON.stringify(exitResult)}`
    );
    app = null;
    console.log(
      "[e2e] 启动加载页 ⑥ 致命初始化失败（可读错误 + no-drag「关闭应用」干净退出）：OK"
    );
  } finally {
    await closeApp(app).catch(() => {});
    cleanupDir(homeDir);
  }
}

async function main() {
  await testNormalColdStart();
  await testSlowBootEarlyCloseAndDarkFirstFrame();
  await testHiddenSilentStartup();
  await testFatalStartupError();
  console.log(
    "[e2e] 启动加载页全场景验收通过 ✅（正常冷启动 / 慢装配 / 加载期中途关闭 / --hidden 静默启动 / 深色空缓存首帧 / 致命失败关闭）"
  );
}

main().catch((error) => {
  console.error("[e2e] 启动加载页验收失败 ❌", error);
  process.exitCode = 1;
});
