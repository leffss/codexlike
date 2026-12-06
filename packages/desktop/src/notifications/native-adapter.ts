import { Notification } from "electron";
import type {
  NotificationAdapter,
  SystemNotification,
} from "./task-notifications";

export function createNativeNotificationAdapter(
  onError: (message: string) => void
): NotificationAdapter {
  const report = (message: string) => {
    try {
      onError(message);
    } catch {
      /* Diagnostics cannot break native callbacks. */
    }
  };
  return {
    send(input) {
      if (process.platform !== "win32" || !Notification.isSupported()) {
        report("当前环境不支持 Windows 系统通知");
        return;
      }
      const notification = new Notification({
        title: input.title,
        body: input.body,
        silent: input.silent,
      });
      notification.on("click", input.click);
      notification.on("failed", (_event, message) =>
        report(`系统通知发送失败：${message}`)
      );
      const dispose = () => {
        notification.removeAllListeners();
        notification.close();
      };
      try {
        notification.show();
      } catch (error) {
        try {
          dispose();
        } catch {
          /* Preserve the original delivery failure. */
        }
        throw error;
      }
      return dispose;
    },
  };
}

/** Only installed for isolated Electron automation; never constructs Electron.Notification. */
export function createRecordingNotificationAdapter(): NotificationAdapter {
  const records: SystemNotification[] = [];
  const boundary = {
    records,
    fail: false,
    click(index: number) {
      records[index]?.click();
    },
  };
  Object.assign(globalThis, { codexlikeTestNotifications: boundary });
  return {
    send(input) {
      if (boundary.fail) throw new Error("模拟系统通知发送失败");
      records.push(input);
    },
  };
}
