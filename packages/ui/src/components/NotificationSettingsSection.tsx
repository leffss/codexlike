import { useEffect, useState } from "react";
import type {
  NotificationSettings,
  NotificationStatus,
} from "@codexlike/desktop/ipc";

const switches: [keyof NotificationSettings, string][] = [
  ["enabled", "启用通知"],
  ["interaction", "需要回应"],
  ["completion", "执行结束"],
  ["failure", "异常停止"],
  ["sound", "声音"],
];
export function NotificationSettingsSection() {
  const api =
    typeof window === "undefined" ? undefined : window.codexlike?.notifications;
  const [status, setStatus] = useState<NotificationStatus | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  async function refresh() {
    setError("");
    try {
      if (api) setStatus(await api.get());
    } catch (error) {
      setError(String(error));
    }
  }
  useEffect(() => {
    void refresh();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  async function save(key: keyof NotificationSettings, value: boolean) {
    if (!api) return;
    setSaving(true);
    setError("");
    try {
      setStatus(await api.set({ [key]: value }));
    } catch (error) {
      setError(String(error));
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-medium text-fg">通知</h2>
      <p className="text-xs text-fg-muted">
        任务需要回应、执行结束或异常停止时发送 Windows
        系统通知。仅显示任务标题与事件类型，默认静音。
      </p>
      {(error || status?.error) && (
        <p role="alert" className="text-sm text-danger-fg">
          {error || status?.error}
        </p>
      )}
      <button
        type="button"
        onClick={() => void refresh()}
        className="self-start text-sm text-fg-muted hover:text-fg"
      >
        重新读取通知设置
      </button>
      {switches.map(([key, label]) => (
        <label key={key} className="flex items-center gap-2 text-sm text-fg">
          <input
            id={`setting-notifications-${key}`}
            data-testid={`notifications-${key}`}
            type="checkbox"
            disabled={saving || !status?.settings}
            checked={status?.settings?.[key] ?? false}
            onChange={(event) => void save(key, event.target.checked)}
          />
          {label}
        </label>
      ))}
      <p
        data-testid="notifications-diagnostic"
        role="status"
        className="text-xs text-fg-muted"
      >
        {status?.diagnostic ??
          "暂无已检测故障；系统勿扰或通知设置可能影响展示，应用无法确认是否已展示。"}
      </p>
    </section>
  );
}
