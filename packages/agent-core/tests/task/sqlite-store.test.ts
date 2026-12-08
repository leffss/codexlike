import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createSqliteTaskStore } from "../../src/task/persistence";
import { createTaskManager } from "../../src/task/manager";
import {
  captureToolResult,
  startToolResultCapture,
} from "../../src/tools/result-snapshot";
import type { GoalRecord, GoalVerificationRecord } from "../../src/goal/types";
import type {
  CompactCheckpointRecord,
  SubagentMessageRecord,
  SubagentRecord,
  SubagentToolCallRecord,
  TaskRecord,
  StoredMessage,
} from "../../src/task/types";

/** 最小合法任务记录（固定时间戳避免测试不稳定） */
function taskRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task-1",
    creationRequestId: null,
    title: "demo",
    workspacePath: "C:\\work\\demo",
    providerProfileId: null,
    model: null,
    status: "idle",
    workspaceMode: "local",
    projectId: null,
    workspaceOriginPath: null,
    approvalMode: "assist",
    autoApprove: false,
    mainInputTokens: 0,
    mainOutputTokens: 0,
    subagentInputTokens: 0,
    subagentOutputTokens: 0,
    archivedAt: null,
    pinned: false,
    lastUsedAt: overrides.createdAt ?? "2026-11-10T08:00:00.000Z",
    createdAt: "2026-11-10T08:00:00.000Z",
    updatedAt: "2026-11-10T08:00:00.000Z",
    ...overrides,
  };
}

/** 最小合法消息记录 */
function message(overrides: Partial<StoredMessage> = {}): StoredMessage {
  return {
    id: "message-1",
    taskId: "task-1",
    role: "user",
    content: "你好",
    createdAt: "2026-11-10T08:00:01.000Z",
    ...overrides,
  };
}

const tempDirs: string[] = [];

