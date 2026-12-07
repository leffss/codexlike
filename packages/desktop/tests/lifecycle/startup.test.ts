import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createStartupCoordinator } from "../../src/lifecycle/startup";
import { registerStartupIpc } from "../../src/lifecycle/startup-ipc";
import { IPC } from "../../src/shared/ipc";
import {
  formatInitialThemeArg,
  parseInitialThemeArg,
} from "../../src/theme/initial-theme-arg";

const bus = vi.hoisted(() => ({
  ipcHandlers: new Map<
    string,
    (event: unknown, ...args: unknown[]) => unknown
  >(),
  removedChannels: [] as string[],
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown
    ) => {
      bus.ipcHandlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      bus.removedChannels.push(channel);
      bus.ipcHandlers.delete(channel);
    },
  },
}));

class FakeMainWindow extends EventEmitter {
  destroyed = false;
  webContentsDestroyed = false;
  mainFrame = { id: "main-frame" };
  webContents = {
    mainFrame: this.mainFrame,
    send: vi.fn(),
    isDestroyed: () => this.webContentsDestroyed,
  };
  isDestroyed() {
    return this.destroyed;
  }
}

beforeEach(() => {
  bus.ipcHandlers.clear();
  bus.removedChannels.length = 0;
});

describe("启动协调器（ADR 0046）", () => {
  it("初始处于 booting，切至 ready 后通知订阅者且终态不可逆", () => {
    const coordinator = createStartupCoordinator();
    const seen: unknown[] = [];
    const unsubscribe = coordinator.subscribe((state) => seen.push(state));

    expect(coordinator.state()).toEqual({ phase: "booting" });
    expect(coordinator.markReady()).toBe(true);
    expect(coordinator.state()).toEqual({ phase: "ready" });
    expect(seen).toEqual([{ phase: "ready" }]);

    expect(coordinator.markReady()).toBe(false);
    expect(coordinator.markFailed(new Error("late failure"))).toBe(false);
    expect(coordinator.state()).toEqual({ phase: "ready" });
    expect(seen).toEqual([{ phase: "ready" }]);

    unsubscribe();
  });

  it("booting 切至 failed 时携带可读错误原因，终态后不可再切回 ready", () => {
    const coordinator = createStartupCoordinator();
    const listener = vi.fn();
    coordinator.subscribe(listener);

    expect(coordinator.markFailed(new Error("SQLite 数据库无法打开"))).toBe(
      true
    );
    expect(coordinator.state()).toEqual({
      phase: "failed",
      error: "SQLite 数据库无法打开",
    });
    expect(listener).toHaveBeenCalledWith({
      phase: "failed",
      error: "SQLite 数据库无法打开",
    });

    expect(coordinator.markReady()).toBe(false);
    expect(coordinator.markFailed("second error")).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("取消订阅后不再收到后续状态变化，空错误回退可读默认文案", () => {
    const coordinator = createStartupCoordinator();
    const listener = vi.fn();
    const unsubscribe = coordinator.subscribe(listener);
    unsubscribe();

    expect(coordinator.markFailed("   ")).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    expect(coordinator.state()).toEqual({
      phase: "failed",
      error: "应用启动初始化失败",
    });
  });
});

describe("启动握手 IPC（先订阅后就绪 / 先就绪后查询 / 来源校验）", () => {
  it("渲染层先查询 booting，主进程随后就绪时向主窗口推送 ready", () => {
    const win = new FakeMainWindow();
    const coordinator = createStartupCoordinator();
    registerStartupIpc({
      window: win as unknown as BrowserWindow,
      coordinator,
    });

    const query = bus.ipcHandlers.get(IPC.application.startupState);
    expect(query).toBeTypeOf("function");

    const ownerEvent = {
      sender: win.webContents,
      senderFrame: win.mainFrame,
    };
    expect(query!(ownerEvent)).toEqual({ phase: "booting" });

    coordinator.markReady();
    expect(win.webContents.send).toHaveBeenCalledWith(
      IPC.application.startupChanged,
      { phase: "ready" }
    );
    expect(query!(ownerEvent)).toEqual({ phase: "ready" });
  });

  it("主进程先就绪后渲染层才查询，直接返回一致的 ready 终态", () => {
    const win = new FakeMainWindow();
    const coordinator = createStartupCoordinator();
    coordinator.markReady();

    registerStartupIpc({
      window: win as unknown as BrowserWindow,
      coordinator,
    });

    const query = bus.ipcHandlers.get(IPC.application.startupState)!;
    expect(
      query({ sender: win.webContents, senderFrame: win.mainFrame })
    ).toEqual({ phase: "ready" });
  });

  it("校验来源窗口与主 frame：其他 sender 或子 frame 查询均被拒绝", () => {
    const win = new FakeMainWindow();
    const coordinator = createStartupCoordinator();
    registerStartupIpc({
      window: win as unknown as BrowserWindow,
      coordinator,
    });

    const query = bus.ipcHandlers.get(IPC.application.startupState)!;
    expect(() =>
      query({ sender: { other: true }, senderFrame: win.mainFrame })
    ).toThrow(/来源无效/);
    expect(() =>
      query({ sender: win.webContents, senderFrame: { id: "sub-frame" } })
    ).toThrow(/来源无效/);

    win.destroyed = true;
    expect(() =>
      query({ sender: win.webContents, senderFrame: win.mainFrame })
    ).toThrow(/销毁/);
  });

  it("窗口销毁或关闭后不再推送且清理 IPC handler", () => {
    const win = new FakeMainWindow();
    const coordinator = createStartupCoordinator();
    registerStartupIpc({
      window: win as unknown as BrowserWindow,
      coordinator,
    });

    win.emit("closed");
    expect(bus.removedChannels).toContain(IPC.application.startupState);
    expect(bus.removedChannels).toContain(IPC.application.quitOnStartupFailure);

    coordinator.markReady();
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it("quitOnStartupFailure 校验来源 frame 且仅在 failed 态允许触发退出", async () => {
    const win = new FakeMainWindow();
    const coordinator = createStartupCoordinator();
    const onQuitOnFailure = vi.fn(async () => {});
    registerStartupIpc({
      window: win as unknown as BrowserWindow,
      coordinator,
      onQuitOnFailure,
    });

    const quit = bus.ipcHandlers.get(IPC.application.quitOnStartupFailure);
    expect(quit).toBeTypeOf("function");

    const ownerEvent = {
      sender: win.webContents,
      senderFrame: win.mainFrame,
    };

    // booting 态拒绝直接退出
    expect(() => quit!(ownerEvent)).toThrow(/启动失败/);
    expect(onQuitOnFailure).not.toHaveBeenCalled();

    // 来源窗口或子 frame 校验失败均拒绝
    coordinator.markFailed(new Error("数据库不可写"));
    expect(() =>
      quit!({ sender: { other: true }, senderFrame: win.mainFrame })
    ).toThrow(/来源无效/);
    expect(() =>
      quit!({ sender: win.webContents, senderFrame: { id: "sub-frame" } })
    ).toThrow(/来源无效/);
    expect(onQuitOnFailure).not.toHaveBeenCalled();

    // failed 态 + 合法主 frame → 调用退出回调
    await quit!(ownerEvent);
    expect(onQuitOnFailure).toHaveBeenCalledOnce();
  });

  it("ready 态调用 quitOnStartupFailure 被拒绝，不绕过托盘与退出屏障", () => {
    const win = new FakeMainWindow();
    const coordinator = createStartupCoordinator();
    const onQuitOnFailure = vi.fn();
    coordinator.markReady();
    registerStartupIpc({
      window: win as unknown as BrowserWindow,
      coordinator,
      onQuitOnFailure,
    });

    const quit = bus.ipcHandlers.get(IPC.application.quitOnStartupFailure)!;
    expect(() =>
      quit({ sender: win.webContents, senderFrame: win.mainFrame })
    ).toThrow(/启动失败/);
    expect(onQuitOnFailure).not.toHaveBeenCalled();
  });
});

describe("首帧主题参数透传（不修改入口 URL）", () => {
  it("已保存主题生成与解析往返一致，未配置返回 null", () => {
    const darkArg = formatInitialThemeArg("dark");
    expect(darkArg).toBe("--codexlike-initial-theme=dark");
    expect(parseInitialThemeArg(["electron.exe", darkArg!])).toBe("dark");

    const lightArg = formatInitialThemeArg("light");
    expect(lightArg).toBe("--codexlike-initial-theme=light");
    expect(parseInitialThemeArg(["electron.exe", lightArg!])).toBe("light");

    expect(formatInitialThemeArg(null)).toBeNull();
    expect(parseInitialThemeArg(["electron.exe"])).toBeNull();
    expect(
      parseInitialThemeArg(["electron.exe", "--codexlike-initial-theme=sepia"])
    ).toBeNull();
  });
});
