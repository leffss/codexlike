import type { TaskRecord } from "@codexlike/agent-core/node";
import type { TaskEventEnvelope } from "../shared/ipc";
import type { NotificationSettings } from "./settings";

export interface SystemNotification {
  title: string;
  body: string;
  silent: boolean;
  click(): void;
}
/** The only OS delivery boundary. A returned disposer closes the native notification. */
export interface NotificationAdapter {
  send(input: SystemNotification): void | (() => void);
}
export function createTaskNotifications(options: {
  settings(): NotificationSettings | null;
  isViewing(taskId: string): boolean;
  adapter: NotificationAdapter;
  navigate(taskId: string): void;
  onError?(message: string): void;
}) {
  const waiting = new Map<string, Set<string>>();
  const seenRequests = new Set<string>();
  // A completed ordinary reply remains a candidate until the host proves both
  // execution and queue preparation have settled. This is not a delivery queue.
  const completions = new Map<string, string>();
  const stopped = new Set<string>();
  const outcomes = new Set<string>();
  const disposers = new Set<() => void>();
  let closed = false;
  let suspended = false;
  const reportError = (error: unknown) => {
    try {
      options.onError?.(String(error));
    } catch {
      /* Diagnostics are best effort. */
    }
  };
  function send(
    record: TaskRecord,
    category: "interaction" | "completion" | "failure",
    body: string
  ) {
    if (closed || suspended) return;
    try {
      const settings = options.settings();
      if (
        !settings?.enabled ||
        !settings[category] ||
        options.isViewing(record.id)
      )
        return;
      const dispose = options.adapter.send({
        title: record.title,
        body,
        silent: !settings.sound,
        click() {
          if (!closed && !suspended) {
            try {
              options.navigate(record.id);
            } catch (error) {
              reportError(error);
            }
          }
        },
      });
      if (dispose) disposers.add(dispose);
    } catch (error) {
      reportError(error);
    }
  }
  /** Shared identity with goal failure handling: use the accepted executionId. */
  function failure(record: TaskRecord | undefined, identity: string) {
    if (!record || closed || stopped.has(record.id)) return;
    completions.delete(record.id);
    const key = `${record.id}:${identity}`;
    if (outcomes.has(key)) return;
    outcomes.add(key);
    send(record, "failure", "异常停止");
  }
  return {
    failure,
    suspend() {
      suspended = true;
    },
    resume() {
      suspended = false;
    },
    goalCompleted(record: TaskRecord | undefined, identity: string) {
      if (!record || closed || stopped.has(record.id)) return;
      completions.delete(record.id);
      const key = `${record.id}:goal-completed:${identity}`;
      if (outcomes.has(key)) return;
      outcomes.add(key);
      send(record, "completion", "目标已完成");
    },
    stop(taskId: string) {
      stopped.add(taskId);
      completions.delete(taskId);
    },
    observe(
      envelope: TaskEventEnvelope,
      record: TaskRecord | undefined,
      ordinary = true
    ) {
      if (closed || !record) return;
      const event = envelope.event;
      if (event.type === "error") {
        failure(record, envelope.executionId);
        return;
      }
      if (event.type === "assistant-done") {
        const key = `${record.id}:${envelope.executionId}`;
        if (outcomes.has(key)) return;
        outcomes.add(key);
        if (ordinary && !stopped.has(record.id))
          completions.set(record.id, envelope.executionId);
        return;
      }
      if (
        event.type !== "interaction-request" &&
        event.type !== "interaction-resolved"
      )
        return;
      const interaction = event.interaction;
      let requests = waiting.get(record.id);
      if (!requests) {
        requests = new Set();
        waiting.set(record.id, requests);
      }
      if (event.type === "interaction-resolved") {
        requests.delete(interaction.request.id);
        return;
      }
      if (
        interaction.status !== "pending" ||
        seenRequests.has(interaction.request.id)
      )
        return;
      seenRequests.add(interaction.request.id);
      const alreadyWaiting = requests.size > 0;
      requests.add(interaction.request.id);
      if (alreadyWaiting) return;
      send(record, "interaction", "需要回应");
    },
    /** Preparation is new work too; a prior successful reply is no longer final. */
    begin(taskId: string) {
      stopped.delete(taskId);
      completions.delete(taskId);
    },
    settle(taskId: string, record: TaskRecord | undefined, idle: boolean) {
      if (!idle || !record || !completions.delete(taskId)) return;
      send(record, "completion", "执行结束");
    },
    close() {
      closed = true;
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* OS cleanup must not block exit */
        }
      }
      disposers.clear();
      waiting.clear();
      completions.clear();
      stopped.clear();
      outcomes.clear();
      seenRequests.clear();
    },
  };
}
export type TaskNotifications = ReturnType<typeof createTaskNotifications>;