/** 每个用例独立的临时目录（文件库路径） */
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "codexlike-store-"));
  tempDirs.push(dir);
  return join(dir, "codexlike.db");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createSqliteTaskStore（SQLite 任务持久化）", () => {
  it("最终快照写入失败后 Compact 与重启不把待完成委派当报告", () => {
    const path = tempDbPath();
    let store = createSqliteTaskStore(path);
    store.insertTask(taskRecord());
    store.insertSubagent({
      id: "child",
      taskId: "task-1",
      task: "检查",
      status: "completed",
      queuedAt: "2026-01-01",
      startedAt: "2026-01-01",
      completedAt: "2026-01-02",
      toolCallId: "spawn-call",
    });
    const started = startToolResultCapture(store, {
      id: "spawn-call",
      taskId: "task-1",
      toolName: "spawn_subagent",
      arguments: '{"task":"检查"}',
      output: "",
      isError: false,
      createdAt: "2026-01-01",
    });
    const running = createTaskManager({ persistence: store });
    expect(
      running.toolResultDetails("task-1", "spawn-call", 0, "arguments").text
    ).toBe('{"task":"检查"}');
    expect(() => running.toolResultDetails("task-1", "spawn-call")).toThrow(
      /尚未完成/
    );
    const raw = new DatabaseSync(path);
    raw.exec(
      "CREATE TRIGGER fail_final_snapshot BEFORE UPDATE ON tool_result_snapshots BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END"
    );
    raw.close();
    const completed = captureToolResult(store, started, {
      output: "真实报告",
      isError: false,
    });
    expect(completed.snapshot).toBeUndefined();
    expect(completed.resultSaveStatus).toBe("failed");
    store.insertToolCall(completed);
    store.replaceHistory(
      "task-1",
      [],
      {
        id: "compact",
        taskId: "task-1",
        summary: "压缩",
        messagesCompacted: 1,
        createdAt: "2026-01-03",
      },
      "2026-01-03"
    );
    store.close();
    store = createSqliteTaskStore(path);
    const manager = createTaskManager({ persistence: store });
    const parent = manager.subagents("task-1")[0]?.parentResult;
    expect(parent?.output).toContain("详情保存失败");
    expect(parent?.resultSaveStatus).toBe("failed");
    expect(parent?.snapshot).toBeUndefined();
    expect(() => manager.toolResultDetails("task-1", "spawn-call")).toThrow(
      /未完成|不存在/
    );
    store.close();
  });
  it("旧快照的合法空输出仍可补读并在子代理恢复中保留", () => {
    const path = tempDbPath();
    const store = createSqliteTaskStore(path);
    store.insertTask(taskRecord());
    store.insertSubagent({
      id: "old-child",
      taskId: "task-1",
      task: "空报告",
      status: "completed",
      queuedAt: "2026-01-01",
      startedAt: "2026-01-01",
      completedAt: "2026-01-02",
      toolCallId: "old-call",
    });
    store.insertToolResultSnapshot({
      ref: "old-ref",
      taskId: "task-1",
      executorId: null,
      toolCallId: "old-call",
      toolName: "spawn_subagent",
      arguments: '{"task":"空报告"}',
      output: "",
      isError: false,
      outputBytes: 0,
      argumentBytes: 17,
      completeness: "complete",
      createdAt: "2026-01-01",
    });
    const manager = createTaskManager({ persistence: store });
    expect(manager.toolResultDetails("task-1", "old-call").text).toBe("");
    expect(manager.subagents("task-1")[0]?.parentResult).toMatchObject({
      output: "",
      isError: false,
    });
    store.close();
  });
  it("结果详情跨重启、归档和 Compact 保留，项目实际删除时清理", () => {
    const path = tempDbPath();
    let store = createSqliteTaskStore(path);
    store.insertProject({
      id: "p",
      name: "project",
      workspacePath: "/project",
      createdAt: "2026-01-01",
    });
    store.insertTask(taskRecord({ projectId: "p" }));
    const original = "原次输出🙂\n".repeat(8192);
    const captured = captureToolResult(
      store,
      {
        id: "host-call",
        taskId: "task-1",
        toolName: "run_terminal_command",
        arguments: '{"command":"run-once"}',
        output: "",
        isError: false,
        createdAt: "2026-01-01",
      },
      {
        output: "display",
        isError: false,
        captured: { output: original, completeness: "complete" },
      }
    );
    store.insertToolCall(captured);
    store.updateTask("task-1", { archivedAt: "2026-02-01" });
    store.replaceHistory(
      "task-1",
      [],
      {
        id: "compact",
        taskId: "task-1",
        summary: "压缩",
        messagesCompacted: 1,
        createdAt: "2026-03-01",
      },
      "2026-03-01"
    );
    expect(store.listToolCalls("task-1")).toEqual([]);
    store.close();
    store = createSqliteTaskStore(path);
    const manager = createTaskManager({ persistence: store });
    let offset: number | null = 0;
    let restored = "";
    while (offset !== null) {
      const page = manager.toolResultDetails("task-1", "host-call", offset);
      restored += page.text;
      offset = page.nextOffset;
    }
    expect(restored).toBe(original);
    expect(
      manager.toolResultDetails("task-1", "host-call", 0, "arguments").text
    ).toBe('{"command":"run-once"}');
    expect(() => manager.toolResultDetails("other", "host-call")).toThrow(
      /不存在|无权/
    );
    expect(() =>
      manager.toolResultDetails("task-1", "host-call", 999999)
    ).toThrow(/越界/);
    manager.removeProject("p");
    expect(() => manager.toolResultDetails("task-1", "host-call")).toThrow(
      /不存在|无权/
    );
    expect(
      store.toolResultSnapshot("task-1", captured.snapshot!.ref)
    ).toBeNull();
    store.insertTask(taskRecord({ id: "unstarted" }));
    const pending = captureToolResult(
      store,
      {
        ...captured,
        id: "unstarted-call",
        taskId: "unstarted",
        snapshot: undefined,
      },
      {
        output: "",
        isError: false,
        captured: { output: "", completeness: "complete" },
      }
    );
    store.removeUnstartedTask("unstarted");
    expect(
      store.toolResultSnapshot("unstarted", pending.snapshot!.ref)
    ).toBeNull();
    store.close();
  });
  it("项目置顶跨重启保存且不改变创建顺序，旧项目幂等补列默认关闭", () => {
    const path = tempDbPath();
    const raw = new DatabaseSync(path);
    raw.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace_path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      INSERT INTO projects VALUES ('old', '旧项目', '/old', '2026-01-01');`);
    raw.close();
    const store = createSqliteTaskStore(path);
    expect(store.listProjects()[0]?.pinned).toBe(false);
    store.insertProject({
      id: "new",
      name: "新项目",
      workspacePath: "/new",
      createdAt: "2026-01-02",
    });
    store.setProjectPinned("new", true);
    expect(store.listProjects().map((p) => p.id)).toEqual(["old", "new"]);
    store.close();
    const reopened = createSqliteTaskStore(path);
    expect(reopened.listProjects().map((p) => p.pinned)).toEqual([false, true]);
    reopened.setProjectPinned("new", false);
    expect(reopened.listProjects()[1]?.pinned).toBe(false);
    reopened.close();
  });
  it("自动批准默认关闭、独立于遗留命令授权，更新后跨重启保留", () => {
    const path = tempDbPath();
    const first = createSqliteTaskStore(path);
    first.insertTask(taskRecord());
    first.insertApproval("task-1", "git");
    expect(first.listTasks()[0]?.autoApprove).toBe(false);
    first.updateTask("task-1", { autoApprove: true });
    first.close();
    const reopened = createSqliteTaskStore(path);
    expect(reopened.listTasks()[0]?.autoApprove).toBe(true);
    reopened.insertTask(taskRecord({ id: "new" }));
    expect(reopened.listTasks().find((s) => s.id === "new")?.autoApprove).toBe(
      false
    );
    reopened.close();
  });
  it("任务用量四列默认 0，addTaskUsage 累加且主/子代理分列，跨重启保留（ADR 0029）", () => {
    const path = tempDbPath();
    // 旧库：tasks 表没有用量列，打开即迁移补列（默认 0）
    const raw = new DatabaseSync(path);
    raw.exec(
      `CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL, provider_profile_id TEXT, model TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`
    );
    raw.close();
    const store = createSqliteTaskStore(path);
    store.insertTask(taskRecord());
    const initial = store.listTasks()[0];
    expect(initial?.mainInputTokens).toBe(0);
    expect(initial?.mainOutputTokens).toBe(0);
    expect(initial?.subagentInputTokens).toBe(0);
    expect(initial?.subagentOutputTokens).toBe(0);
    store.addTaskUsage("task-1", {
      mainInputTokens: 120,
      mainOutputTokens: 30,
    });
    store.addTaskUsage("task-1", {
      mainInputTokens: 80,
      subagentInputTokens: 500,
      subagentOutputTokens: 90,
    });
    const accumulated = store.listTasks()[0];
    expect(accumulated?.mainInputTokens).toBe(200);
    expect(accumulated?.mainOutputTokens).toBe(30);
    expect(accumulated?.subagentInputTokens).toBe(500);
    expect(accumulated?.subagentOutputTokens).toBe(90);
    // updateTask 全行重写不碰用量列（只增不减）
    store.updateTask("task-1", { title: "改名" });
    expect(store.listTasks()[0]?.mainInputTokens).toBe(200);
    store.close();
    const reopened = createSqliteTaskStore(path);
    expect(reopened.listTasks()[0]?.mainInputTokens).toBe(200);
    expect(reopened.listTasks()[0]?.subagentOutputTokens).toBe(90);
    reopened.close();
  });
  it("插入的任务与消息可原样读回（内存库）", () => {
    const store = createSqliteTaskStore(":memory:");

    store.insertTask(taskRecord());
    store.insertMessage(message());
    store.insertMessage(
      message({
        id: "message-2",
        role: "assistant",
        content: "你好，有什么可以帮你？",
        createdAt: "2026-11-10T08:00:02.000Z",
      })
    );

    expect(store.listTasks()).toEqual([taskRecord()]);
    expect(store.listMessages("task-1")).toEqual([
      message(),
      message({
        id: "message-2",
        role: "assistant",
        content: "你好，有什么可以帮你？",
        createdAt: "2026-11-10T08:00:02.000Z",
      }),
    ]);
  });

  it("任务记录的 (providerProfileId, model) 二元组跨重启存取一致（票 02）", () => {
    const path = tempDbPath();
    const first = createSqliteTaskStore(path);
    first.insertTask(
      taskRecord({
        providerProfileId: "profile-1",
        model: "glm-4.6",
      })
    );
    first.updateTask("task-1", {
      providerProfileId: "profile-1",
      model: "glm-4.6",
    });
    first.close();

    const reopened = createSqliteTaskStore(path);
    const stored = reopened.listTasks().find((s) => s.id === "task-1");
    expect(stored?.providerProfileId).toBe("profile-1");
    expect(stored?.model).toBe("glm-4.6");
    reopened.close();
  });

  it("同一路径重开 store（等价应用重启）数据完整恢复", () => {
    const dbPath = tempDbPath();

    const first = createSqliteTaskStore(dbPath);
    first.insertTask(taskRecord({ id: "task-a", title: "项目A" }));
    first.insertTask(
      taskRecord({
        id: "task-b",
        title: "项目B",
        createdAt: "2026-11-10T09:00:00.000Z",
        updatedAt: "2026-11-10T09:00:00.000Z",
      })
    );
    first.insertMessage(message({ taskId: "task-b" }));
    first.close();

    const reopened = createSqliteTaskStore(dbPath);
    // 最近使用倒序：task-b（09:00）比 task-a（08:00）新
    const ids = reopened.listTasks().map((s) => s.id);
    expect(ids).toEqual(["task-b", "task-a"]);
    expect(reopened.listMessages("task-b")).toHaveLength(1);
    reopened.close();
  });

  it("后台记录更新不改变最近使用排序", () => {
    const store = createSqliteTaskStore(":memory:");
    store.insertTask(
      taskRecord({ id: "old", updatedAt: "2026-11-10T08:00:00.000Z" })
    );
    store.insertTask(
      taskRecord({
        id: "new",
        createdAt: "2026-11-10T09:00:00.000Z",
        updatedAt: "2026-11-10T09:00:00.000Z",
      })
    );

    store.updateTask("old", {
      status: "streaming",
      updatedAt: "2026-11-10T10:00:00.000Z",
    });

    expect(store.listTasks().map((s) => s.id)).toEqual(["new", "old"]);
    expect(store.listTasks()[1]?.status).toBe("streaming");
  });

  it("未写入过的任务消息查询返回空数组", () => {
    const store = createSqliteTaskStore(":memory:");
    expect(store.listMessages("nope")).toEqual([]);
  });

  it("审批模式随任务落库：insert 读回一致，updateTask 补丁生效", () => {
    const store = createSqliteTaskStore(":memory:");
    store.insertTask(taskRecord({ approvalMode: "ask" }));
    expect(store.listTasks()[0]?.approvalMode).toBe("ask");

    store.updateTask("task-1", {
      approvalMode: "full-access",
      updatedAt: "2026-11-10T08:30:00.000Z",
    });
    expect(store.listTasks()[0]?.approvalMode).toBe("full-access");
  });

  it("旧三档值读侧迁移（ADR 0004，不回写）：readonly→ask、suggest→assist、full→full-access；非法值回退 assist", () => {
    const dbPath = tempDbPath();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        provider_profile_id TEXT,
        model TEXT,
        status TEXT NOT NULL,
        approval_mode TEXT NOT NULL,
        workspace_mode TEXT NOT NULL DEFAULT 'local',
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO tasks VALUES ('legacy-ro', '旧只读', 'C:\\work\\old', NULL, NULL, 'idle', 'readonly', 'local', NULL, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
      INSERT INTO tasks VALUES ('legacy-sg', '旧协作', 'C:\\work\\old', NULL, NULL, 'idle', 'suggest', 'local', NULL, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
      INSERT INTO tasks VALUES ('legacy-fl', '旧自主', 'C:\\work\\old', NULL, NULL, 'idle', 'full', 'local', NULL, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
      INSERT INTO tasks VALUES ('legacy-bad', '损坏值', 'C:\\work\\old', NULL, NULL, 'idle', 'yolo', 'local', NULL, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    `);
    raw.close();

    const store = createSqliteTaskStore(dbPath);
    const byId = new Map(store.listTasks().map((r) => [r.id, r.approvalMode]));
    expect(byId.get("legacy-ro")).toBe("ask");
    expect(byId.get("legacy-sg")).toBe("assist");
    expect(byId.get("legacy-fl")).toBe("full-access");
    expect(byId.get("legacy-bad")).toBe("assist");
    // 不回写：库里仍是旧值（幂等迁移，无数据改写风险）
    const rawAgain = new DatabaseSync(dbPath);
    const values = rawAgain
      .prepare("SELECT approval_mode FROM tasks WHERE id = 'legacy-ro'")
      .all() as { approval_mode: string }[];
    expect(values[0]?.approval_mode).toBe("readonly");
    rawAgain.close();
    store.close();
  });

  it("运行模式（local/worktree）随任务落库：insert 读回一致，updateTask 补丁生效", () => {
    const store = createSqliteTaskStore(":memory:");
    store.insertTask(taskRecord({ workspaceMode: "worktree" }));
    expect(store.listTasks()[0]?.workspaceMode).toBe("worktree");

    store.updateTask("task-1", {
      workspaceMode: "local",
      updatedAt: "2026-11-10T08:40:00.000Z",
    });
    expect(store.listTasks()[0]?.workspaceMode).toBe("local");
  });

  it("worktree 任务的原始仓库路径（workspaceOriginPath）随任务落库读回；local 任务为 null（ADR 0005）", () => {
    const store = createSqliteTaskStore(":memory:");
    store.insertTask(
      taskRecord({
        id: "task-wt",
        workspaceMode: "worktree",
        workspacePath: "C:\\home\\.codexlike\\worktrees\\task-wt",
        workspaceOriginPath: "C:\\work\\demo",
        updatedAt: "2026-11-10T08:30:00.000Z",
      })
    );
    store.insertTask(taskRecord());

    const byId = new Map(
      store.listTasks().map((r) => [r.id, r.workspaceOriginPath])
    );
    expect(byId.get("task-wt")).toBe("C:\\work\\demo");
    expect(byId.get("task-1")).toBeNull();
    store.close();
  });

  it("旧库迁移（ADR 0005）：无 workspace_origin_path 列的存量库打开后补列，旧行读回 null 且新写入正常", () => {
    const dbPath = tempDbPath();
    // ADR 0005 之前的生产库形状（有 workspace_mode、无 workspace_origin_path）
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        provider_profile_id TEXT,
        model TEXT,
        status TEXT NOT NULL,
        approval_mode TEXT NOT NULL,
        workspace_mode TEXT NOT NULL DEFAULT 'local',
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO tasks VALUES ('legacy-wt', '旧worktree任务', 'C:\\home\\.codexlike\\worktrees\\legacy-wt', NULL, NULL, 'idle', 'assist', 'worktree', NULL, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    `);
    raw.close();

    const store = createSqliteTaskStore(dbPath);
    store.insertTask(
      taskRecord({
        id: "task-wt",
        workspaceMode: "worktree",
        workspacePath: "C:\\home\\.codexlike\\worktrees\\task-wt",
        workspaceOriginPath: "C:\\work\\demo",
      })
    );

    const byId = new Map(
      store.listTasks().map((r) => [r.id, r.workspaceOriginPath])
    );
    expect(byId.get("legacy-wt")).toBeNull();
    expect(byId.get("task-wt")).toBe("C:\\work\\demo");
    store.close();
  });

  it("旧库迁移：无 workspace_mode 列的旧任务恢复为 local（本目录直跑）", () => {
    const dbPath = tempDbPath();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        provider_profile_id TEXT,
        model TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO tasks VALUES ('legacy-wt', '旧任务', 'C:\\work\\old', NULL, NULL, 'idle', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    `);
    raw.close();

    const store = createSqliteTaskStore(dbPath);
    expect(store.listTasks()[0]?.workspaceMode).toBe("local");
    store.close();
  });

  it("「总是允许」记忆入库：幂等（同词不重复）、按任务隔离、重开库完整恢复", () => {
    const dbPath = tempDbPath();
    const first = createSqliteTaskStore(dbPath);
    first.insertTask(taskRecord({ id: "task-a" }));
    first.insertTask(
      taskRecord({
        id: "task-b",
        createdAt: "2026-11-10T09:00:00.000Z",
        updatedAt: "2026-11-10T09:00:00.000Z",
      })
    );

    first.insertApproval("task-a", "git");
    first.insertApproval("task-a", "git"); // 幂等：同词重复写入不重复
    first.insertApproval("task-a", "pnpm");
    first.insertApproval("task-b", "npm");

    expect(first.listApprovals("task-a")).toEqual(["git", "pnpm"]);
    expect(first.listApprovals("task-b")).toEqual(["npm"]);
    expect(first.listApprovals("nope")).toEqual([]);
    first.close();

    // 等价应用重启：记忆完整恢复（审批恢复后仍生效的数据来源）
    const reopened = createSqliteTaskStore(dbPath);
    expect(reopened.listApprovals("task-a")).toEqual(["git", "pnpm"]);
    reopened.close();
  });

  it("旧库迁移：工单 03 时代 schema（无 approval_mode / approvals 表）打开后自动补齐", () => {
    const dbPath = tempDbPath();
    // 手工建 03 时代的旧 schema 并写入一行旧任务
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        provider_profile_id TEXT,
        model TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO tasks VALUES ('legacy-1', '旧任务', 'C:\\work\\old', NULL, NULL, 'idle', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    `);
    raw.close();

    // 打开旧库：迁移幂等补列（approval_mode 默认 assist）+ approvals 表可用
    const store = createSqliteTaskStore(dbPath);
    const record = store.listTasks()[0]!;
    expect(record.id).toBe("legacy-1");
    expect(record.approvalMode).toBe("assist");
    store.insertApproval("legacy-1", "git");
    expect(store.listApprovals("legacy-1")).toEqual(["git"]);
    store.updateTask("legacy-1", {
      approvalMode: "full-access",
      updatedAt: "2026-11-02T00:00:00.000Z",
    });
    expect(store.listTasks()[0]?.approvalMode).toBe("full-access");
    store.close();
  });

  it("消息的 @引用 与中断标记原样往返（快照恢复的数据来源）", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertMessage(
      message({
        mentions: [{ path: "material.txt", content: "被引用的文件内容" }],
      })
    );
    store.insertMessage(
      message({
        id: "message-2",
        role: "assistant",
        content: "部分回复",
        aborted: true,
        createdAt: "2026-11-10T08:00:02.000Z",
      })
    );
    store.close();

    const reopened = createSqliteTaskStore(dbPath);
    const restored = reopened.listMessages("task-1");
    expect(restored[0]?.mentions).toEqual([
      { path: "material.txt", content: "被引用的文件内容" },
    ]);
    expect(restored[0]?.aborted).toBeUndefined();
    expect(restored[1]?.aborted).toBe(true);
    expect(restored[1]?.mentions).toBeUndefined();
    reopened.close();
  });

  it("reasoning 随消息与工具调用记录落库：重开库完整恢复（票 02 思考回看的数据来源）", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertMessage(
      message({
        id: "assistant-1",
        role: "assistant",
        content: "正文回答",
        reasoning: "先想想再回答",
        createdAt: "2026-11-10T08:00:02.000Z",
      })
    );
    store.insertMessage(
      message({
        id: "assistant-2",
        role: "assistant",
        content: "无思考的回答",
        createdAt: "2026-11-10T08:00:03.000Z",
      })
    );
    store.insertToolCall({
      id: "delegate-1",
      taskId: "task-1",
      toolName: "spawn_subagent",
      arguments: '{"task":"调研"}',
      output: "子代理报告",
      isError: false,
      reasoning: "子代理思考全文",
      createdAt: "2026-11-10T08:00:04.000Z",
    });
    store.insertToolCall({
      id: "call-1",
      taskId: "task-1",
      toolName: "read_file",
      arguments: '{"path":"a.txt"}',
      output: "内容",
      isError: false,
      createdAt: "2026-11-10T08:00:05.000Z",
    });
    store.close();

    const reopened = createSqliteTaskStore(dbPath);
    const messages = reopened.listMessages("task-1");
    expect(messages[0]?.reasoning).toBe("先想想再回答");
    expect(messages[0]?.content).toBe("正文回答");
    // 无思考的消息：reasoning 保持 undefined（旧数据等价，不产生空字符串）
    expect(messages[1]?.reasoning).toBeUndefined();
    const calls = reopened.listToolCalls("task-1");
    expect(calls[0]?.reasoning).toBe("子代理思考全文");
    expect(calls[0]?.output).toBe("子代理报告");
    expect(calls[1]?.reasoning).toBeUndefined();
    reopened.close();
  });

  it("旧库迁移（票 02）：messages/tool_calls 无 reasoning 列的存量库打开后补列，旧行读回无思考且新写入正常", async () => {
    const dbPath = tempDbPath();
    // 票 02 之前的生产库形状：messages / tool_calls 均无 reasoning 列
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
      provider_profile_id TEXT, model TEXT, status TEXT NOT NULL, approval_mode TEXT NOT NULL DEFAULT 'assist',
      workspace_mode TEXT NOT NULL DEFAULT 'local', archived_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    raw.exec(`CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      mentions TEXT,
      aborted INTEGER
    )`);
    raw.exec(`CREATE TABLE tool_calls (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL,
      arguments TEXT NOT NULL,
      output TEXT NOT NULL,
      is_error INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )`);
    raw.exec(`INSERT INTO tasks (id, title, workspace_path, status, created_at, updated_at)
      VALUES ('task-1', 'demo', 'C:\\work\\demo', 'idle', '2026-11-10T08:00:00.000Z', '2026-11-10T08:00:00.000Z')`);
    raw.exec(`INSERT INTO messages (id, task_id, role, content, created_at)
      VALUES ('legacy-a', 'task-1', 'assistant', '旧回答', '2026-11-10T08:00:01.000Z')`);
    raw.exec(`INSERT INTO tool_calls (id, task_id, tool_name, arguments, output, is_error, created_at)
      VALUES ('legacy-d', 'task-1', 'spawn_subagent', '{"task":"旧任务"}', '旧报告', 0, '2026-11-10T08:00:02.000Z')`);
    raw.close();

    const migrated = createSqliteTaskStore(dbPath);
    // 旧行读回：reasoning 自然缺失（undefined），不报错、不产生空思考
    expect(migrated.listMessages("task-1")[0]?.reasoning).toBeUndefined();
    expect(migrated.listToolCalls("task-1")[0]?.reasoning).toBeUndefined();
    // 迁移后可按新 schema 写入思考
    migrated.insertMessage(
      message({
        id: "new-a",
        role: "assistant",
        content: "新回答",
        reasoning: "新思考",
        createdAt: "2026-11-10T08:00:03.000Z",
      })
    );
    expect(migrated.listMessages("task-1")[1]?.reasoning).toBe("新思考");
    migrated.close();
  });

  it("工具轮次 id 随工具调用记录落库：重开库往返保留，缺省记录读回缺失（ADR 0041 票 01）", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertToolCall({
      id: "round-call-1",
      taskId: "task-1",
      toolName: "read_file",
      arguments: '{"path":"a.txt"}',
      output: "内容",
      isError: false,
      toolRoundId: "round-1",
      createdAt: "2026-11-10T08:00:04.000Z",
    });
    store.insertToolCall({
      id: "round-call-2",
      taskId: "task-1",
      toolName: "read_file",
      arguments: '{"path":"b.txt"}',
      output: "内容",
      isError: false,
      createdAt: "2026-11-10T08:00:05.000Z",
    });
    // 同库读回
    expect(store.listToolCalls("task-1")[0]?.toolRoundId).toBe("round-1");
    store.close();

    const reopened = createSqliteTaskStore(dbPath);
    const calls = reopened.listToolCalls("task-1");
    expect(calls[0]?.toolRoundId).toBe("round-1");
    // 无轮次 id 的记录（旧数据等价）读回缺失，不产生空串
    expect(calls[1]?.toolRoundId).toBeUndefined();
    reopened.close();
  });

  it("旧库迁移（票 01）：tool_calls 无 tool_round_id 列的存量库打开后补列，旧行读回空值且新写入正常", async () => {
    const dbPath = tempDbPath();
    // 票 01 之前的生产库形状：tool_calls 无 tool_round_id 列
    const raw = new DatabaseSync(dbPath);
    raw.exec(`CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
      provider_profile_id TEXT, model TEXT, status TEXT NOT NULL, approval_mode TEXT NOT NULL DEFAULT 'assist',
      workspace_mode TEXT NOT NULL DEFAULT 'local', archived_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    raw.exec(`CREATE TABLE tool_calls (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL,
      arguments TEXT NOT NULL,
      output TEXT NOT NULL,
      is_error INTEGER NOT NULL,
      reasoning TEXT,
      created_at TEXT NOT NULL
    )`);
    raw.exec(`INSERT INTO tasks (id, title, workspace_path, status, created_at, updated_at)
      VALUES ('task-1', 'demo', 'C:\\work\\demo', 'idle', '2026-11-10T08:00:00.000Z', '2026-11-10T08:00:00.000Z')`);
    raw.exec(`INSERT INTO tool_calls (id, task_id, tool_name, arguments, output, is_error, created_at)
      VALUES ('legacy-call', 'task-1', 'read_file', '{"path":"old.txt"}', '旧内容', 0, '2026-11-10T08:00:02.000Z')`);
    raw.close();

    const migrated = createSqliteTaskStore(dbPath);
    // 旧行读回：toolRoundId 自然缺失（undefined），不推断、不回填、不报错
    expect(migrated.listToolCalls("task-1")[0]?.toolRoundId).toBeUndefined();
    // 迁移后可按新 schema 写入轮次 id 并读回
    migrated.insertToolCall({
      id: "new-call",
      taskId: "task-1",
      toolName: "read_file",
      arguments: '{"path":"new.txt"}',
      output: "新内容",
      isError: false,
      toolRoundId: "round-new",
      createdAt: "2026-11-10T08:00:03.000Z",
    });
    expect(migrated.listToolCalls("task-1")[1]?.toolRoundId).toBe("round-new");
    migrated.close();
  });

  it("工单 03 时代的旧库（messages 无 mentions/aborted 列）打开时幂等迁移，旧数据可读", async () => {
    const dbPath = tempDbPath();
    // 手工建工单 03 时代的旧 schema（messages 无 mentions / aborted 列，07 踩坑样例）
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
      provider_profile_id TEXT, model TEXT, status TEXT NOT NULL, archived_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    db.exec(`CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`);
    db.prepare(
      "INSERT INTO tasks (id, title, workspace_path, provider_profile_id, model, status, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      "task-1",
      "demo",
      "C:\\work\\demo",
      null,
      null,
      "idle",
      null,
      "2026-11-10T08:00:00.000Z",
      "2026-11-10T08:00:00.000Z"
    );
    db.prepare(
      "INSERT INTO messages (id, task_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("legacy-1", "task-1", "user", "旧消息", "2026-11-10T08:00:01.000Z");
    db.close();

    const migrated = createSqliteTaskStore(dbPath);
    const messages = migrated.listMessages("task-1");
    expect(messages).toEqual([
      {
        id: "legacy-1",
        taskId: "task-1",
        role: "user",
        content: "旧消息",
        createdAt: "2026-11-10T08:00:01.000Z",
      },
    ]);
    // 迁移后可继续按新 schema 写入
    migrated.insertMessage(
      message({ id: "new-1", createdAt: "2026-11-10T08:00:02.000Z" })
    );
    expect(migrated.listMessages("task-1")).toHaveLength(2);
    migrated.close();
  });
});

