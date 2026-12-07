import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";

import { IPC } from "../shared/ipc";
import type { StartupCoordinator } from "./startup";

/**
 * 启动状态握手 IPC（ADR 0046）：向主窗口主 frame 暴露只读启动状态查询、变更推送，
 * 以及致命失败页点击「关闭应用」触发的专用直接退出通道。
 * 必须在主窗口加载前端文档前注册，确保渲染层首帧即可无竞态完成先订阅后查询握手。
 */
export function registerStartupIpc(options: {
  window: BrowserWindow;
  coordinator: StartupCoordinator;
  /** 仅在 failed 态由主 frame 调用，清理资源并直接退出进程 */
  onQuitOnFailure?: () => void | Promise<void>;
}): () => void {
  const { window: win, coordinator, onQuitOnFailure } = options;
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

  ipcMain.handle(IPC.application.quitOnStartupFailure, (event) => {
    owned(event);
    if (coordinator.state().phase !== "failed") {
      throw new Error("仅在启动失败态允许直接退出应用");
    }
    return onQuitOnFailure?.();
  });

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    ipcMain.removeHandler(IPC.application.startupState);
    ipcMain.removeHandler(IPC.application.quitOnStartupFailure);
  }

  win.once("closed", dispose);

  return dispose;
}
