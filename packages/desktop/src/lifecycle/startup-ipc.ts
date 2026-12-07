import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";

import { IPC } from "../shared/ipc";
import type { StartupCoordinator } from "./startup";

/**
 * 启动状态握手 IPC（ADR 0046）：向主窗口主 frame 暴露只读启动状态查询与变更推送。
 * 必须在主窗口加载前端文档前注册，确保渲染层首帧即可无竞态完成先订阅后查询握手。
 */
export function registerStartupIpc(options: {
  window: BrowserWindow;
  coordinator: StartupCoordinator;
}): () => void {
  const { window: win, coordinator } = options;
  let disposed = false;

  function owned(event: IpcMainInvokeEvent): void {
    if (win.isDestroyed()) throw new Error("窗口已销毁");
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame
    ) {
      throw new Error("启动状态来源无效");
    }
  }

  const unsubscribe = coordinator.subscribe((state) => {
    if (disposed || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send(IPC.application.startupChanged, state);
  });

  ipcMain.handle(IPC.application.startupState, (event) => {
    owned(event);
    return coordinator.state();
  });

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    ipcMain.removeHandler(IPC.application.startupState);
  }

  win.once("closed", dispose);

  return dispose;
}