describe("TaskPersistence compact 落库（工单 08）", () => {
  it("replaceHistory 单事务替换消息历史并追加 compact 记录；重开库完整恢复", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertMessage(message({ id: "m1", content: "旧问题1" }));
    store.insertMessage(
      message({
        id: "m2",
        role: "assistant",
        content: "旧回复1",
        createdAt: "2026-11-10T08:00:02.000Z",
      })
    );
    store.insertMessage(
      message({
        id: "m3",
        content: "旧问题2",
        createdAt: "2026-11-10T08:00:03.000Z",
      })
    );

    store.replaceHistory(
      "task-1",
      [
        message({
          id: "summary-1",
          role: "compact-summary",
          content: "摘要",
          createdAt: "2026-11-10T09:00:00.000Z",
        }),
        message({
          id: "kept-1",
          content: "旧问题2",
          createdAt: "2026-11-10T09:00:01.000Z",
        }),
      ],
      {
        id: "compact-1",
        taskId: "task-1",
        summary: "摘要",
        messagesCompacted: 2,
        createdAt: "2026-11-10T09:00:02.000Z",
      }
    );
    store.close();

    const reopened = createSqliteTaskStore(dbPath);
    expect(reopened.listMessages("task-1").map((m) => [m.id, m.role])).toEqual([
      ["summary-1", "compact-summary"],
      ["kept-1", "user"],
    ]);
    expect(reopened.listCompacts("task-1")).toEqual([
      {
        id: "compact-1",
        taskId: "task-1",
        summary: "摘要",
        messagesCompacted: 2,
        createdAt: "2026-11-10T09:00:02.000Z",
      },
    ]);
    reopened.close();
  });

  it("listCompacts 按时间正序（多次压缩累积，末条为当前生效摘要）", () => {
    const store = createSqliteTaskStore(":memory:");
    store.insertTask(taskRecord());
    const compact = (id: string, at: string) =>
      store.replaceHistory(
        "task-1",
        [
          message({
            id: `s-${id}`,
            role: "compact-summary",
            content: `摘要${id}`,
            createdAt: at,
          }),
        ],
        {
          id,
          taskId: "task-1",
          summary: `摘要${id}`,
          messagesCompacted: 2,
          createdAt: at,
        }
      );
    compact("c-2", "2026-11-10T09:00:00.000Z");
    compact("c-1", "2026-11-10T08:00:00.000Z");

    expect(store.listCompacts("task-1").map((c) => c.id)).toEqual([
      "c-1",
      "c-2",
    ]);
    expect(store.listCompacts("nope")).toEqual([]);
    store.close();
  });

  it("工单 02/07 时代的旧库（无 compact_records 表）打开时自动建表，旧数据不受影响", () => {
    const dbPath = tempDbPath();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
        provider_profile_id TEXT, model TEXT, status TEXT NOT NULL, archived_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
      );
      INSERT INTO tasks VALUES ('task-1', 'demo', 'C:\\work', NULL, NULL, 'idle', NULL, '2026-11-10T08:00:00.000Z', '2026-11-10T08:00:00.000Z');
      INSERT INTO messages VALUES ('m1', 'task-1', 'user', '旧消息', '2026-11-10T08:00:01.000Z');
    `);
    db.close();

    const store = createSqliteTaskStore(dbPath);
    expect(store.listMessages("task-1")).toHaveLength(1);
    expect(store.listCompacts("task-1")).toEqual([]);
    store.close();
  });

  it("数据库父目录不存在时自动创建（打包后首次启动，~/.codexlike 尚未建立的场景）", () => {
    const dir = mkdtempSync(join(tmpdir(), "codexlike-mkdir-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "nested", "deeper", "codexlike.db");

    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertMessage(message());
    store.close();

    // 重开验证：目录由 store 自建，库文件落在嵌套路径且可读回
    const reopened = createSqliteTaskStore(dbPath);
    expect(reopened.listMessages("task-1")).toHaveLength(1);
    reopened.close();
  });
});

describe("TaskPersistence 子代理骨架表（ADR 0021，票 01）", () => {
  /** 最小合法子代理骨架行（queued 即写的入队瞬间形状） */
  function subagentRow(
    overrides: Partial<SubagentRecord> = {}
  ): SubagentRecord {
    return {
      id: "sub-1",
      taskId: "task-1",
      task: "调研本仓库的测试框架并总结",
      status: "queued",
      queuedAt: "2026-11-10T08:00:01.000Z",
      startedAt: null,
      completedAt: null,
      ...overrides,
    };
  }

  it("骨架行插入读回往返：insertSubagent 原样读回，updateSubagent 状态补丁生效（内存库）", () => {
    const store = createSqliteTaskStore(":memory:");
    store.insertTask(taskRecord());
    store.insertSubagent(subagentRow());
    expect(store.listSubagents("task-1")).toEqual([subagentRow()]);
    expect(store.listSubagents("nope")).toEqual([]);

    // 状态机推进（编排器写点）：queued → running → 终态，只更新给定字段
    store.updateSubagent("sub-1", {
      status: "running",
      startedAt: "2026-11-10T08:00:02.000Z",
    });
    store.updateSubagent("sub-1", {
      status: "completed",
      completedAt: "2026-11-10T08:00:03.000Z",
    });
    expect(store.listSubagents("task-1")).toEqual([
      subagentRow({
        status: "completed",
        startedAt: "2026-11-10T08:00:02.000Z",
        completedAt: "2026-11-10T08:00:03.000Z",
      }),
    ]);
    // 目标不存在时静默忽略（与 updateTask 同语义）
    store.updateSubagent("missing", { status: "running" });
    expect(store.listSubagents("task-1")).toHaveLength(1);
    store.close();
  });

  it("骨架行按任务列出、排队时间正序；文件库关-重开完整恢复（等价应用重启）", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertSubagent(
      subagentRow({ id: "sub-2", queuedAt: "2026-11-10T08:00:02.000Z" })
    );
    store.insertSubagent(
      subagentRow({
        id: "sub-1",
        queuedAt: "2026-11-10T08:00:01.000Z",
        status: "running",
        startedAt: "2026-11-10T08:00:03.000Z",
      })
    );
    store.close();

    const reopened = createSqliteTaskStore(dbPath);
    expect(reopened.listSubagents("task-1").map((row) => row.id)).toEqual([
      "sub-1",
      "sub-2",
    ]);
    expect(reopened.listSubagents("task-1")[0]).toEqual(
      subagentRow({
        id: "sub-1",
        queuedAt: "2026-11-10T08:00:01.000Z",
        status: "running",
        startedAt: "2026-11-10T08:00:03.000Z",
      })
    );
    reopened.close();
  });

  it("旧库（无子代理三表）打开时幂等补建，旧行可读且新写入正常", () => {
    const dbPath = tempDbPath();
    // 票 01 之前的生产库形状：无 subagents / subagent_messages / subagent_tool_calls
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
        provider_profile_id TEXT, model TEXT, status TEXT NOT NULL, archived_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
      );
      INSERT INTO tasks VALUES ('legacy-1', '旧任务', 'C:\\work\\old', NULL, NULL, 'idle', NULL, '2026-11-10T08:00:00.000Z', '2026-11-10T08:00:00.000Z');
      INSERT INTO messages VALUES ('m1', 'legacy-1', 'user', '旧消息', '2026-11-10T08:00:01.000Z');
    `);
    raw.close();

    const store = createSqliteTaskStore(dbPath);
    // 旧行可读：旧任务与旧消息不受补建影响
    expect(store.listMessages("legacy-1").map((m) => m.content)).toEqual([
      "旧消息",
    ]);
    expect(store.listSubagents("legacy-1")).toEqual([]);
    // 补建后可按新 schema 写入骨架行
    store.insertSubagent(
      subagentRow({
        id: "new-sub",
        taskId: "legacy-1",
        status: "interrupted",
        completedAt: "2026-11-10T09:00:00.000Z",
      })
    );
    expect(store.listSubagents("legacy-1")[0]?.status).toBe("interrupted");
    store.close();

    // 三张子代理表都已补建（另两张票 01 只建表不写入，验证表存在即可）
    const verify = new DatabaseSync(dbPath);
    const tables = verify
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    const names = new Set(tables.map((row) => row.name));
    expect(names.has("subagents")).toBe(true);
    expect(names.has("subagent_messages")).toBe(true);
    expect(names.has("subagent_tool_calls")).toBe(true);
    verify.close();
  });

  it("removeProject 清理任务数据时子代理三表行同步清理，无孤儿行", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertProject({
      id: "proj-1",
      name: "项目",
      workspacePath: "C:\\work\\proj",
      createdAt: "2026-11-10T08:00:00.000Z",
    });
    store.insertTask(
      taskRecord({
        id: "task-proj",
        projectId: "proj-1",
        workspacePath: "C:\\work\\proj",
      })
    );
    store.insertTask(
      taskRecord({ id: "task-free", workspacePath: "C:\\work\\free" })
    );
    store.insertSubagent(subagentRow({ id: "sub-proj", taskId: "task-proj" }));
    store.insertSubagent(subagentRow({ id: "sub-free", taskId: "task-free" }));
    // 另两张表票 01 尚无写入方，用原生 SQL 模拟票 02 落下的过程行
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      INSERT INTO subagent_messages (id, task_id, subagent_id, content, reasoning, created_at)
        VALUES ('sm-1', 'task-proj', 'sub-proj', '正文', '思考', '2026-11-10T08:00:02.000Z');
      INSERT INTO subagent_tool_calls (id, task_id, subagent_id, tool_name, arguments, output, is_error, created_at)
        VALUES ('st-1', 'task-proj', 'sub-proj', 'read_file', '{}', '内容', 0, '2026-11-10T08:00:03.000Z');
    `);
    raw.close();

    store.removeProject("proj-1");
    expect(store.listSubagents("task-proj")).toEqual([]);
    // 独立任务的骨架行不受影响
    expect(store.listSubagents("task-free").map((row) => row.id)).toEqual([
      "sub-free",
    ]);
    const verify = new DatabaseSync(dbPath);
    const orphans = verify
      .prepare(
        "SELECT (SELECT COUNT(*) FROM subagent_messages WHERE task_id = 'task-proj') AS messages, (SELECT COUNT(*) FROM subagent_tool_calls WHERE task_id = 'task-proj') AS tool_calls"
      )
      .all() as { messages: number; tool_calls: number }[];
    expect(orphans[0]).toEqual({ messages: 0, tool_calls: 0 });
    verify.close();
    store.close();
  });
});

describe("TaskPersistence 子代理过程表（ADR 0021，票 02）", () => {
  /** 最小合法逐轮消息行（轮终态写入的形状：正文 + 思考 + 双归属） */
  function subagentMessageRow(
    overrides: Partial<SubagentMessageRecord> = {}
  ): SubagentMessageRecord {
    return {
      id: "sm-1",
      taskId: "task-1",
      subagentId: "sub-1",
      content: "第一轮正文",
      reasoning: "第一轮思考",
      createdAt: "2026-11-10T08:00:02.000Z",
      ...overrides,
    };
  }

  /** 最小合法工具调用行（工具完成即写的形状：截断口径同主代理 tool_calls） */
  function subagentToolCallRow(
    overrides: Partial<SubagentToolCallRecord> = {}
  ): SubagentToolCallRecord {
    return {
      id: "st-1",
      taskId: "task-1",
      subagentId: "sub-1",
      toolName: "read_file",
      arguments: '{"path":"a.txt"}',
      output: "文件内容",
      isError: false,
      createdAt: "2026-11-10T08:00:03.000Z",
      ...overrides,
    };
  }

  it("逐轮消息与逐条工具调用插入读回往返：reasoning 缺失归一，未知任务空数组", () => {
    const store = createSqliteTaskStore(":memory:");
    store.insertTask(taskRecord());
    store.insertSubagentMessage(subagentMessageRow());
    store.insertSubagentMessage(
      subagentMessageRow({
        id: "sm-2",
        reasoning: undefined,
        content: "第二轮正文",
        createdAt: "2026-11-10T08:00:04.000Z",
      })
    );
    store.insertSubagentToolCall(subagentToolCallRow({ isError: true }));
    expect(store.listSubagentMessages("task-1")).toEqual([
      subagentMessageRow(),
      subagentMessageRow({
        id: "sm-2",
        reasoning: undefined,
        content: "第二轮正文",
        createdAt: "2026-11-10T08:00:04.000Z",
      }),
    ]);
    // reasoning 列为空时读回不产生空思考段（与 messages.reasoning 归一口径一致）
    expect(store.listSubagentMessages("task-1")[1]?.reasoning).toBeUndefined();
    expect(store.listSubagentToolCalls("task-1")).toEqual([
      subagentToolCallRow({ isError: true }),
    ]);
    expect(store.listSubagentMessages("nope")).toEqual([]);
    expect(store.listSubagentToolCalls("nope")).toEqual([]);
    store.close();
  });

  it("过程行按任务列出、写入时间正序；文件库关-重开完整恢复（等价应用重启）", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertSubagentMessage(
      subagentMessageRow({ id: "sm-b", createdAt: "2026-11-10T08:00:09.000Z" })
    );
    store.insertSubagentMessage(
      subagentMessageRow({
        id: "sm-a",
        subagentId: "sub-2",
        createdAt: "2026-11-10T08:00:05.000Z",
      })
    );
    store.insertSubagentToolCall(
      subagentToolCallRow({ id: "st-b", createdAt: "2026-11-10T08:00:08.000Z" })
    );
    store.insertSubagentToolCall(
      subagentToolCallRow({
        id: "st-a",
        subagentId: "sub-2",
        createdAt: "2026-11-10T08:00:06.000Z",
      })
    );
    store.close();

    const reopened = createSqliteTaskStore(dbPath);
    // 同任务内按写入时间正序、行 id 保序（时间戳并列时按 rowid）
    expect(
      reopened.listSubagentMessages("task-1").map((row) => row.id)
    ).toEqual(["sm-a", "sm-b"]);
    expect(
      reopened.listSubagentToolCalls("task-1").map((row) => row.id)
    ).toEqual(["st-a", "st-b"]);
    // 双归属齐读：跨子代理的行各自携带 subagentId
    expect(
      new Set(
        reopened.listSubagentMessages("task-1").map((row) => row.subagentId)
      )
    ).toEqual(new Set(["sub-1", "sub-2"]));
    reopened.close();
  });
});

describe("TaskPersistence 目标表（ADR 0035，票 02）", () => {
  /** 最小合法目标记录（设定即写的形状：进行中、累计时长 0、连续计数 0、未设预算） */
  function goalRow(overrides: Partial<GoalRecord> = {}): GoalRecord {
    return {
      id: "goal-1",
      taskId: "task-1",
      text: "让示例测试全部通过",
      status: "active",
      activeMs: 0,
      activeSince: "2026-11-10T08:00:01.000Z",
      createdAt: "2026-11-10T08:00:01.000Z",
      updatedAt: "2026-11-10T08:00:01.000Z",
      idleStreak: 0,
      failureStreak: 0,
      budgetTokens: null,
      baselineTokens: 0,
      ...overrides,
    };
  }

  /** 最小合法验证记录（一轮判定结束写入的形状） */
  function verificationRow(
    overrides: Partial<GoalVerificationRecord> = {}
  ): GoalVerificationRecord {
    return {
      id: "gv-1",
      taskId: "task-1",
      goalId: "goal-1",
      round: 1,
      passed: false,
      outcome: "unpassed",
      reason: "尚有步骤未完成",
      nextAction: "继续实现剩余步骤",
      toolActivity: false,
      createdAt: "2026-11-10T08:00:02.000Z",
      ...overrides,
    };
  }

  it("连续计数随目标记录读写（票 03 记账）：updateGoal 的计数补丁生效并随库保留", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertGoal(goalRow());
    store.insertGoalVerification(verificationRow());
    store.insertGoalVerification(
      verificationRow({
        id: "gv-2",
        round: 2,
        passed: false,
        outcome: "unavailable",
        reason: "完成判定不可用（HTTP 401），本轮没有判定结论",
        nextAction: "",
        createdAt: "2026-11-10T08:04:00.000Z",
      })
    );
    store.updateGoal("goal-1", { idleStreak: 1, failureStreak: 1 });
    store.close();

    const reopened = createSqliteTaskStore(dbPath);
    expect(reopened.listGoals("task-1")[0]).toMatchObject({
      idleStreak: 1,
      failureStreak: 1,
    });
    expect(
      reopened
        .listGoalVerifications("task-1")
        .map((row) => [row.outcome, row.toolActivity])
    ).toEqual([
      ["unpassed", false],
      ["unavailable", false],
    ]);
    reopened.close();
  });

  it("目标记录插入读回往返：updateGoal 状态补丁生效；验证记录按时间正序；未知任务空数组", () => {
    const store = createSqliteTaskStore(":memory:");
    store.insertTask(taskRecord());
    store.insertGoal(goalRow());
    store.insertGoalVerification(verificationRow());
    expect(store.listGoals("task-1")).toEqual([goalRow()]);
    expect(store.listGoalVerifications("task-1")).toEqual([verificationRow()]);
    expect(store.listGoals("nope")).toEqual([]);
    expect(store.listGoalVerifications("nope")).toEqual([]);

    // 状态机推进（编排器写点）：只更新给定字段，归属与设定时间不变
    store.updateGoal("goal-1", {
      status: "completed",
      activeMs: 30_000,
      activeSince: null,
      updatedAt: "2026-11-10T08:00:31.000Z",
    });
    expect(store.listGoals("task-1")).toEqual([
      goalRow({
        status: "completed",
        activeMs: 30_000,
        activeSince: null,
        updatedAt: "2026-11-10T08:00:31.000Z",
      }),
    ]);
    store.close();
  });

  it("文件库关-重开完整恢复（等价应用重启）：目标状态、累计时长与逐轮验证记录不丢", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertGoal(goalRow());
    store.insertGoalVerification(verificationRow());
    store.insertGoalVerification(
      verificationRow({
        id: "gv-2",
        round: 2,
        passed: true,
        reason: "示例测试已全部通过",
        nextAction: "",
        createdAt: "2026-11-10T08:05:00.000Z",
      })
    );
    store.updateGoal("goal-1", {
      status: "completed",
      activeMs: 300_000,
      activeSince: null,
    });
    store.close();

    const reopened = createSqliteTaskStore(dbPath);
    expect(reopened.listGoals("task-1")).toEqual([
      goalRow({ status: "completed", activeMs: 300_000, activeSince: null }),
    ]);
    // 同一目标内按判定时间正序
    expect(
      reopened
        .listGoalVerifications("task-1")
        .map((row) => [row.round, row.passed])
    ).toEqual([
      [1, false],
      [2, true],
    ]);
    reopened.close();
  });

  it("旧库（无 goals / goal_verifications 表）打开时幂等补建，旧行可读且新写入正常", () => {
    const dbPath = tempDbPath();
    // ADR 0035 之前的生产库形状：只有 tasks / messages
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
        provider_profile_id TEXT, model TEXT, status TEXT NOT NULL, archived_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
      );
      INSERT INTO tasks VALUES ('legacy-1', '旧任务', 'C:\work\old', NULL, NULL, 'idle', NULL, '2026-11-10T08:00:00.000Z', '2026-11-10T08:00:00.000Z');
      INSERT INTO messages VALUES ('m1', 'legacy-1', 'user', '旧消息', '2026-11-10T08:00:01.000Z');
    `);
    raw.close();

    const store = createSqliteTaskStore(dbPath);
    // 旧行可读；旧任务没有目标，读回空
    expect(store.listMessages("legacy-1").map((m) => m.content)).toEqual([
      "旧消息",
    ]);
    expect(store.listGoals("legacy-1")).toEqual([]);
    // 补建后可按新 schema 写入
    store.insertGoal(goalRow({ id: "goal-legacy", taskId: "legacy-1" }));
    expect(store.listGoals("legacy-1")[0]?.id).toBe("goal-legacy");
    store.close();

    const verify = new DatabaseSync(dbPath);
    const names = new Set(
      (
        verify
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as { name: string }[]
      ).map((row) => row.name)
    );
    expect(names.has("goals")).toBe(true);
    expect(names.has("goal_verifications")).toBe(true);
    verify.close();
  });

  it("旧库迁移（goal-mode 票 03）：票 02 时代的目标两表没有连续计数与结论种类列——打开即补列，旧行按保守口径读回，重开幂等", () => {
    const dbPath = tempDbPath();
    // 票 02 时代的表形状：goals 无连续计数列，goal_verifications 无结论种类与工具活动列
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
        provider_profile_id TEXT, model TEXT, status TEXT NOT NULL, archived_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE goals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        text TEXT NOT NULL, status TEXT NOT NULL,
        active_ms INTEGER NOT NULL DEFAULT 0, active_since TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE goal_verifications (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        goal_id TEXT NOT NULL, round INTEGER NOT NULL, passed INTEGER NOT NULL,
        reason TEXT NOT NULL, next_action TEXT NOT NULL, created_at TEXT NOT NULL
      );
      INSERT INTO tasks VALUES ('legacy-goal', '旧目标任务', 'C:\\work\\old', NULL, NULL, 'idle', NULL, '2026-11-10T08:00:00.000Z', '2026-11-10T08:00:00.000Z');
      INSERT INTO goals VALUES ('goal-old', 'legacy-goal', '让示例测试全部通过', 'active', 0, '2026-11-10T08:00:01.000Z', '2026-11-10T08:00:01.000Z', '2026-11-10T08:00:01.000Z');
      INSERT INTO goal_verifications VALUES ('gv-unpassed', 'legacy-goal', 'goal-old', 1, 0, '尚有步骤未完成', '继续实现剩余步骤', '2026-11-10T08:00:02.000Z');
      INSERT INTO goal_verifications VALUES ('gv-unavailable', 'legacy-goal', 'goal-old', 2, 0, '完成判定不可用（HTTP 401），按未通过处理', '继续推进目标', '2026-11-10T08:04:00.000Z');
      INSERT INTO goal_verifications VALUES ('gv-passed', 'legacy-goal', 'goal-old', 3, 1, '示例测试已全部通过', '', '2026-11-10T08:06:00.000Z');
    `);
    raw.close();

    const store = createSqliteTaskStore(dbPath);
    // 目标：旧行连续计数为 0
    expect(store.listGoals("legacy-goal")[0]).toMatchObject({
      id: "goal-old",
      status: "active",
      idleStreak: 0,
      failureStreak: 0,
    });
    // 验证记录：结论种类按 passed 与理由回推；是否有工具活动未知时按「有」计
    // （不把历史轮次误判为空转）
    expect(
      store
        .listGoalVerifications("legacy-goal")
        .map((row) => [row.id, row.outcome, row.passed, row.toolActivity])
    ).toEqual([
      ["gv-unpassed", "unpassed", false, true],
      ["gv-unavailable", "unavailable", false, true],
      ["gv-passed", "passed", true, true],
    ]);
    // 补列后按新 schema 写入正常
    store.insertGoalVerification(
      verificationRow({
        id: "gv-new",
        taskId: "legacy-goal",
        goalId: "goal-old",
        round: 4,
        createdAt: "2026-11-10T08:08:00.000Z",
      })
    );
    store.close();

    // 重开幂等：列已存在不再补，数据原样
    const reopened = createSqliteTaskStore(dbPath);
    expect(reopened.listGoalVerifications("legacy-goal")).toHaveLength(4);
    expect(reopened.listGoalVerifications("legacy-goal").at(-1)).toEqual(
      verificationRow({
        id: "gv-new",
        taskId: "legacy-goal",
        goalId: "goal-old",
        round: 4,
        createdAt: "2026-11-10T08:08:00.000Z",
      })
    );
    reopened.close();
  });

  it("旧库迁移（goal-mode 票 05）：goals 表没有预算与对账基线列——打开即补列，旧行按「未设预算、基线 0」读回，重开幂等", () => {
    const dbPath = tempDbPath();
    // 票 02 / 03 时代的表形状：有连续计数列，没有预算与对账基线列
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
        provider_profile_id TEXT, model TEXT, status TEXT NOT NULL, archived_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE goals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        text TEXT NOT NULL, status TEXT NOT NULL,
        active_ms INTEGER NOT NULL DEFAULT 0, active_since TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        idle_streak INTEGER NOT NULL DEFAULT 0,
        failure_streak INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO tasks VALUES ('legacy-budget', '旧目标任务', 'C:\\work\\old', NULL, NULL, 'idle', NULL, '2026-11-10T08:00:00.000Z', '2026-11-10T08:00:00.000Z');
      INSERT INTO goals VALUES ('goal-old', 'legacy-budget', '让示例测试全部通过', 'active', 0, '2026-11-10T08:00:01.000Z', '2026-11-10T08:00:01.000Z', '2026-11-10T08:00:01.000Z', 1, 0);
    `);
    raw.close();

    const store = createSqliteTaskStore(dbPath);
    // 旧行：未设预算（不限，护栏不生效）、基线 0；票 03 的列照旧
    expect(store.listGoals("legacy-budget")[0]).toMatchObject({
      id: "goal-old",
      idleStreak: 1,
      budgetTokens: null,
      baselineTokens: 0,
    });
    // 补列后按新 schema 写入与更新正常
    store.insertGoal(
      goalRow({
        id: "goal-new",
        taskId: "legacy-budget",
        budgetTokens: 50_000,
        baselineTokens: 700,
      })
    );
    store.updateGoal("goal-old", { budgetTokens: 20_000 });
    store.close();

    // 重开幂等：列已存在不再补，数据原样
    const reopened = createSqliteTaskStore(dbPath);
    expect(
      reopened
        .listGoals("legacy-budget")
        .map((row) => [row.id, row.budgetTokens, row.baselineTokens])
    ).toEqual([
      ["goal-old", 20_000, 0],
      ["goal-new", 50_000, 700],
    ]);
    reopened.close();
  });

  it("读侧容忍：未知状态值（如降级打开新版本库）恢复为已暂停，不自动续跑的保守口径", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertGoal(goalRow());
    store.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec("UPDATE goals SET status = 'some-future-state'");
    raw.close();

    const reopened = createSqliteTaskStore(dbPath);
    expect(reopened.listGoals("task-1")[0]?.status).toBe("paused");
    reopened.close();
  });

  it("removeProject 清理任务数据时目标两表行同步清理，无孤儿行", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertProject({
      id: "proj-1",
      name: "项目",
      workspacePath: "C:\work\proj",
      createdAt: "2026-11-10T08:00:00.000Z",
    });
    store.insertTask(
      taskRecord({
        id: "task-proj",
        projectId: "proj-1",
        workspacePath: "C:\work\proj",
      })
    );
    store.insertTask(
      taskRecord({ id: "task-free", workspacePath: "C:\work\free" })
    );
    store.insertGoal(goalRow({ id: "goal-proj", taskId: "task-proj" }));
    store.insertGoal(goalRow({ id: "goal-free", taskId: "task-free" }));
    store.insertGoalVerification(
      verificationRow({
        id: "gv-proj",
        taskId: "task-proj",
        goalId: "goal-proj",
      })
    );
    store.insertGoalVerification(
      verificationRow({
        id: "gv-free",
        taskId: "task-free",
        goalId: "goal-free",
      })
    );

    store.removeProject("proj-1");
    expect(store.listGoals("task-proj")).toEqual([]);
    expect(store.listGoalVerifications("task-proj")).toEqual([]);
    // 独立任务的目标与验证记录不受影响
    expect(store.listGoals("task-free").map((row) => row.id)).toEqual([
      "goal-free",
    ]);
    expect(
      store.listGoalVerifications("task-free").map((row) => row.id)
    ).toEqual(["gv-free"]);
    const verify = new DatabaseSync(dbPath);
    const orphans = verify
      .prepare(
        "SELECT (SELECT COUNT(*) FROM goals WHERE task_id = 'task-proj') AS goals, (SELECT COUNT(*) FROM goal_verifications WHERE task_id = 'task-proj') AS verifications"
      )
      .all() as { goals: number; verifications: number }[];
    expect(orphans[0]).toEqual({ goals: 0, verifications: 0 });
    verify.close();
    store.close();
  });
});

