import { ipcMain, type IpcMainInvokeEvent } from "electron";

import { IPC } from "../shared/ipc";
import {
  parseDisplaySettingsInput,
  type DisplaySettingsStore,
} from "./display-settings-store";

/**
 * 注册消息流显示设置的 IPC 指令（ADR 0041 二期票 06）。
 * 与现有设置频道同构：get 直读 store；set 经边界解析与 store 校验落盘。
 * 开关状态由渲染端 FinalTextOnlyProvider 持有，保存后已打开任务立即生效。
 */
export function registerDisplaySettingsHandlers(options: {
  store: DisplaySettingsStore;
}): void {
  const { store } = options;
  ipcMain.handle(IPC.displaySettings.get, () => store.get());
  ipcMain.handle(
    IPC.displaySettings.set,
    (_e: IpcMainInvokeEvent, input: unknown) => {
      const parsed = parseDisplaySettingsInput(input);
      return store.set(parsed).catch((error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      });
    }
  );
}
