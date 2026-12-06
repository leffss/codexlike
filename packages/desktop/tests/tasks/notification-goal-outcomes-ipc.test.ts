import { expect, it, vi } from "vitest";
import { setupGoalApp, PASSED, ipcInvoke as invoke } from "./goal-harness";
import {
  createTaskNotifications,
  type SystemNotification,
} from "../../src/notifications/task-notifications";

async function setup(options: Parameters<typeof setupGoalApp>[0] = {}) {
  const sent: SystemNotification[] = [];
  const settings = {
    enabled: true,
    interaction: true,
    completion: true,
    failure: true,
    sound: false,
  };
  const external = { viewing: false, fail: false };
  const navigated: string[] = [];
  const notifications = createTaskNotifications({
    settings: () => settings,
    isViewing: () => external.viewing,
    adapter: {
      send(input) {
        if (external.fail) throw new Error("isolated delivery failure");
        sent.push(input);
        return () => {};
      },
    },
    navigate(id) {
      navigated.push(id);
    },
  });
  const app = await setupGoalApp({ ...options, notifications });
  const task = await app.newTask("goal-notifications");
  sent.length = 0;
  return { app, task, sent, settings, external, navigated };
}

it("目标完成立即提醒，即使输入队列继续；后续普通工作独立提醒", async () => {
  const { app, task, sent } = await setup();
  await invoke("goal-set", task.id, "goal", {
    providerProfileId: app.profile.id,
  });
  const round = await app.hold("goal");
  await invoke("send", task.id, "after-goal", app.profile.id);
  round.finish();
  (await app.nextVerdict()).respond(PASSED);
  const next = await app.hold("after-goal");
  expect(sent.map((n) => n.body)).toEqual(["目标已完成"]);
  next.finish();
  await app.idle(task.id);
  await vi.waitFor(() =>
    expect(sent.map((n) => n.body)).toEqual(["目标已完成", "执行结束"])
  );
});

it.each(["budget", "idle", "unavailable"])(
  "目标%s护栏停止才提醒，中间回合和单次不可用安静",
  async (mode) => {
    const { app, task, sent } = await setup();
    await invoke("goal-set", task.id, "guard-goal", {
      providerProfileId: app.profile.id,
    });
    if (mode === "budget") invoke("goal-set-budget", task.id, 1);
    let round = await app.hold("guard-goal");
    for (let index = 0; index < (mode === "budget" ? 1 : 3); index++) {
      expect(sent).toEqual([]);
      round.finish({ promptTokens: 2, completionTokens: 2 });
      const verdict = await app.nextVerdict();
      expect(sent).toEqual([]);
      if (mode === "unavailable") verdict.fail();
      else
        verdict.respond({
          passed: false,
          reason: "continue",
          nextAction: "work",
        });
      if (index < (mode === "budget" ? 0 : 2))
        round = await app.holdWhere((text) => text.includes("【目标续跑】"));
    }
    await app.idle(task.id);
    expect(sent.map((n) => n.body)).toEqual(["异常停止"]);
  }
);

it("目标续跑准备失败提醒一次，恢复启动失败也提醒", async () => {
  const { app, task, sent } = await setup();
  await invoke("goal-set", task.id, "prepare-goal", {
    providerProfileId: app.profile.id,
  });
  (await app.hold("prepare-goal")).finish();
  const verdict = await app.nextVerdict();
  await app.removeProfile();
  verdict.respond({ passed: false, reason: "remaining", nextAction: "work" });
  await app.idle(task.id);
  expect(sent.map((n) => n.body)).toEqual(["异常停止"]);
  await expect(invoke("goal-resume", task.id)).rejects.toThrow(
    "无法发起下一轮"
  );
  expect(sent.map((n) => n.body)).toEqual(["异常停止", "异常停止"]);
});

it("同一执行失败和关联目标暂停只提醒一次，重复快照不补发", async () => {
  const { app, task, sent } = await setup();
  await invoke("goal-set", task.id, "failing-goal", {
    providerProfileId: app.profile.id,
  });
  (await app.hold("failing-goal")).fail();
  await app.idle(task.id);
  expect(app.goalOf(task.id)?.status).toBe("paused");
  expect(sent.map((n) => n.body)).toEqual(["异常停止"]);
  const event = app.goalEvents(task.id).at(-1)!.event;
  app.runtime.pushTaskEvent(task.id, event);
  expect(sent).toHaveLength(1);
});

