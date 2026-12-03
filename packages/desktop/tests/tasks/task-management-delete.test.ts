import type { TaskManager } from "@codexlike/agent-core/node";
import { describe, expect, it } from "vitest";

import { createTaskManagement } from "../../src/tasks/task-management";

/**
 * 宿主管理规则的轻量单测：永久删除（ADR 0040）的活动保护与确认门槛。
 * 这里只关心「拒绝时是否真的没有动持久层」，不模拟 SQLite。
 */
function managerWith(options: {
  tasks: Array<{ id: string; status?: string; archivedAt?: string | null }>;
  pending?: string[];
  calls?: string[][];
}): TaskManager {
  const records = options.tasks.map((task) => ({
    id: task.id,
    status: task.status ?? "idle",
    archivedAt: task.archivedAt ?? null,
  }));
  return {
    list: () => records,
    get: () => ({
      pendingInteractions: (options.pending ?? []).map((requestId) => ({
        request: { id: requestId },
      })),
    }),
    removeTasks: (ids: readonly string[]) => {
      options.calls?.push([...ids]);
      return ids.filter((id) => records.some((row) => row.id === id));
    },
  } as unknown as TaskManager;
}

describe("永久删除的活动保护（ADR 0040）", () => {
  it("空闲任务删除成功并返回任务 id", () => {
    const calls: string[][] = [];
    const management = createTaskManagement(
      managerWith({ tasks: [{ id: "task-1" }], calls }),
      new Map()
    );
    expect(management.removeTask("task-1", true)).toBe("task-1");
    expect(calls).toEqual([["task-1"]]);
  });

  it("未确认时不检查也不写库，直接返回 null", () => {
    const calls: string[][] = [];
    const management = createTaskManagement(
      managerWith({
        tasks: [{ id: "task-1", status: "streaming" }],
        calls,
      }),
      new Map()
    );
    expect(management.removeTask("task-1", false)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("执行中的任务被拒绝，持久层不收到删除请求", () => {
    const calls: string[][] = [];
    const management = createTaskManagement(
      managerWith({
        tasks: [{ id: "task-1", status: "streaming" }],
        calls,
      }),
      new Map()
    );
    expect(() => management.removeTask("task-1", true)).toThrow(
      "任务正在执行或等待用户回应，请先停止再整理"
    );
    expect(calls).toEqual([]);
  });

  it("等待用户回应的任务被拒绝", () => {
    const calls: string[][] = [];
    const management = createTaskManagement(
      managerWith({
        tasks: [{ id: "task-1" }],
        pending: ["request-1"],
        calls,
      }),
      new Map()
    );
    expect(() => management.removeTask("task-1", true)).toThrow(
      "任务正在执行或等待用户回应，请先停止再整理"
    );
    expect(calls).toEqual([]);
  });

  it("有执行登记的任务被拒绝（宿主在途回合）", () => {
    const calls: string[][] = [];
    const management = createTaskManagement(
      managerWith({ tasks: [{ id: "task-1" }], calls }),
      new Map([["task-1", "execution-1"]])
    );
    expect(() => management.removeTask("task-1", true)).toThrow(
      "任务正在执行或等待用户回应，请先停止再整理"
    );
    expect(calls).toEqual([]);
  });

  it("目标循环进行中的任务被拒绝", () => {
    const calls: string[][] = [];
    const management = createTaskManagement(
      managerWith({ tasks: [{ id: "task-1" }], calls }),
      new Map(),
      { isGoalRunning: (taskId) => taskId === "task-1" }
    );
    expect(() => management.removeTask("task-1", true)).toThrow(
      "任务正在执行或等待用户回应，请先停止再整理"
    );
    expect(calls).toEqual([]);
  });

  it("已归档任务允许删除（归档不是保护条件）", () => {
    const calls: string[][] = [];
    const management = createTaskManagement(
      managerWith({
        tasks: [{ id: "task-1", archivedAt: "2026-01-01T00:00:00.000Z" }],
        calls,
      }),
      new Map()
    );
    expect(management.removeTask("task-1", true)).toBe("task-1");
    expect(calls).toEqual([["task-1"]]);
  });

  it("未知任务以中文异常抛回，不写库", () => {
    const calls: string[][] = [];
    const management = createTaskManagement(
      managerWith({ tasks: [], calls }),
      new Map()
    );
    expect(() => management.removeTask("task-missing", true)).toThrow(
      "任务不存在或已移除"
    );
    expect(calls).toEqual([]);
  });
});
