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
  const disposers = new Set<() => void>();
  let closed = false;
  const reportError = (error: unknown) => {
    try {
      options.onError?.(String(error));
    } catch {
      /* Diagnostics are best effort. */
    }
  };
  return {
    observe(envelope: TaskEventEnvelope, record: TaskRecord | undefined) {
      if (closed || !record) return;
      const event = envelope.event;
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
      try {
        const settings = options.settings();
        if (
          !settings?.enabled ||
          !settings.interaction ||
          options.isViewing(record.id)
        )
          return;
        const dispose = options.adapter.send({
          title: record.title,
          body: "需要回应",
          silent: !settings.sound,
          click() {
            if (!closed) {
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
    },
  };
}
export type TaskNotifications = ReturnType<typeof createTaskNotifications>;
