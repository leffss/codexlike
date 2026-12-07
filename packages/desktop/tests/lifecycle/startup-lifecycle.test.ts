import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import { createStartupCoordinator } from "../../src/lifecycle/startup";
import {
  createStartupLifecycle,
  type StartupLifecycleApp,
  type StartupLifecycleWindow,
} from "../../src/lifecycle/startup-lifecycle";

class FakeWindow extends EventEmitter implements StartupLifecycleWindow {
  destroyed = false;
  visible = true;
  destroyCalls = 0;

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.visible;
  }

  destroy(): void {
    this.destroyCalls += 1;
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  }
}

class FakeApp extends EventEmitter implements StartupLifecycleApp {
  quit = vi.fn();
  exit = vi.fn();
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("启动生命周期控制器（ADR 0046 / ADR 0025）", () => {
  it("移交前关闭窗口：立刻中止剩余步骤、按 LIFO 清理已分配资源并直接退出进程", async () => {
    const win = new FakeWindow();
    const app = new FakeApp();
    const coordinator = createStartupCoordinator();
    const lifecycle = createStartupLifecycle({
      window: win,
      app,
      coordinator,
      onCleanupError: vi.fn(),
      onFatalError: vi.fn(),
    });

    const mcpConnecting = deferred<void>();
    const cleanupOrder: string[] = [];
    const afterMcpReached = vi.fn();
    const handoffRegistered = vi.fn();

    const runPromise = lifecycle.run(async (ctx) => {
      ctx.onCleanup(() => {
        cleanupOrder.push("launch-state-tracking");
      });
      ctx.onCleanup(() => {
        cleanupOrder.push("sqlite-persistence");
      });
      ctx.onCleanup(async () => {
        cleanupOrder.push("mcp-shutdown");
        mcpConnecting.resolve();
      });

      await mcpConnecting.promise;
      ctx.throwIfAborted();

      afterMcpReached();
      ctx.handoff(handoffRegistered);
    });

    // 模拟用户在 MCP 连接期间按 Alt+F4 / 任务栏关闭
    const closeEvent = { preventDefault: vi.fn() };
    win.emit("close", closeEvent);

    await runPromise;
    await vi.waitFor(() => {
      expect(app.quit).toHaveBeenCalledOnce();
    });

    expect(closeEvent.preventDefault).toHaveBeenCalledOnce();
    expect(lifecycle.isAborted()).toBe(true);
    expect(lifecycle.isHandedOff()).toBe(false);
    expect(cleanupOrder).toEqual([
      "mcp-shutdown",
      "sqlite-persistence",
      "launch-state-tracking",
    ]);
    expect(afterMcpReached).not.toHaveBeenCalled();
    expect(handoffRegistered).not.toHaveBeenCalled();
    expect(win.destroyCalls).toBe(1);
    // 提前关闭不切 failed 也不切 ready
    expect(coordinator.state()).toEqual({ phase: "booting" });
  });

  it("正式移交托盘与退出屏障后，关闭窗口恢复 ADR 0025 隐藏到托盘且不触发启动期清理或退出", async () => {
    const win = new FakeWindow();
    const app = new FakeApp();
    const coordinator = createStartupCoordinator();
    const lifecycle = createStartupLifecycle({
      window: win,
      app,
      coordinator,
      onCleanupError: vi.fn(),
      onFatalError: vi.fn(),
    });

    const phase2Cleanup = vi.fn();
    const minimizeToTray = vi.fn();

    await lifecycle.run(async (ctx) => {
      ctx.onCleanup(phase2Cleanup);
      const handed = ctx.handoff(() => {
        win.on("close", (event: { preventDefault(): void }) => {
          event.preventDefault();
          minimizeToTray();
        });
      });
      expect(handed).toBe(true);
    });

    expect(lifecycle.isHandedOff()).toBe(true);
    expect(coordinator.state()).toEqual({ phase: "ready" });

    // 移交后用户点 X：只隐藏到托盘，不触发提前关闭清理或 app.quit
    const closeEvent = { preventDefault: vi.fn() };
    win.emit("close", closeEvent);
    expect(closeEvent.preventDefault).toHaveBeenCalledOnce();
    expect(minimizeToTray).toHaveBeenCalledOnce();
    expect(phase2Cleanup).not.toHaveBeenCalled();
    expect(app.quit).not.toHaveBeenCalled();
    expect(win.destroyCalls).toBe(0);
  });

  it("未捕获致命错误：清理已分配资源、切入 failed 态且阻断托盘移交；后续点击关闭应用直接退出", async () => {
    const win = new FakeWindow();
    const app = new FakeApp();
    const coordinator = createStartupCoordinator();
    const onCleanupError = vi.fn();
    const onFatalError = vi.fn();
    const lifecycle = createStartupLifecycle({
      window: win,
      app,
      coordinator,
      onCleanupError,
      onFatalError,
    });

    const cleanupOrder: string[] = [];
    const handoffRegistered = vi.fn();

    await lifecycle.run(async (ctx) => {
      ctx.onCleanup(() => {
        cleanupOrder.push("launch-state-tracking");
      });
      ctx.onCleanup(() => {
        cleanupOrder.push("broken-cleanup");
        throw new Error("cleanup boom");
      });
      throw new Error("SQLITE_CANTOPEN: 无法打开 task-workbench.db");
      // eslint-disable-next-line no-unreachable
      ctx.handoff(handoffRegistered);
    });

    expect(lifecycle.isHandedOff()).toBe(false);
    expect(handoffRegistered).not.toHaveBeenCalled();
    expect(onFatalError).toHaveBeenCalledOnce();
    expect(onCleanupError).toHaveBeenCalledOnce();
    expect(cleanupOrder).toEqual(["broken-cleanup", "launch-state-tracking"]);
    expect(coordinator.state()).toEqual({
      phase: "failed",
      error: "SQLITE_CANTOPEN: 无法打开 task-workbench.db",
    });
    // 窗口保留以展示错误页，尚未退出进程
    expect(win.isDestroyed()).toBe(false);
    expect(app.quit).not.toHaveBeenCalled();

    // 用户点击错误页「关闭应用」→ 直接退出，不重复执行已跑过的清理
    await lifecycle.quitFromFailure();
    expect(cleanupOrder).toEqual(["broken-cleanup", "launch-state-tracking"]);
    expect(win.destroyCalls).toBe(1);
    expect(app.quit).toHaveBeenCalledOnce();
  });

  it("failed 态下用户按 Alt+F4 / 任务栏关闭窗口同样直接退出进程", async () => {
    const win = new FakeWindow();
    const app = new FakeApp();
    const coordinator = createStartupCoordinator();
    const lifecycle = createStartupLifecycle({
      window: win,
      app,
      coordinator,
      onFatalError: vi.fn(),
    });

    await lifecycle.run(async () => {
      throw new Error("核心配置损坏");
    });

    expect(coordinator.state()).toEqual({
      phase: "failed",
      error: "核心配置损坏",
    });

    const closeEvent = { preventDefault: vi.fn() };
    win.emit("close", closeEvent);
    await vi.waitFor(() => {
      expect(app.quit).toHaveBeenCalledOnce();
    });
    expect(closeEvent.preventDefault).toHaveBeenCalledOnce();
    expect(win.destroyCalls).toBe(1);
  });

  it("非致命局部失败（被内部 catch 降级）不阻断正常移交与 ready", async () => {
    const win = new FakeWindow();
    const app = new FakeApp();
    const coordinator = createStartupCoordinator();
    const lifecycle = createStartupLifecycle({
      window: win,
      app,
      coordinator,
      onFatalError: vi.fn(),
    });

    const warnings: string[] = [];
    const handoffRegistered = vi.fn();

    await lifecycle.run(async (ctx) => {
      await Promise.reject(new Error("搜索配置无法解密")).catch(() => {
        warnings.push("search-degraded");
      });
      await Promise.reject(new Error("单个 MCP 连接失败")).catch(() => {
        warnings.push("mcp-degraded");
      });
      ctx.handoff(handoffRegistered);
    });

    expect(warnings).toEqual(["search-degraded", "mcp-degraded"]);
    expect(handoffRegistered).toHaveBeenCalledOnce();
    expect(lifecycle.isHandedOff()).toBe(true);
    expect(coordinator.state()).toEqual({ phase: "ready" });
  });

  it("移交前连续多次关闭事件幂等：每个资源清理仅执行一次，进程仅退出一次", async () => {
    const win = new FakeWindow();
    const app = new FakeApp();
    const coordinator = createStartupCoordinator();
    const lifecycle = createStartupLifecycle({
      window: win,
      app,
      coordinator,
    });

    const cleanupGate = deferred<void>();
    const cleanup = vi.fn(async () => {
      await cleanupGate.promise;
    });

    const runPromise = lifecycle.run(async (ctx) => {
      ctx.onCleanup(cleanup);
      await cleanupGate.promise;
      ctx.throwIfAborted();
    });

    win.emit("close", { preventDefault: vi.fn() });
    win.emit("close", { preventDefault: vi.fn() });
    app.emit("before-quit", { preventDefault: vi.fn() });

    cleanupGate.resolve();
    await runPromise;
    await vi.waitFor(() => {
      expect(app.quit).toHaveBeenCalledOnce();
    });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(win.destroyCalls).toBe(1);
  });

  it("提前关闭清理挂起时，超时兜底强制销毁窗口并调用 app.exit(0)", async () => {
    vi.useFakeTimers();
    try {
      const win = new FakeWindow();
      const app = new FakeApp();
      const coordinator = createStartupCoordinator();
      const lifecycle = createStartupLifecycle({
        window: win,
        app,
        coordinator,
        forceExitTimeoutMs: 500,
      });

      const neverResolves = new Promise<void>(() => {});
      void lifecycle.run(async (ctx) => {
        ctx.onCleanup(() => neverResolves);
        await neverResolves;
      });

      win.emit("close", { preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(500);

      expect(win.destroyCalls).toBe(1);
      expect(app.exit).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("静默隐藏启动发生致命错误时主动显窗展示错误页，正常启动或提前中止时不显窗", async () => {
    // 1. --hidden 静默启动 + 致命失败 → 显窗展示错误页，避免无托盘僵尸进程
    const hiddenFailWin = new FakeWindow();
    hiddenFailWin.visible = false;
    const hiddenFailApp = new FakeApp();
    const hiddenFailCoordinator = createStartupCoordinator();
    const revealOnFail = vi.fn(() => {
      hiddenFailWin.visible = true;
    });
    const hiddenFailLifecycle = createStartupLifecycle({
      window: hiddenFailWin,
      app: hiddenFailApp,
      coordinator: hiddenFailCoordinator,
      onFatalError: vi.fn(),
      revealWindow: revealOnFail,
    });

    await hiddenFailLifecycle.run(async () => {
      throw new Error("SQLITE_CANTOPEN: 数据库打开失败");
    });

    expect(hiddenFailCoordinator.state()).toEqual({
      phase: "failed",
      error: "SQLITE_CANTOPEN: 数据库打开失败",
    });
    expect(revealOnFail).toHaveBeenCalledOnce();
    expect(hiddenFailWin.isVisible()).toBe(true);

    // 2. --hidden 静默启动 + 正常移交 → 保持隐藏，不显窗
    const hiddenOkWin = new FakeWindow();
    hiddenOkWin.visible = false;
    const hiddenOkApp = new FakeApp();
    const hiddenOkCoordinator = createStartupCoordinator();
    const revealOnOk = vi.fn();
    const hiddenOkLifecycle = createStartupLifecycle({
      window: hiddenOkWin,
      app: hiddenOkApp,
      coordinator: hiddenOkCoordinator,
      revealWindow: revealOnOk,
    });

    await hiddenOkLifecycle.run(async (ctx) => {
      ctx.handoff(() => {});
    });

    expect(hiddenOkCoordinator.state()).toEqual({ phase: "ready" });
    expect(revealOnOk).not.toHaveBeenCalled();
    expect(hiddenOkWin.isVisible()).toBe(false);

    // 3. --hidden 静默启动 + 移交前外部中止 → 不显窗
    const hiddenAbortWin = new FakeWindow();
    hiddenAbortWin.visible = false;
    const hiddenAbortApp = new FakeApp();
    const hiddenAbortCoordinator = createStartupCoordinator();
    const revealOnAbort = vi.fn();
    const hiddenAbortLifecycle = createStartupLifecycle({
      window: hiddenAbortWin,
      app: hiddenAbortApp,
      coordinator: hiddenAbortCoordinator,
      revealWindow: revealOnAbort,
    });

    const gate = deferred<void>();
    const abortRun = hiddenAbortLifecycle.run(async (ctx) => {
      await gate.promise;
      ctx.throwIfAborted();
    });

    hiddenAbortApp.emit("before-quit", { preventDefault: vi.fn() });
    gate.resolve();
    await abortRun;
    await vi.waitFor(() => {
      expect(hiddenAbortApp.quit).toHaveBeenCalledOnce();
    });

    expect(revealOnAbort).not.toHaveBeenCalled();
  });
});
