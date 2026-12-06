import { describe, it, expect, vi } from "vitest";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setupGoalApp, ipcInvoke as invoke } from "./goal-harness";
import { createTaskNotifications } from "../../src/notifications/task-notifications";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

it("通知设置原子写入失败不覆盖旧偏好，之后可通过同一IPC重试", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notification-write-retry-"));
  try {
    const { registerNotificationHandlers } =
      await import("../../src/notifications/notification-ipc");
    await registerNotificationHandlers({
      dir,
      getWindow: () => null,
      showWindow() {},
    });
    await invoke("notifications:set", { sound: true });
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error("simulated atomic write failure");
    });
    await expect(invoke("notifications:set", { sound: false })).rejects.toThrow(
      "atomic write failure"
    );
    expect((await invoke("notifications:get")).settings.sound).toBe(true);
    await invoke("notifications:set", { sound: false });
    expect((await invoke("notifications:get")).settings.sound).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("通知偏好持久化", () => {
  it("默认静音且全分类开启，父目录缺失可保存且重新装配能读取", async () => {
    const dir = mkdtempSync(join(tmpdir(), "notifications-"));
    try {
      const { registerNotificationHandlers } =
        await import("../../src/notifications/notification-ipc");
      const options = {
        dir: join(dir, "new", "nested"),
        getWindow: () => null,
        showWindow() {},
      };
      await registerNotificationHandlers(options);
      expect((await invoke("notifications:get")).settings).toEqual({
        enabled: true,
        interaction: true,
        completion: true,
        failure: true,
        sound: false,
      });
      await invoke("notifications:set", { sound: true, interaction: false });
      await registerNotificationHandlers(options);
      expect((await invoke("notifications:get")).settings).toEqual({
        enabled: true,
        interaction: false,
        completion: true,
        failure: true,
        sound: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("后台真实审批发静音最小通知，点击只导航且回应后仍可继续执行", async () => {
  const sent: {
    title: string;
    body: string;
    silent: boolean;
    click(): void;
  }[] = [];
  const navigated: string[] = [];
  const notifications = createTaskNotifications({
    settings: () => ({
      enabled: true,
      interaction: true,
      completion: false,
      failure: true,
      sound: false,
    }),
    isViewing: () => false,
    adapter: {
      send: (input) => {
        sent.push(input);
      },
    },
    navigate: (id) => {
      navigated.push(id);
    },
  });
  const app = await setupGoalApp({
    notifications,
    tools: [
      {
        name: "note",
        description: "write a note",
        parameters: { type: "object", properties: {} },
        permission: "write",
        execute: async () => ({ output: "saved", isError: false }),
      },
    ],
  });
  const task = await app.newTask("notification");
  const sending = invoke(
    "send",
    task.id,
    "write secret command",
    app.profile.id
  );
  (await app.hold("write secret command")).toolCall("note", {});
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({
    title: task.title,
    body: "需要回应",
    silent: true,
  });
  const requestEvent = app.delivered.find(
    (envelope) => envelope.event.type === "interaction-request"
  )!;
  app.runtime.pushTaskEvent(task.id, requestEvent.event);
  expect(sent).toHaveLength(1);
  sent[0]!.click();
  expect(navigated).toEqual([task.id]);
  const pending = invoke("pendingInteractions", task.id);
  expect(pending).toHaveLength(1);
  invoke("respondInteraction", task.id, pending[0].request.id, {
    kind: "approval",
    decision: "approve",
  });
  const continued = await app.hold("write secret command");
  continued.write("完成");
  continued.finish();
  await sending;
  await app.idle(task.id);
  expect(invoke("pendingInteractions", task.id)).toEqual([]);
  // Replayed request identity after resolution is consumed, never a new waiting period.
  app.runtime.pushTaskEvent(task.id, requestEvent.event);
  expect(sent).toHaveLength(1);
  const next = invoke("send", task.id, "second waiting period", app.profile.id);
  (await app.hold("second waiting period")).toolCall("note", {});
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  invoke("interrupt", task.id);
  await next;
});

it("通知设置经类型化IPC保存与恢复；损坏配置可见且不能覆盖", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notification-settings-"));
  try {
    const { registerNotificationHandlers } =
      await import("../../src/notifications/notification-ipc");
    await registerNotificationHandlers({
      dir,
      getWindow: () => null,
      showWindow() {},
    });
    expect((await invoke("notifications:get")).settings.sound).toBe(false);
    await invoke("notifications:set", { sound: true, completion: false });
    await registerNotificationHandlers({
      dir,
      getWindow: () => null,
      showWindow() {},
    });
    expect((await invoke("notifications:get")).settings).toMatchObject({
      sound: true,
      completion: false,
    });
    await expect(invoke("notifications:set", { sound: "yes" })).rejects.toThrow(
      "布尔"
    );
    writeFileSync(join(dir, "notification-settings.json"), "invalid");
    await registerNotificationHandlers({
      dir,
      getWindow: () => null,
      showWindow() {},
    });
    expect(await invoke("notifications:get")).toMatchObject({
      settings: null,
      error: expect.any(String),
    });
    await expect(
      invoke("notifications:set", { sound: false })
    ).rejects.toThrow();
    expect(readFileSync(join(dir, "notification-settings.json"), "utf8")).toBe(
      "invalid"
    );
    writeFileSync(
      join(dir, "notification-settings.json"),
      JSON.stringify({ sound: true })
    );
    expect((await invoke("notifications:get")).settings).toMatchObject({
      sound: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  "focused",
  "other-task",
  "hidden",
  "minimized",
  "blurred",
  "settings",
])("真实宿主展示状态 %s 决定是否免打扰", async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), "notification-viewing-"));
  try {
    const { registerNotificationHandlers } =
      await import("../../src/notifications/notification-ipc");
    const win = {
      isDestroyed: () => false,
      isVisible: () => mode !== "hidden",
      isMinimized: () => mode === "minimized",
      isFocused: () => mode !== "blurred",
      webContents: { send() {} },
    };
    const host = await registerNotificationHandlers({
      dir,
      getWindow: () => win as never,
      showWindow() {},
    });
    const sent: string[] = [];
    const notifications = createTaskNotifications({
      ...host,
      adapter: {
        send: (input) => {
          sent.push(input.body);
        },
      },
    });
    const app = await setupGoalApp({
      notifications,
      tools: [
        {
          name: "note",
          description: "write",
          permission: "write",
          parameters: { type: "object" },
          execute: async () => ({ output: "done", isError: false }),
        },
      ],
    });
    const task = await app.newTask(`view-${mode}`);
    sent.length = 0;
    // setupGoalApp resets task handlers only; the host remains registered through the real IPC map.
    await invoke(
      "notifications:present",
      mode === "settings"
        ? null
        : mode === "other-task"
          ? "another-task"
          : task.id
    );
    const sending = invoke("send", task.id, "approval", app.profile.id);
    (await app.hold("approval")).toolCall("note", {});
    await vi.waitFor(() =>
      expect(invoke("pendingInteractions", task.id)).toHaveLength(1)
    );
    expect(sent).toEqual(mode === "focused" ? [] : ["需要回应"]);
    invoke("interrupt", task.id);
    await sending;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("发送失败可诊断且不影响审批与真实任务结局；任务自动批准不提醒", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notification-failure-"));
  try {
    const { registerNotificationHandlers } =
      await import("../../src/notifications/notification-ipc");
    const host = await registerNotificationHandlers({
      dir,
      getWindow: () => null,
      showWindow() {},
    });
    await invoke("notifications:set", { completion: false });
    let attempts = 0;
    const notifications = createTaskNotifications({
      ...host,
      adapter: {
        send() {
          attempts++;
          throw new Error("OS unavailable");
        },
      },
    });
    const app = await setupGoalApp({
      notifications,
      tools: [
        {
          name: "note",
          description: "write",
          permission: "write",
          parameters: { type: "object" },
          execute: async () => ({ output: "done", isError: false }),
        },
      ],
    });
    const task = await app.newTask("failure");
    const send = invoke("send", task.id, "approve task", app.profile.id);
    (await app.hold("approve task")).toolCall("note", {});
    await vi.waitFor(() =>
      expect(invoke("pendingInteractions", task.id)).toHaveLength(1)
    );
    expect((await invoke("notifications:get")).diagnostic).toContain(
      "OS unavailable"
    );
    const pending = invoke("pendingInteractions", task.id)[0];
    await invoke("respondInteraction", task.id, pending.request.id, {
      kind: "approval",
      decision: "approve",
      scope: "task",
    });
    (await app.hold("approve task")).toolCall("note", {});
    const last = await app.hold("approve task");
    last.write("done");
    last.finish();
    await send;
    await app.idle(task.id);
    expect(attempts).toBe(1);
    expect(app.activityOf(task.id).outcome).toBe("completed");
    expect(invoke("pendingInteractions", task.id)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("退出确认冻结通知与旧点击，取消后只接收新事件，真正退出隔离在途结局", async () => {
  const sent: { body: string; click(): void }[] = [];
  const navigated: string[] = [];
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
      send: (input) => {
        sent.push(input);
        return () => {
          throw new Error("close failed");
        };
      },
    },
    navigate: (id) => {
      navigated.push(id);
    },
    onError() {
      throw new Error("diagnostic failed");
    },
  });
  const app = await setupGoalApp({ notifications });
  const task = await app.newTask("exit notification");
  sent.length = 0;
  async function finish(text: string) {
    const sending = invoke("send", task.id, text, app.profile.id);
    (await app.hold(text)).finish();
    await sending;
    await app.idle(task.id);
  }
  await finish("before freeze");
  expect(sent).toHaveLength(1);
  const running = invoke("send", task.id, "during freeze", app.profile.id);
  const held = await app.hold("during freeze");
  app.runtime.freeze();
  sent[0]!.click();
  expect(navigated).toEqual([]);
  held.finish();
  await running;
  app.runtime.thaw();
  await invoke("queueClear", task.id);
  expect(sent).toHaveLength(1);
  sent[0]!.click();
  expect(navigated).toEqual([task.id]);
  await finish("after cancel");
  expect(sent).toHaveLength(2);
  app.runtime.freeze();
  await app.runtime.stopAndDrain();
  sent[1]!.click();
  expect(navigated).toEqual([task.id]);
  notifications.close();
});
