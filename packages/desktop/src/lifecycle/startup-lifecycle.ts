import type { StartupCoordinator } from "./startup";

/**
 * 阶段二启动生命周期控制器（ADR 0046 / ADR 0025）：
 * 统一管理「主窗口提前显窗 → 正式移交托盘驻留与退出屏障」之间的三条边界：
 * 1. 移交前提前关闭（Alt+F4 / 任务栏关闭 / 外部 before-quit）：中止剩余装配、
 *    按 LIFO 逆序安全清理已分配资源并直接退出进程（不进托盘、不弹退出确认）；
 * 2. 移交前未捕获致命异常：清理已分配资源、切至 `failed` 态携带可读原因、
 *    阻断托盘与退出屏障接管，并保留直接关闭/退出通道；
 * 3. 正常移交：原子摘除启动期关闭拦截、移交托盘驻留与退出屏障、释放阶段二
 *    清理清单所有权并将协调器推进至 `ready`。
 */

export interface StartupLifecycleWindow {
  on(
    event: "close",
    listener: (event: { preventDefault(): void }) => void
  ): unknown;
  removeListener(
    event: "close",
    listener: (event: { preventDefault(): void }) => void
  ): unknown;
  isDestroyed(): boolean;
  isVisible(): boolean;
  destroy(): void;
}

export interface StartupLifecycleApp {
  on(
    event: "before-quit",
    listener: (event: { preventDefault(): void }) => void
  ): unknown;
  removeListener(
    event: "before-quit",
    listener: (event: { preventDefault(): void }) => void
  ): unknown;
  quit(): void;
  exit(exitCode?: number): void;
}

export interface StartupPhaseContext {
  /** 是否已在移交前中止（窗口关闭 / 外部退出） */
  isAborted(): boolean;
  /** 若已中止则抛出内部中止信号，立刻短路剩余装配步骤 */
  throwIfAborted(): void;
  /**
   * 登记阶段二已分配资源的收尾回调（SQLite close、MCP shutdown、timer dispose 等）。
   * 中止或致命失败时按 LIFO 逆序各执行一次；移交成功后所有权转交退出屏障。
   */
  onCleanup(cleanup: () => void | Promise<void>): void;
  /**
   * 原子移交：若未中止则摘除启动期关闭拦截、执行托盘与退出屏障注册、释放阶段二
   * 收尾清单并把协调器推进至 `ready`；已中止则返回 false 且不执行 registerHandoff。
   */
  handoff(registerHandoff: () => void): boolean;
}

export interface StartupLifecycle {
  isAborted(): boolean;
  isHandedOff(): boolean;
  run(assemble: (ctx: StartupPhaseContext) => Promise<void>): Promise<void>;
  /** 致命失败页「关闭应用」触发的直接退出（清理残余资源并退出进程，不走托盘/退出屏障） */
  quitFromFailure(): Promise<void>;
}

const DEFAULT_FORCE_EXIT_TIMEOUT_MS = 2_000;

class StartupAbortedError extends Error {
  constructor() {
    super("应用在启动完成前已关闭");
    this.name = "StartupAbortedError";
  }
}

interface CleanupEntry {
  fn: () => void | Promise<void>;
  ran: boolean;
}

export function createStartupLifecycle(options: {
  window: StartupLifecycleWindow;
  app: StartupLifecycleApp;
  coordinator: StartupCoordinator;
  /** 清理/退出挂起时的兜底强退超时（ms），默认 2000 */
  forceExitTimeoutMs?: number;
  onCleanupError?: (error: unknown) => void;
  onFatalError?: (error: unknown) => void;
  /** 致命失败且窗口仍隐藏（如 --hidden 静默启动）时显窗展示错误页，避免无托盘僵尸进程 */
  revealWindow?: () => void;
}): StartupLifecycle {
  const { window: win, app, coordinator } = options;
  const forceExitTimeoutMs =
    options.forceExitTimeoutMs ?? DEFAULT_FORCE_EXIT_TIMEOUT_MS;
  const onCleanupError =
    options.onCleanupError ??
    ((error: unknown) => {
      console.warn("[main] 启动中止清理资源失败：", error);
    });
  const onFatalError =
    options.onFatalError ??
    ((error: unknown) => {
      console.error("[main] 启动初始化失败：", error);
    });

  let aborted = false;
  let handedOff = false;
  let exiting = false;
  let exitPromise: Promise<void> | null = null;
  const cleanups: CleanupEntry[] = [];
  let cleanupChain: Promise<void> = Promise.resolve();

  async function drainCleanups(): Promise<void> {
    while (true) {
      let next: CleanupEntry | undefined;
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        if (!cleanups[i]!.ran) {
          next = cleanups[i]!;
          break;
        }
      }
      if (!next) break;
      next.ran = true;
      try {
        await next.fn();
      } catch (error) {
        onCleanupError(error);
      }
    }
  }

  function runCleanups(): Promise<void> {
    const run = cleanupChain.then(drainCleanups, drainCleanups);
    cleanupChain = run;
    return run;
  }

  function onPreHandoffExit(event: { preventDefault(): void }): void {
    if (exiting || handedOff) return;
    event.preventDefault();
    void abortAndExit();
  }

  function attachPreHandoffListeners(): void {
    win.on("close", onPreHandoffExit);
    app.on("before-quit", onPreHandoffExit);
  }

  function detachPreHandoffListeners(): void {
    win.removeListener("close", onPreHandoffExit);
    app.removeListener("before-quit", onPreHandoffExit);
  }

  function abortAndExit(): Promise<void> {
    if (handedOff) return Promise.resolve();
    aborted = true;
    if (exitPromise) return exitPromise;

    exitPromise = (async () => {
      const forceExitTimer = setTimeout(() => {
        if (!win.isDestroyed()) win.destroy();
        app.exit(0);
      }, forceExitTimeoutMs);
      forceExitTimer.unref?.();

      await runCleanups();

      exiting = true;
      detachPreHandoffListeners();
      if (!win.isDestroyed()) win.destroy();
      app.quit();
    })();
    return exitPromise;
  }

  attachPreHandoffListeners();

  const context: StartupPhaseContext = {
    isAborted() {
      return aborted;
    },
    throwIfAborted() {
      if (aborted) throw new StartupAbortedError();
    },
    onCleanup(cleanup) {
      if (handedOff) return;
      cleanups.push({ fn: cleanup, ran: false });
    },
    handoff(registerHandoff) {
      if (aborted || handedOff) return false;
      detachPreHandoffListeners();
      try {
        registerHandoff();
      } catch (error) {
        if (!aborted) attachPreHandoffListeners();
        throw error;
      }
      handedOff = true;
      cleanups.length = 0;
      coordinator.markReady();
      return true;
    },
  };

  return {
    isAborted() {
      return aborted;
    },
    isHandedOff() {
      return handedOff;
    },
    async run(assemble) {
      try {
        await assemble(context);
      } catch (error) {
        if (aborted || error instanceof StartupAbortedError) {
          await runCleanups();
          return;
        }
        onFatalError(error);
        await runCleanups();
        if (!aborted && !handedOff) {
          coordinator.markFailed(error);
          if (!win.isDestroyed() && !win.isVisible()) {
            options.revealWindow?.();
          }
        }
        return;
      }
      if (aborted && !handedOff) {
        await runCleanups();
      }
    },
    quitFromFailure() {
      return abortAndExit();
    },
  };
}
