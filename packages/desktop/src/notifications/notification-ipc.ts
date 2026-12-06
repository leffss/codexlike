import { randomUUID } from "node:crypto";
import { ipcMain, type BrowserWindow } from "electron";
import {
  IPC,
  type NotificationNavigation,
  type NotificationStatus,
} from "../shared/ipc";
import {
  createNotificationSettingsStore,
  parseNotificationSettings,
} from "./settings";

export async function registerNotificationHandlers(options: {
  dir: string;
  getWindow(): BrowserWindow | null;
  showWindow(): void;
}) {
  const store = createNotificationSettingsStore(options.dir);
  let status: NotificationStatus = {
    settings: null,
    error: null,
    diagnostic: null,
  };
  let presented: string | null = null;
  let pending: NotificationNavigation | null = null;
  let closed = false;
  async function readSettings() {
    try {
      status = { ...status, settings: await store.get(), error: null };
    } catch (error) {
      status = { ...status, settings: null, error: String(error) };
    }
    return status;
  }
  await readSettings();
  ipcMain.handle(IPC.notifications.get, readSettings);
  ipcMain.handle(IPC.notifications.set, async (_event, patch: unknown) => {
    const validated = parseNotificationSettings(patch);
    const saved = await store.set(validated);
    status = { ...status, settings: saved, error: null };
    return status;
  });
  ipcMain.handle(IPC.notifications.present, (_event, taskId: unknown) => {
    if (taskId !== null && typeof taskId !== "string")
      throw new Error("任务展示状态不合法");
    presented = taskId;
  });
  ipcMain.handle(IPC.notifications.pending, () => pending);
  ipcMain.handle(IPC.notifications.acknowledge, (_event, id: unknown) => {
    if (pending?.id === id) pending = null;
  });
  return {
    settings: () => status.settings,
    isViewing(taskId: string) {
      const win = options.getWindow();
      return (
        !!win &&
        !win.isDestroyed() &&
        win.isVisible() &&
        !win.isMinimized() &&
        win.isFocused() &&
        presented === taskId
      );
    },
    navigate(taskId: string) {
      if (closed) return;
      pending = { id: randomUUID(), taskId };
      options.showWindow();
      const win = options.getWindow();
      if (win && !win.isDestroyed())
        win.webContents.send(IPC.notifications.navigation, pending);
    },
    onError(message: string) {
      status = { ...status, diagnostic: message };
    },
    close() {
      closed = true;
      pending = null;
      presented = null;
    },
  };
}
