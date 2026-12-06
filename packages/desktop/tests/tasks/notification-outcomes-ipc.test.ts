import { expect, it, vi } from "vitest";
import {
  setupGoalApp,
  FAILED,
  CONTINUATION_ANCHOR,
  ipcInvoke as invoke,
} from "./goal-harness";
import {
  createTaskNotifications,
  type SystemNotification,
} from "../../src/notifications/task-notifications";

async function setup(options: Parameters<typeof setupGoalApp>[0] = {}) {
  const settings = {
    enabled: true,
    interaction: true,
    completion: true,
    failure: true,
    sound: false,
  };
  let viewing = false;
  const sent: SystemNotification[] = [];
  const notifications = createTaskNotifications({
    settings: () => settings,
    isViewing: () => viewing,
    adapter: {
      send: (input) => {
        sent.push(input);
      },
    },
    navigate() {},
  });
  const app = await setupGoalApp({ ...options, notifications });
  const task = await app.newTask("outcomes");
  sent.length = 0;
  return {
    app,
    task,
    sent,
    settings,
    setViewing(value: boolean) {
      viewing = value;
    },
  };
}

it("普通回复真正空闲后只发送一次最小结束通知，重复终态不补发", async () => {
  const { app, task, sent } = await setup();
  await invoke("send", task.id, "normal", app.profile.id);
  await app.reply("normal", "secret reply");
  await app.idle(task.id);
  expect(
    sent.map(({ title, body, silent }) => ({ title, body, silent }))
  ).toEqual([{ title: task.title, body: "执行结束", silent: true }]);
  const done = [...app.delivered]
    .reverse()
    .find((e) => e.event.type === "assistant-done")!;
  app.runtime.pushTaskEvent(task.id, done.event);
  expect(sent).toHaveLength(1);
});

it("两条排队消息连续处理，准备阶段和sendingId非空期间均不通知，最后只通知一次", async () => {
  const { app, task, sent } = await setup();
  await invoke("send", task.id, "first", app.profile.id);
  const first = await app.hold("first");
  await invoke("send", task.id, "queued-one", app.profile.id);
  await invoke("send", task.id, "queued-two", app.profile.id);
  const gate = app.armProfileGate();
  first.finish();
  await gate.reached;
  expect(invoke("view", task.id).queueState.sendingId).not.toBeNull();
  expect(sent).toEqual([]);
  gate.release();
  const second = await app.hold("queued-one");
  expect(sent).toEqual([]);
  second.finish();
  const third = await app.hold("queued-two");
  expect(sent).toEqual([]);
  third.finish();
  await vi.waitFor(() =>
    expect(invoke("view", task.id).queueState.sendingId).toBeNull()
  );
  expect(sent.map((n) => n.body)).toEqual(["执行结束"]);
});

it("执行失败立即通知，不等排队回复结束，也不因重复错误再发", async () => {
  const { app, task, sent } = await setup();
  await invoke("send", task.id, "failure", app.profile.id);
  const failing = await app.hold("failure");
  await invoke("send", task.id, "after-failure", app.profile.id);
  const gate = app.armProfileGate();
  failing.fail();
  await gate.reached;
  expect(sent.map((n) => n.body)).toEqual(["异常停止"]);
  const error = [...app.delivered]
    .reverse()
    .find((e) => e.event.type === "error")!;
  app.runtime.pushTaskEvent(task.id, error.event);
  expect(sent).toHaveLength(1);
  gate.release();
  const next = await app.hold("after-failure");
  next.finish();
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(sent.map((n) => n.body)).toEqual(["异常停止", "执行结束"]);
});

it("队首准备失败立即异常通知，保留排队消息，清空后不补普通结束", async () => {
  const { app, task, sent } = await setup();
  await invoke("send", task.id, "before-prepare-failure", app.profile.id);
  await invoke("send", task.id, "retained", app.profile.id);
  await app.removeProfile();
  await app.reply("before-prepare-failure");
  await vi.waitFor(() => expect(sent.map((n) => n.body)).toEqual(["异常停止"]));
  expect(app.queueTexts(task.id)).toEqual(["retained"]);
  expect(invoke("view", task.id).queueState.sendingId).toBeNull();
  await invoke("queueClear", task.id);
  expect(sent.map((n) => n.body)).toEqual(["异常停止"]);
});

it("主动Stop、停止后迟到done和error均不通知；下一次正常执行仍可通知", async () => {
  const { app, task, sent } = await setup();
  const oldDone = [...app.delivered]
    .reverse()
    .find((e) => e.event.type === "assistant-done")!.event;
  await invoke("send", task.id, "stop-me", app.profile.id);
  const round = await app.hold("stop-me");
  invoke("interrupt", task.id);
  app.runtime.pushTaskEvent(task.id, oldDone);
  if (oldDone.type !== "assistant-done") throw new Error("missing done");
  app.runtime.pushTaskEvent(task.id, {
    type: "error",
    message: { ...oldDone.message, role: "error", content: "late failure" },
  });
  round.finish();
  await app.idle(task.id);
  expect(sent).toEqual([]);
  await invoke("send", task.id, "recover", app.profile.id);
  await app.reply("recover");
  await app.idle(task.id);
  await vi.waitFor(() => expect(sent.map((n) => n.body)).toEqual(["执行结束"]));
});