it.each(["interrupt", "goal-clear", "shutdown"])(
  "主动%s与迟到判定保持安静",
  async (action) => {
    const { app, task, sent } = await setup();
    await invoke("goal-set", task.id, "cancel-goal", {
      providerProfileId: app.profile.id,
    });
    (await app.hold("cancel-goal")).finish();
    const verdict = await app.nextVerdict();
    if (action === "shutdown") await app.runtime.stopAndDrain();
    else await invoke(action, task.id);
    verdict.respond(PASSED);
    await app.idle(task.id);
    expect(sent).toEqual([]);
  }
);

it("重启恢复不补发历史暂停，新恢复目标完成仍提醒", async () => {
  const { app, task, sent } = await setup();
  await invoke("goal-set", task.id, "restart-goal", {
    providerProfileId: app.profile.id,
  });
  const round = await app.hold("restart-goal");
  invoke("interrupt", task.id);
  round.finish();
  await app.idle(task.id);
  const restarted = app.killAndRestart();
  expect(restarted.goalOf(task.id)?.status).toBe("paused");
  expect(sent).toEqual([]);
  await invoke("goal-resume", task.id);
  (await restarted.holdWhere((text) => text.includes("【目标续跑】"))).finish();
  (await restarted.nextVerdict()).respond(PASSED);
  await restarted.idle(task.id);
  expect(sent.map((n) => n.body)).toEqual(["目标已完成"]);
});

it.each(["enabled", "completion", "viewing", "adapter-failure"])(
  "目标完成遵循%s过滤且恢复后不补发；新目标仍通知",
  async (mode) => {
    const { app, task, sent, settings, external, navigated } = await setup();
    if (mode === "viewing") external.viewing = true;
    else if (mode === "adapter-failure") external.fail = true;
    else settings[mode as "enabled" | "completion"] = false;
    await invoke("goal-set", task.id, "filtered-goal", {
      providerProfileId: app.profile.id,
    });
    (await app.hold("filtered-goal")).finish();
    (await app.nextVerdict()).respond(PASSED);
    await app.idle(task.id);
    expect(app.goalOf(task.id)?.status).toBe("completed");
    expect(sent).toEqual([]);
    settings.enabled = settings.completion = true;
    external.viewing = external.fail = false;
    app.runtime.pushTaskEvent(task.id, app.goalEvents(task.id).at(-1)!.event);
    expect(sent).toEqual([]);
    await invoke("goal-clear", task.id);
    await invoke("goal-set", task.id, "new-goal", {
      providerProfileId: app.profile.id,
    });
    (await app.hold("new-goal")).finish();
    (await app.nextVerdict()).respond(PASSED);
    await app.idle(task.id);
    expect(
      sent.map(({ title, body, silent }) => ({ title, body, silent }))
    ).toEqual([{ title: task.title, body: "目标已完成", silent: true }]);
    sent[0]!.click();
    expect(navigated).toEqual([task.id]);
    expect(app.goalOf(task.id)?.status).toBe("completed");
  }
);

it("完成判定准备时系统凭据解密失败导致目标停止，立即提醒异常", async () => {
  let unavailable = false;
  const { app, task, sent } = await setup({
    safeStorage: {
      isEncryptionAvailable: async () => true,
      encryptString: async (text) => Buffer.from(text),
      decryptString: async (bytes) => {
        if (unavailable)
          throw new Error("isolated credential service unavailable");
        return bytes.toString();
      },
    },
  });
  await invoke("goal-set", task.id, "credential-goal", {
    providerProfileId: app.profile.id,
  });
  const round = await app.hold("credential-goal");
  unavailable = true;
  round.finish();
  await app.idle(task.id);
  expect(app.goalOf(task.id)?.status).toBe("paused");
  expect(sent.map((n) => n.body)).toEqual(["异常停止"]);
});