describe("TaskPersistence 单任务永久删除（ADR 0040）", () => {
  it("removeTasks 清空该任务全部关联表、工作台草稿与创建请求墓碑", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord({ id: "task-1", creationRequestId: "req-1" }));
    store.insertTask(taskRecord({ id: "task-2", workspacePath: "/work/b" }));
    const blankWorkbench = {
      requestId: "request",
      text: "",
      questionDrafts: {},
      readingPosition: null,
      preferences: {
        providerProfileId: "default",
        thinkingEffort: "auto" as const,
        approvalMode: "ask" as const,
      },
    };
    store.writeWorkbench(JSON.stringify(["task", "task-1"]), {
      revision: 1,
      value: { ...blankWorkbench, text: "草稿" },
    });
    store.writeWorkbench(JSON.stringify(["task", "task-2"]), {
      revision: 1,
      value: { ...blankWorkbench, text: "保留" },
    });
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      INSERT INTO messages (id, task_id, role, content, created_at) VALUES
        ('m-1', 'task-1', 'user', '正文', '2026-01-01'),
        ('m-2', 'task-2', 'user', '保留', '2026-01-01');
      INSERT INTO compact_records (id, task_id, summary, messages_compacted, created_at)
        VALUES ('c-1', 'task-1', '摘要', 1, '2026-01-01');
      INSERT INTO tool_calls (id, task_id, tool_name, arguments, output, is_error, created_at)
        VALUES ('tc-1', 'task-1', 'read_file', '{}', 'ok', 0, '2026-01-01');
      INSERT INTO tool_result_snapshots (ref, task_id, tool_call_id, record)
        VALUES ('r-1', 'task-1', 'tc-1', '{}');
      INSERT INTO interactions (id, task_id, record, created_at)
        VALUES ('i-1', 'task-1', '{}', '2026-01-01');
      INSERT INTO approvals (task_id, command_word, created_at)
        VALUES ('task-1', 'rm', '2026-01-01');
      INSERT INTO subagents (id, task_id, task, status, queued_at)
        VALUES ('s-1', 'task-1', '检查', 'completed', '2026-01-01');
      INSERT INTO subagent_messages (id, task_id, subagent_id, content, created_at)
        VALUES ('sm-1', 'task-1', 's-1', '正文', '2026-01-01');
      INSERT INTO subagent_tool_calls (id, task_id, subagent_id, tool_name, arguments, output, is_error, created_at)
        VALUES ('st-1', 'task-1', 's-1', 'read_file', '{}', 'ok', 0, '2026-01-01');
      INSERT INTO terminal_sessions (id, task_id, name, origin, shell, status, created_at)
        VALUES ('ts-1', 'task-1', '终端', 'user', 'bash', 'exited', '2026-01-01');
      INSERT INTO goals (id, task_id, text, status, created_at, updated_at)
        VALUES ('g-1', 'task-1', '目标', 'active', '2026-01-01', '2026-01-01');
      INSERT INTO goal_verifications (id, task_id, goal_id, round, passed, reason, next_action, created_at)
        VALUES ('gv-1', 'task-1', 'g-1', 1, 1, '达成', '结束', '2026-01-01');
    `);
    raw.close();

    // 未知 id 静默忽略，只返回实际删除的任务
    expect(store.removeTasks(["task-1", "task-unknown"])).toEqual(["task-1"]);
    expect(store.listTasks().map((row) => row.id)).toEqual(["task-2"]);
    // 已删任务的工作台草稿随记录清理，其他任务草稿保留
    expect(store.readWorkbench(JSON.stringify(["task", "task-1"]))).toBeNull();
    expect(
      store.readWorkbench(JSON.stringify(["task", "task-2"]))
    ).not.toBeNull();
    // 创建请求留墓碑：同一请求的重试不能复活已删任务
    expect(store.isRemovedCreationRequest("req-1")).toBe(true);

    const verify = new DatabaseSync(dbPath);
    const counts = verify
      .prepare(
        `SELECT ${[
          "messages",
          "compact_records",
          "tool_calls",
          "tool_result_snapshots",
          "interactions",
          "approvals",
          "subagents",
          "subagent_messages",
          "subagent_tool_calls",
          "terminal_sessions",
          "goals",
          "goal_verifications",
        ]
          .map(
            (table) =>
              `(SELECT COUNT(*) FROM ${table} WHERE task_id = 'task-1') AS ${table}`
          )
          .join(", ")}`
      )
      .all() as Record<string, number>[];
    expect(Object.values(counts[0] ?? {}).every((count) => count === 0)).toBe(
      true
    );
    const survivor = verify
      .prepare(
        "SELECT COUNT(*) AS count FROM messages WHERE task_id = 'task-2'"
      )
      .get() as { count: number };
    expect(survivor.count).toBe(1);
    verify.close();
    // 重复删除幂等：记录已不存在时返回空数组
    expect(store.removeTasks(["task-1"])).toEqual([]);
    store.close();
  });
});

describe("TaskPersistence 双坐标压缩检查点与全量历史检索（ADR 0047，票 01）", () => {
  function checkpointRow(
    overrides: Partial<CompactCheckpointRecord> = {}
  ): CompactCheckpointRecord {
    return {
      id: "cp-1",
      taskId: "task-1",
      trigger: "manual",
      focus: "重点保留登录排查结论",
      summary:
        "## 目标与用户约束\n- 修复登录\n\n## 已完成工作与关键产物\n- 定位 401\n\n## 关键决策与已排除路径\n- 排除 cookie 过期\n\n## 未决事项与下一步\n- 补回归测试",
      retainedFrom: {
        boundary: "turn",
        messageId: "m-3",
      },
      afterMessageId: "m-4",
      messagesCompacted: 2,
      toolRoundsCompacted: 1,
      keptRounds: 1,
      contextTokensBefore: 12_000,
      contextTokensAfter: 3_200,
      createdAt: "2026-11-10T08:05:00.000Z",
      ...overrides,
    };
  }

  it("跨轮与单回合中途双坐标检查点原样往返，原始消息与工具调用零删除零归档", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertTask(taskRecord());
    store.insertMessage(
      message({
        id: "m-1",
        role: "user",
        content: "早期问题：排查登录 401",
        createdAt: "2026-11-10T08:00:01.000Z",
      })
    );
    store.insertToolCall({
      id: "tc-1",
      taskId: "task-1",
      toolName: "read_file",
      arguments: '{"path":"src/auth.ts"}',
      output: "401 token expired",
      toolRoundId: "round-1",
      isError: false,
      createdAt: "2026-11-10T08:00:02.000Z",
    });
    store.insertMessage(
      message({
        id: "m-2",
        role: "assistant",
        content: "早期答复：已定位 src/auth.ts",
        createdAt: "2026-11-10T08:00:03.000Z",
      })
    );
    store.insertMessage(
      message({
        id: "m-3",
        role: "user",
        content: "保留轮问题",
        createdAt: "2026-11-10T08:00:04.000Z",
      })
    );
    store.insertMessage(
      message({
        id: "m-4",
        role: "assistant",
        content: "保留轮答复",
        createdAt: "2026-11-10T08:00:05.000Z",
      })
    );

    const crossTurn = checkpointRow();
    const intraTurn = checkpointRow({
      id: "cp-2",
      trigger: "auto",
      focus: undefined,
      retainedFrom: {
        boundary: "intra-turn",
        turnMessageId: "m-5",
        fromToolRoundId: "round-9",
      },
      afterMessageId: undefined,
      turnId: "m-5",
      afterToolRoundId: "round-8",
      messagesCompacted: 4,
      toolRoundsCompacted: 8,
      keptRounds: 2,
      contextTokensBefore: 98_000,
      contextTokensAfter: 24_000,
      createdAt: "2026-11-10T08:10:00.000Z",
    });
    store.insertCompactCheckpoint(crossTurn);
    store.insertCompactCheckpoint(intraTurn);
    store.close();

    const reopened = createSqliteTaskStore(dbPath);
    expect(reopened.listCompactCheckpoints("task-1")).toEqual([
      crossTurn,
      intraTurn,
    ]);
    expect(reopened.listCompactCheckpoints("unknown")).toEqual([]);
    // 原始消息与工具记录零删除、零改标归档
    expect(reopened.listMessages("task-1").map((m) => m.id)).toEqual([
      "m-1",
      "m-2",
      "m-3",
      "m-4",
    ]);
    expect(reopened.compactedMessages("task-1", 0).messages).toEqual([]);
    expect(reopened.listToolCalls("task-1").map((c) => c.id)).toEqual(["tc-1"]);
    reopened.close();
  });

  it("旧库迁移与只读兼容：无 compact_checkpoints 表的旧归档压缩库升级后仍可分页回看旧原文", () => {
    const dbPath = tempDbPath();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        provider_profile_id TEXT,
        model TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        compacted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE compact_records (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        messages_compacted INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO tasks VALUES ('legacy-compact', '旧压缩任务', 'C:\\work\\old', NULL, NULL, 'idle', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
      INSERT INTO messages VALUES ('old-1', 'legacy-compact', 'user', '升级前已归档的早期提问', '2026-11-01T00:00:01.000Z', 1);
      INSERT INTO messages VALUES ('old-summary', 'legacy-compact', 'compact-summary', '旧版顶部摘要', '2026-11-01T00:00:02.000Z', 0);
      INSERT INTO compact_records VALUES ('old-c1', 'legacy-compact', '旧版顶部摘要', 1, '2026-11-01T00:00:02.000Z');
    `);
    raw.close();

    const store = createSqliteTaskStore(dbPath);
    expect(store.compactedMessages("legacy-compact", 0)).toMatchObject({
      messages: [{ id: "old-1", content: "升级前已归档的早期提问" }],
      nextOffset: null,
    });
    expect(store.listCompacts("legacy-compact")).toHaveLength(1);
    expect(store.listCompactCheckpoints("legacy-compact")).toEqual([]);
    // 升级后可在同一任务上追加新式双坐标检查点
    store.insertCompactCheckpoint(
      checkpointRow({
        id: "cp-new",
        taskId: "legacy-compact",
        retainedFrom: { boundary: "turn", messageId: null },
        afterMessageId: "old-summary",
      })
    );
    expect(store.listCompactCheckpoints("legacy-compact")).toHaveLength(1);
    store.close();
  });

  it("removeTasks 与 removeProject 级联清理任务的全部 compact_checkpoints（ADR 0040）", () => {
    const dbPath = tempDbPath();
    const store = createSqliteTaskStore(dbPath);
    store.insertProject({
      id: "proj-1",
      name: "项目A",
      workspacePath: "C:\\work\\proj-a",
      createdAt: "2026-11-10T08:00:00.000Z",
    });
    store.insertTask(taskRecord({ id: "task-single" }));
    store.insertTask(
      taskRecord({
        id: "task-proj",
        projectId: "proj-1",
        workspacePath: "C:\\work\\proj-a",
      })
    );
    store.insertTask(
      taskRecord({ id: "task-survivor", workspacePath: "C:\\work\\keep" })
    );
    store.insertCompactCheckpoint(
      checkpointRow({ id: "cp-single", taskId: "task-single" })
    );
    store.insertCompactCheckpoint(
      checkpointRow({ id: "cp-proj", taskId: "task-proj" })
    );
    store.insertCompactCheckpoint(
      checkpointRow({ id: "cp-survivor", taskId: "task-survivor" })
    );

    expect(store.removeTasks(["task-single"])).toEqual(["task-single"]);
    expect(store.removeProject("proj-1")).toEqual(["task-proj"]);
    expect(store.listCompactCheckpoints("task-single")).toEqual([]);
    expect(store.listCompactCheckpoints("task-proj")).toEqual([]);
    expect(
      store.listCompactCheckpoints("task-survivor").map((c) => c.id)
    ).toEqual(["cp-survivor"]);

    const verify = new DatabaseSync(dbPath);
    const remaining = verify
      .prepare("SELECT id FROM compact_checkpoints")
      .all() as { id: string }[];
    expect(remaining).toEqual([{ id: "cp-survivor" }]);
    verify.close();
    store.close();
  });

  it("searchTasks 命中检查点之前的历史非错误对话消息，且排除 error 消息", () => {
    const store = createSqliteTaskStore(":memory:");
    store.insertTask(taskRecord({ id: "task-1", title: "日常标题" }));
    store.insertMessage(
      message({
        id: "m-pre",
        role: "user",
        content: "检查点之前的独家线索：天枢令牌",
        createdAt: "2026-11-10T08:00:01.000Z",
      })
    );
    store.insertMessage(
      message({
        id: "m-err",
        role: "error",
        content: "模型请求失败：独家错误码 E_NEVER_MATCH",
        createdAt: "2026-11-10T08:00:02.000Z",
      })
    );
    store.insertCompactCheckpoint(
      checkpointRow({
        id: "cp-1",
        retainedFrom: { boundary: "turn", messageId: null },
        afterMessageId: "m-pre",
        createdAt: "2026-11-10T08:05:00.000Z",
      })
    );
    store.insertMessage(
      message({
        id: "m-post",
        role: "assistant",
        content: "检查点之后的回复：瑶光方案",
        createdAt: "2026-11-10T08:06:00.000Z",
      })
    );

    expect(store.searchTasks("天枢令牌").map((r) => r.id)).toEqual(["task-1"]);
    expect(store.searchTasks("瑶光方案").map((r) => r.id)).toEqual(["task-1"]);
    expect(store.searchTasks("E_NEVER_MATCH")).toEqual([]);
    store.close();
  });

  it("TaskManager.transcript 按时间线与锚点顺序并入跨轮及回合内 compact-checkpoint（含同毫秒时钟）", () => {
    const store = createSqliteTaskStore(":memory:");
    const turn1EndAt = "2026-11-10T08:00:03.000Z";
    const turn2ToolsAt = "2026-11-10T08:00:04.000Z";
    store.insertTask(taskRecord());
    store.insertMessage(
      message({
        id: "m-1",
        role: "user",
        content: "第一轮问",
        createdAt: "2026-11-10T08:00:01.000Z",
      })
    );
    store.insertToolCall({
      id: "tc-1",
      taskId: "task-1",
      toolName: "read_file",
      arguments: '{"path":"a.ts"}',
      output: "ok",
      toolRoundId: "r-1",
      isError: false,
      createdAt: "2026-11-10T08:00:02.000Z",
    });
    store.insertMessage(
      message({
        id: "m-2",
        role: "assistant",
        content: "第一轮答",
        createdAt: turn1EndAt,
      })
    );
    const cpCross = checkpointRow({
      id: "cp-1",
      retainedFrom: { boundary: "turn", messageId: null },
      afterMessageId: "m-2",
      createdAt: turn1EndAt,
    });
    store.insertCompactCheckpoint(cpCross);
    store.insertMessage(
      message({
        id: "m-3",
        role: "user",
        content: "检查点后新问题",
        createdAt: turn1EndAt,
      })
    );
    store.insertToolCall({
      id: "tc-2",
      taskId: "task-1",
      toolName: "read_file",
      arguments: '{"path":"b.ts"}',
      output: "ok",
      toolRoundId: "r-2",
      isError: false,
      createdAt: turn2ToolsAt,
    });
    const cpIntra = checkpointRow({
      id: "cp-2",
      trigger: "auto",
      focus: undefined,
      retainedFrom: {
        boundary: "intra-turn",
        turnMessageId: "m-3",
        fromToolRoundId: "r-3",
      },
      afterMessageId: undefined,
      turnId: "m-3",
      afterToolRoundId: "r-2",
      createdAt: turn2ToolsAt,
    });
    store.insertCompactCheckpoint(cpIntra);
    store.insertToolCall({
      id: "tc-3",
      taskId: "task-1",
      toolName: "read_file",
      arguments: '{"path":"c.ts"}',
      output: "ok",
      toolRoundId: "r-3",
      isError: false,
      createdAt: turn2ToolsAt,
    });
    store.insertMessage(
      message({
        id: "m-4",
        role: "assistant",
        content: "第二轮答",
        createdAt: "2026-11-10T08:00:05.000Z",
      })
    );

    const manager = createTaskManager({ persistence: store });
    expect(manager.compactCheckpoints("task-1")).toEqual([cpCross, cpIntra]);
    expect(manager.latestCompactCheckpoint("task-1")).toEqual(cpIntra);
    expect(manager.latestCompact("task-1")).toMatchObject({
      id: "cp-2",
      summary: cpIntra.summary,
      messagesCompacted: 2,
      stats: {
        keptRounds: 1,
        historyTokensBefore: 12_000,
        historyTokensAfter: 3_200,
      },
    });
    expect(
      manager
        .transcript("task-1")
        .map((item) =>
          item.kind === "message"
            ? `message:${item.message.id}`
            : item.kind === "tool-call"
              ? `tool:${item.call.id}`
              : item.kind === "compact-checkpoint"
                ? `checkpoint:${item.checkpoint.id}`
                : item.kind
        )
    ).toEqual([
      "message:m-1",
      "tool:tc-1",
      "message:m-2",
      "checkpoint:cp-1",
      "message:m-3",
      "tool:tc-2",
      "checkpoint:cp-2",
      "tool:tc-3",
      "message:m-4",
    ]);
    store.close();
  });
});
