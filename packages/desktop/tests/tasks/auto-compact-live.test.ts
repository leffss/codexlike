import { afterEach, describe, expect, it } from "vitest";
import {
  createSqliteTaskStore,
  createTaskManager,
  type CompactCheckpointRecord,
} from "@codexlike/agent-core/node";

import {
  createTaskNotifications,
  type SystemNotification,
} from "../../src/notifications/task-notifications";
import { createLiveTasks } from "../../src/tasks/live-tasks";

const stores: ReturnType<typeof createSqliteTaskStore>[] = [];
function memoryStore() {
  const store = createSqliteTaskStore(":memory:");
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

function sampleCheckpoint(taskId: string): CompactCheckpointRecord {
  return {
    id: "cp-auto-1",
    taskId,
    trigger: "auto",
    summary: "## 目标与用户约束\n- 持续排查",
    retainedFrom: {
      boundary: "intra-turn",
      turnMessageId: "u1",
      fromToolRoundId: "r2",
    },
    turnId: "u1",
    afterToolRoundId: "r2",
    messagesCompacted: 2,
    toolRoundsCompacted: 1,
    keptRounds: 1,
    contextTokensBefore: 3600,
    contextTokensAfter: 1200,
    createdAt: "2026-12-08T08:00:05.000Z",
  };
}

describe("宿主运行态与通知：自动压缩阶段事件（ADR 0043 / ADR 0047）", () => {
  it("auto-compact-start/end 驱动 TaskActivity.autoCompacting 并在切任务 view 中保真，且绝不触发系统后台通知", () => {
    const persistence = memoryStore();
    const manager = createTaskManager({ persistence });
    const task = manager.create({
      workspacePath: "C:/work/demo",
      title: "长工具任务",
    });
    const live = createLiveTasks(manager);
    const sent: SystemNotification[] = [];
    const notifications = createTaskNotifications({
      settings: () => ({
        enabled: true,
        interaction: true,
        completion: true,
        failure: true,
        sound: false,
      }),
      isViewing: () => false,
      adapter: {
        send(input) {
          sent.push(input);
        },
      },
      navigate() {},
    });

    notifications.begin(task.id);
    live.begin(task.id, "exec-1");

    const startEnv = live.accept(task.id, "exec-1", {
      type: "auto-compact-start",
      phase: "intra-turn",
    });
    expect(startEnv?.activity.running).toBe(true);
    expect(startEnv?.activity.autoCompacting).toBe(true);
    expect(live.view(task.id)?.activity.autoCompacting).toBe(true);
    notifications.observe(startEnv!, task.record, true);

    const cpEnv = live.accept(task.id, "exec-1", {
      type: "compact-checkpoint",
      checkpoint: sampleCheckpoint(task.id),
    });
    expect(cpEnv?.activity.running).toBe(true);
    expect(cpEnv?.activity.autoCompacting).toBe(true);
    notifications.observe(cpEnv!, task.record, true);

    const endEnv = live.accept(task.id, "exec-1", {
      type: "auto-compact-end",
      phase: "intra-turn",
      outcome: "checkpoint",
    });
    expect(endEnv?.activity.running).toBe(true);
    expect(endEnv?.activity.autoCompacting).toBeUndefined();
    expect(live.view(task.id)?.activity.autoCompacting).toBeUndefined();
    notifications.observe(endEnv!, task.record, true);

    // 整个自动压缩过程零后台通知
    expect(sent).toEqual([]);

    // 回合真正结束且空闲时才按 ADR 0043 发出一次普通「执行结束」通知
    const doneEnv = live.accept(task.id, "exec-1", {
      type: "assistant-done",
      message: {
        id: "a1",
        taskId: task.id,
        role: "assistant",
        content: "已完成",
        createdAt: "2026-12-08T08:00:10.000Z",
      },
    });
    notifications.observe(doneEnv!, task.record, true);
    notifications.settle(task.id, task.record, true);
    expect(sent.map((n) => n.body)).toEqual(["执行结束"]);
  });

  it("自动压缩期间用户停止（stop）：立即清除 autoCompacting 并接受清理事件", () => {
    const persistence = memoryStore();
    const manager = createTaskManager({ persistence });
    const task = manager.create({ workspacePath: "C:/work/demo" });
    const live = createLiveTasks(manager);

    live.begin(task.id, "exec-stop");
    live.accept(task.id, "exec-stop", {
      type: "auto-compact-start",
      phase: "cross-turn",
    });
    expect(live.activity(task.id).autoCompacting).toBe(true);

    live.stop(task.id);
    expect(live.activity(task.id).autoCompacting).toBeUndefined();
    expect(live.activity(task.id).outcome).toBe("interrupted");

    const endEnv = live.accept(task.id, "exec-stop", {
      type: "auto-compact-end",
      phase: "cross-turn",
      outcome: "aborted",
    });
    expect(endEnv).not.toBeNull();
    expect(endEnv?.activity.autoCompacting).toBeUndefined();
  });
});
