import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "../storage/json-file";

export interface NotificationSettings {
  enabled: boolean;
  interaction: boolean;
  completion: boolean;
  failure: boolean;
  sound: boolean;
}
export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enabled: true,
  interaction: true,
  completion: true,
  failure: true,
  sound: false,
};
export function parseNotificationSettings(
  input: unknown
): Partial<NotificationSettings> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("通知设置输入不合法");
  for (const [key, value] of Object.entries(input)) {
    if (
      !Object.hasOwn(DEFAULT_NOTIFICATION_SETTINGS, key) ||
      typeof value !== "boolean"
    )
      throw new Error("通知设置只能包含已知的布尔开关");
  }
  return input as Partial<NotificationSettings>;
}
export function createNotificationSettingsStore(dir: string) {
  const path = join(dir, "notification-settings.json");
  const load = () => ({
    ...DEFAULT_NOTIFICATION_SETTINGS,
    ...parseNotificationSettings(readJsonFile<unknown>(path, {})),
  });
  return {
    async get(): Promise<NotificationSettings> {
      return load();
    },
    async set(
      patch: Partial<NotificationSettings>
    ): Promise<NotificationSettings> {
      const validated = parseNotificationSettings(patch);
      const next = { ...load(), ...validated };
      writeJsonFile(path, next);
      return next;
    },
  };
}