it("工具失败仍继续运行不通知异常，只在最终普通回复空闲通知", async () => {
  const { app, task, sent } = await setup({
    tools: [
      {
        name: "recoverable",
        description: "read",
        permission: "readonly",
        parameters: { type: "object" },
        execute: async () => ({ output: "failed tool", isError: true }),
      },
    ],
  });
  await invoke("send", task.id, "tool-failure", app.profile.id);
  (await app.hold("tool-failure")).toolCall("recoverable", {});
  const continued = await app.hold("tool-failure");
  expect(
    app.delivered.some(
      (e) => e.event.type === "tool-result" && e.event.call.isError
    )
  ).toBe(true);
  expect(sent).toEqual([]);
  continued.finish();
  await app.idle(task.id);
  expect(sent.map((n) => n.body)).toEqual(["执行结束"]);
});

it("目标执行、验证和准备续跑不发普通结束，用户停止亦不补发", async () => {
  const { app, task, sent } = await setup();
  await invoke("goal-set", task.id, "goal", {
    providerProfileId: app.profile.id,
  });
  (await app.hold("goal")).finish();
  const verdict = await app.nextVerdict();
  expect(sent).toEqual([]);
  const gate = app.armProfileGate();
  verdict.respond(FAILED);
  await gate.reached;
  expect(sent).toEqual([]);
  gate.release();
  const continued = await app.holdWhere((text) =>
    text.includes(CONTINUATION_ANCHOR)
  );
  expect(sent).toEqual([]);
  invoke("interrupt", task.id);
  continued.finish();
  await app.idle(task.id);
  expect(sent).toEqual([]);
});

it.each(["enabled", "completion", "viewing"])(
  "%s免打扰会消费旧完成，重新开启或切离不补发",
  async (mode) => {
    const { app, task, sent, settings, setViewing } = await setup();
    if (mode === "viewing") setViewing(true);
    else settings[mode as "enabled" | "completion"] = false;
    await invoke("send", task.id, "suppressed", app.profile.id);
    await app.reply("suppressed");
    await app.idle(task.id);
    expect(sent).toEqual([]);
    settings.enabled = settings.completion = true;
    settings.sound = true;
    setViewing(false);
    await invoke("queueClear", task.id);
    expect(sent).toEqual([]);
    await invoke("send", task.id, "new-event", app.profile.id);
    await app.reply("new-event");
    await app.idle(task.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ body: "执行结束", silent: false });
  }
);

it.each(["enabled", "failure", "viewing"])(
  "%s过滤失败且不补发旧异常",
  async (mode) => {
    const { app, task, sent, settings, setViewing } = await setup();
    if (mode === "viewing") setViewing(true);
    else settings[mode as "enabled" | "failure"] = false;
    await invoke("send", task.id, "filtered-failure", app.profile.id);
    (await app.hold("filtered-failure")).fail();
    await app.idle(task.id);
    expect(sent).toEqual([]);
    settings.enabled = settings.failure = true;
    setViewing(false);
    const error = [...app.delivered]
      .reverse()
      .find((e) => e.event.type === "error")!;
    app.runtime.pushTaskEvent(task.id, error.event);
    await invoke("queueClear", task.id);
    expect(sent).toEqual([]);
  }
);

it.each([false, true])(
  "子代理独立结果（失败=%s）不发系统结局提醒",
  async (fails) => {
    const { app, task, sent } = await setup({ enableSubagents: true });
    await invoke("send", task.id, "delegate", app.profile.id);
    (await app.hold("delegate")).toolCall("spawn_subagent", {
      task: "child work",
    });
    const child = await app.hold("child work");
    if (fails) child.fail();
    else {
      child.write("child done");
      child.finish();
    }
    const continued = await app.hold("delegate");
    await vi.waitFor(() =>
      expect(
        app.delivered.some((e) => e.event.type === "subagent-report")
      ).toBe(true)
    );
    expect(sent).toEqual([]);
    continued.finish();
    await app.idle(task.id);
    expect(sent.map((n) => n.body)).toEqual(["执行结束"]);
  }
);

it.each([false, true])(
  "Compact（失败=%s）不发普通完成或异常通知",
  async (fails) => {
    const { app, task, sent } = await setup();
    for (const text of ["round2", "round3", "round4"]) {
      await invoke("send", task.id, text, app.profile.id);
      await app.reply(text);
      await app.idle(task.id);
    }
    sent.length = 0;
    const compacting = invoke("compact", task.id, app.profile.id).catch(
      (e: unknown) => e
    );
    const request = await app.holdWhere((_text, body) => body.stream !== true);
    if (fails) request.fail();
    else request.json("compact summary");
    await compacting;
    await app.idle(task.id);
    expect(sent).toEqual([]);
  }
);

it("任务排队的准备失败也立即异常通知，保留首条等待重试", async () => {
  const { app, task, sent } = await setup({ concurrencyLimit: () => 1 });
  const other = await app.newTask("occupying");
  sent.length = 0;
  await invoke("send", other.id, "occupy-seat", app.profile.id);
  await app.hold("occupy-seat");
  await invoke("send", task.id, "queued-task-first", app.profile.id);
  expect(invoke("view", task.id).activity.queued).toBe(true);
  await app.removeProfile();
  invoke("interrupt", other.id);
  await app.idle(other.id);
  await vi.waitFor(() => expect(sent.map((n) => n.body)).toEqual(["异常停止"]));
  expect(invoke("view", task.id).activity.queued).toBe(true);
});
