import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexLikeApi } from "../../src/shared/ipc";

const bridge = vi.hoisted(() => ({
  api: null as CodexLikeApi | null,
  invoke: vi.fn(async (..._args: unknown[]) => undefined),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: CodexLikeApi) => {
      bridge.api = api;
    },
  },
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => unknown) => {
      if (bridge.handlers.has(name)) throw new Error(`重复通道 ${name}`);
      bridge.handlers.set(name, fn);
    },
  },
  ipcRenderer: {
    invoke: bridge.invoke,
    on: () => {},
    removeListener: () => {},
  },
}));

import { IPC } from "../../src/shared/ipc";
import { createDisplaySettingsStore } from "../../src/display/display-settings-store";
import { registerDisplaySettingsHandlers } from "../../src/display/display-settings-ipc";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  bridge.handlers.clear();
  bridge.invoke.mockClear();
  bridge.api = null;
});

/**
 * 只看正文设置 IPC（ADR 0041 二期票 06）：get/set 与现有设置频道同构，
 * 主进程 handler 持有 store，preload 暴露 displaySettings 命名空间转发。
 */
describe("display-settings IPC", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "codexlike-display-settings-ipc-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = createDisplaySettingsStore({ dir });
    registerDisplaySettingsHandlers({ store });
    return { store };
  }

  function invokeSet(input: unknown): Promise<unknown> {
    const handler = bridge.handlers.get(IPC.displaySettings.set)!;
    return (async () => handler({}, input))();
  }

  it("get/set 注册到 display-settings:* 频道；默认关闭，set 落盘后 get 读到", async () => {
    setup();
    expect(bridge.handlers.has(IPC.displaySettings.get)).toBe(true);
    expect(bridge.handlers.has(IPC.displaySettings.set)).toBe(true);

    await expect(
      bridge.handlers.get(IPC.displaySettings.get)!({}, undefined)
    ).resolves.toEqual({ finalTextOnly: false });
    await expect(invokeSet({ finalTextOnly: true })).resolves.toEqual({
      finalTextOnly: true,
    });
    await expect(
      bridge.handlers.get(IPC.displaySettings.get)!({}, undefined)
    ).resolves.toEqual({ finalTextOnly: true });
  });

  it("set：非法输入以中文异常抛回且不落盘", async () => {
    const { store } = setup();
    await expect(invokeSet({ finalTextOnly: "true" })).rejects.toThrow(
      "只看正文必须是布尔值"
    );
    await expect(invokeSet(null)).rejects.toThrow("输入不合法");
    await expect(store.get()).resolves.toEqual({ finalTextOnly: false });
  });

  it("preload 暴露 displaySettings 命名空间，转发同名 channel", async () => {
    await import("../../src/preload");
    const api = bridge.api!;
    expect("displaySettings" in api).toBe(true);

    await api.displaySettings!.get();
    expect(bridge.invoke).toHaveBeenLastCalledWith(IPC.displaySettings.get);
    await api.displaySettings!.set({ finalTextOnly: true });
    expect(bridge.invoke).toHaveBeenLastCalledWith(IPC.displaySettings.set, {
      finalTextOnly: true,
    });
  });
});
