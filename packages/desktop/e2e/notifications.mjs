// Real isolated tasks/events/navigation; only OS delivery is replaced at application assembly.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { launchApp, closeApp, assert, multiToolRound } from "./helpers.mjs";
import { startGoalMockProvider } from "./goal-stub.mjs";
const verdicts = [];
const homeDir = mkdtempSync(join(tmpdir(), "codexlike-notifications-"));
mkdirSync(join(homeDir, "workspace"));
// The close-to-tray path is real; suppress its unrelated first-run OS balloon.
writeFileSync(
  join(homeDir, "tray-settings.json"),
  JSON.stringify({ launchAtLogin: false, residencyHintShown: true })
);
const waiting = new Map();
const questions = [
  {
    id: "direction",
    header: "方向",
    question: "secret question",
    multiSelect: false,
    options: [
      { id: "a", label: "继续" },
      { id: "b", label: "调整" },
    ],
  },
];
const mock = await startGoalMockProvider({
  work(ctx, { body }) {
    const messages = JSON.parse(body).messages;
    if (messages.some((message) => message.role === "tool"))
      return ctx.textRound("回应后继续完成");
    const text = messages
      .filter((message) => message.role === "user")
      .at(-1)?.content;
    if (body.includes("CodexLike 的子代理")) {
      waiting.set("child", ctx);
      return;
    }
    if (text === "建立任务A" || text === "建立任务B" || text === "建立任务C")
      return ctx.textRound("已准备");
    waiting.set(text, ctx);
  },
  verdict(ctx) {
    verdicts.push(ctx);
  },
});
let app;
let window;
async function until(check, message) {
  const end = Date.now() + 15000;
  while (!(await check())) {
    assert(Date.now() < end, message);
    await delay(30);
  }
}
const count = () =>
  app.evaluate(() => globalThis.codexlikeTestNotifications.records.length);
const click = (index) =>
  app.evaluate(
    (_electron, value) => globalThis.codexlikeTestNotifications.click(value),
    index
  );
async function sendTask(id, text) {
  await window.evaluate(
    ({ id, text }) => {
      void window.codexlike.tasks.send(id, text).catch(console.error);
    },
    { id, text }
  );
  await until(() => waiting.has(text), `model receives ${text}`);
  return waiting.get(text);
}
async function answerTask(id) {
  await window.evaluate(async (id) => {
    const pending = await window.codexlike.tasks.pendingInteractions(id);
    for (const { request } of pending) {
      const response =
        request.kind === "approval"
          ? { kind: "approval", decision: "approve" }
          : {
              kind: "questions",
              answers: request.questions.map((question) => ({
                questionId: question.id,
                status: "answered",
                selectedOptionIds: ["a"],
                text: "",
              })),
            };
      await window.codexlike.tasks.respondInteraction(id, request.id, response);
    }
  }, id);
  await until(
    () =>
      window.evaluate(
        async (id) => !(await window.codexlike.tasks.execution(id))?.running,
        id
      ),
    "task becomes idle"
  );
}
try {
  ({ app, window } = await launchApp({ homeDir }));
  window.setDefaultTimeout(15000);
  await window.getByTestId("settings-open").waitFor();
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.notificationE2EPrimary = BrowserWindow.getAllWindows()[0];
  });
  await window.evaluate(async (port) => {
    await window.codexlike.providerProfiles.create({
      name: "Notification Mock",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "isolated",
      models: ["mock"],
    });
  }, mock.port);
  await window.evaluate(() =>
    window.codexlike.notifications.set({ completion: false })
  );
  const tasks = [];
  for (const text of ["建立任务A", "建立任务B"]) {
    tasks.push(
      await window.evaluate(
        (text) =>
          window.codexlike.tasks.start({
            requestId: text,
            projectId: null,
            text,
          }),
        text
      )
    );
  }
  await until(
    () =>
      window.evaluate(async () =>
        (await window.codexlike.tasks.list()).every(
          (task) => !task.activity.running
        )
      ),
    "initial tasks idle"
  );
  const [a, b] = tasks;
  // Observe actual task A in a focused native window.
  await window
    .getByTestId("task-item")
    .filter({ hasText: "建立任务A" })
    .click();
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.show();
    win.focus();
  });
  let ctx = await sendTask(a.id, "foreground");
  ctx.toolCallRound("foreground-question", "ask_user_question", { questions });
  await window.getByTestId("interaction-panel").waitFor();
  assert((await count()) === 0, "focused task suppresses notification");
  await answerTask(a.id);

  // Task B while viewing A: privacy, no focus steal, click navigates to real current interaction.
  ctx = await sendTask(b.id, "other-task");
  ctx.toolCallRound("other-approval", "write_file", {
    path: "notification.txt",
    content: "isolated secret content",
  });
  await until(
    async () => (await count()) === 1,
    "other task sends notification"
  );
  const first = await app.evaluate(() => {
    const { title, body, silent } =
      globalThis.codexlikeTestNotifications.records[0];
    return { title, body, silent };
  });
  assert(
    first.title === b.title &&
      first.body === "需要回应" &&
      first.silent === true,
    "minimal silent notification"
  );
  await click(0);
  await window.getByTestId("interaction-panel").waitFor();
  await until(
    () =>
      window.evaluate(
        async (id) =>
          (await window.codexlike.launchState.get()).workbenchTarget?.taskId ===
          id,
        b.id
      ),
    "click navigates B"
  );
  await window.getByTestId("approval-approve").click();
  await until(
    () =>
      window.evaluate(
        async (id) => !(await window.codexlike.tasks.execution(id))?.running,
        b.id
      ),
    "approved task continues and finishes"
  );

  // Settings unmounts Workspace; pending navigation must survive mounting and retain composer drafts.
  await window.getByTestId("composer-input").fill("保留的任务B草稿");
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-page").waitFor();
  ctx = await sendTask(a.id, "settings");
  ctx.toolCallRound("settings-question", "ask_user_question", { questions });
  await until(
    async () => (await count()) === 2,
    "settings page sends notification"
  );
  await click(1);
  await window.getByTestId("interaction-panel").waitFor();
  await answerTask(a.id);
  await window
    .getByTestId("task-item")
    .filter({ hasText: "建立任务B" })
    .click();
  assert(
    (await window.getByTestId("composer-input").inputValue()) ===
      "保留的任务B草稿",
    "navigation preserves task draft"
  );

  // Native hidden/minimized/blur states are real; sending does not show the window.
  for (const mode of ["hidden", "minimized", "blurred"]) {
    ctx = await sendTask(a.id, mode);
    await app.evaluate(({ BrowserWindow }, mode) => {
      const win = globalThis.notificationE2EPrimary;
      if (mode === "hidden") win.close();
      else if (mode === "minimized") win.minimize();
      else {
        globalThis.notificationE2EOther = new BrowserWindow({
          width: 300,
          height: 200,
        });
        globalThis.notificationE2EOther.focus();
      }
    }, mode);
    if (mode === "blurred")
      await until(
        () =>
          app.evaluate(() => !globalThis.notificationE2EPrimary.isFocused()),
        "primary window loses native focus"
      );
    const before = await count();
    ctx.toolCallRound(`${mode}-question`, "ask_user_question", { questions });
    await until(
      async () => (await count()) === before + 1,
      `${mode} sends notification`
    );
    if (mode === "hidden")
      assert(
        await app.evaluate(
          ({ BrowserWindow }) => !BrowserWindow.getAllWindows()[0].isVisible()
        ),
        "send does not show hidden window"
      );
    await click(before);
    await window.getByTestId("interaction-panel").waitFor();
    assert(
      await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        return win.isVisible() && !win.isMinimized();
      }),
      "click restores window"
    );
    await answerTask(a.id);
    if (mode === "blurred")
      await app.evaluate(() => globalThis.notificationE2EOther.destroy());
  }

  // Parallel main + child waiting is one task waiting period.
  await window.getByTestId("settings-open").click();
  const before = await count();
  ctx = await sendTask(a.id, "parallel");
  multiToolRound(ctx, [
    [
      "spawn-child",
      "spawn_subagent",
      { task: "notification child asks question" },
    ],
    ["main-parallel", "ask_user_question", { questions }],
  ]);
  await until(() => waiting.has("child"), "child model arrives");
  waiting
    .get("child")
    .toolCallRound("child-question", "ask_user_question", { questions });
  await until(
    () =>
      window.evaluate(
        async (id) =>
          (await window.codexlike.tasks.pendingInteractions(id)).length === 2,
        a.id
      ),
    "main and child pending"
  );
  assert((await count()) === before + 1, "parallel waits merge");
  await click(before);
  await window.getByTestId("interaction-panel").waitFor();
  await answerTask(a.id);
  // Repeated click after requests resolve opens current state, never recreates pending interaction.
  await click(before);
  assert(
    (await window.evaluate(
      async (id) =>
        (await window.codexlike.tasks.pendingInteractions(id)).length,
      a.id
    )) === 0,
    "old click does not replay request"
  );

  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-app").click();
  await window.getByTestId("notifications-interaction").click();
  await until(
    async () =>
      !(await window.getByTestId("notifications-interaction").isChecked()),
    "notification preference persisted"
  );
  const disabledCount = await count();
  ctx = await sendTask(a.id, "disabled");
  ctx.toolCallRound("disabled-question", "ask_user_question", { questions });
  await until(
    () =>
      window.evaluate(
        async (id) =>
          (await window.codexlike.tasks.pendingInteractions(id)).length === 1,
        a.id
      ),
    "disabled category still waits normally"
  );
  assert(
    (await count()) === disabledCount,
    "disabled category suppresses notification"
  );
  await window.getByTestId("notifications-interaction").click();
  await until(
    () => window.getByTestId("notifications-interaction").isChecked(),
    "notification preference reenabled"
  );
  assert((await count()) === disabledCount, "reenabling does not replay");
  await answerTask(a.id);
  await window.getByTestId("notifications-sound").click();
  await until(
    () => window.getByTestId("notifications-sound").isChecked(),
    "sound preference saved"
  );
  const withSound = await count();
  ctx = await sendTask(a.id, "sound-enabled");
  ctx.toolCallRound("sound-question", "ask_user_question", { questions });
  await until(
    async () => (await count()) === withSound + 1,
    "sound category sends"
  );
  assert(
    await app.evaluate(
      (_electron, index) =>
        globalThis.codexlikeTestNotifications.records[index].silent === false,
      withSound
    ),
    "sound preference reaches external adapter"
  );
  await answerTask(a.id);
  await app.evaluate(() => {
    globalThis.codexlikeTestNotifications.fail = true;
  });
  ctx = await sendTask(a.id, "adapter-failure");
  ctx.toolCallRound("failure-question", "ask_user_question", { questions });
  await until(
    () =>
      window.evaluate(
        async (id) =>
          (await window.codexlike.tasks.pendingInteractions(id)).length === 1,
        a.id
      ),
    "adapter failure does not block interaction"
  );
  await window
    .locator('[data-settings-section="notifications"]')
    .getByRole("button", { name: "重新读取通知设置" })
    .click();
  await until(
    async () =>
      (
        await window.getByTestId("notifications-diagnostic").textContent()
      ).includes("模拟系统通知发送失败"),
    "send failure visible in notification settings"
  );
  await answerTask(a.id);
  // Ordinary reply outcomes use the same real task/queue/navigation path.
  await app.evaluate(() => {
    globalThis.codexlikeTestNotifications.fail = false;
  });
  const c = await window.evaluate(() =>
    window.codexlike.tasks.start({
      requestId: "queue-outcomes",
      projectId: null,
      text: "建立任务C",
    })
  );
  await until(
    () =>
      window.evaluate(
        async (id) => !(await window.codexlike.tasks.execution(id)).running,
        c.id
      ),
    "C idle"
  );
  await window.evaluate(() =>
    window.codexlike.notifications.set({ completion: true, sound: false })
  );
  const queueCount = await count();
  ctx = await sendTask(c.id, "queue-first");
  for (const text of ["queue-second", "queue-third"]) {
    await window.evaluate(
      ({ id, text }) => window.codexlike.tasks.send(id, text),
      { id: c.id, text }
    );
  }
  ctx.textRound("first result");
  await until(() => waiting.has("queue-second"), "second queue reply starts");
  assert(
    (await count()) === queueCount,
    "no notification between first and second"
  );
  waiting.get("queue-second").textRound("second result");
  await until(() => waiting.has("queue-third"), "third queue reply starts");
  assert(
    (await count()) === queueCount,
    "no notification between second and third"
  );
  waiting.get("queue-third").textRound("third result");
  await until(
    async () => (await count()) === queueCount + 1,
    "queue ends with exactly one notification"
  );
  assert(
    await app.evaluate(
      (_electron, index) =>
        globalThis.codexlikeTestNotifications.records[index].body ===
        "执行结束",
      queueCount
    ),
    "ordinary completion type"
  );
  await click(queueCount);
  await until(
    () =>
      window.evaluate(
        async (id) =>
          (await window.codexlike.launchState.get()).workbenchTarget?.taskId ===
          id,
        c.id
      ),
    "completion click opens real task C"
  );
  await window.getByTestId("composer-input").waitFor();
  await window.getByTestId("settings-open").click();
  const failureCount = await count();
  ctx = await sendTask(c.id, "failing-execution");
  await window.evaluate(
    ({ id }) => window.codexlike.tasks.send(id, "after-failure"),
    { id: c.id }
  );
  ctx.res.writeHead(401, { "content-type": "application/json" });
  ctx.res.end(JSON.stringify({ error: { message: "isolated model failure" } }));
  await until(
    () => waiting.has("after-failure"),
    "queue continues after failed reply"
  );
  assert(
    (await count()) === failureCount + 1,
    "failure not held until queue empty"
  );
  assert(
    await app.evaluate(
      (_electron, index) =>
        globalThis.codexlikeTestNotifications.records[index].body ===
        "异常停止",
      failureCount
    ),
    "failure category"
  );
  await click(failureCount);
  await window.getByTestId("composer-input").waitFor();
  await window.evaluate((id) => window.codexlike.tasks.interrupt(id), c.id);
  waiting.get("after-failure").textRound("late done after user Stop");
  await until(
    () =>
      window.evaluate(
        async (id) => !(await window.codexlike.tasks.execution(id)).running,
        c.id
      ),
    "Stop drains"
  );
  assert((await count()) === failureCount + 1, "Stop does not notify");
  // Goal outcomes: intermediate rounds stay silent; final success survives queue handoff.
  await window.getByTestId("settings-open").click();
  const goalCount = await count();
  await window.evaluate(
    (id) => window.codexlike.tasks.goalSet(id, "notification-goal"),
    c.id
  );
  await until(() => waiting.has("notification-goal"), "goal starts");
  await window.evaluate(
    (id) => window.codexlike.tasks.send(id, "goal-followup"),
    c.id
  );
  waiting.get("notification-goal").textRound("intermediate work");
  await until(() => verdicts.length === 1, "first verdict waiting");
  assert(
    (await count()) === goalCount,
    "verification does not notify completion"
  );
  verdicts.shift().verdictRound({
    passed: false,
    reason: "more work",
    nextAction: "continue",
  });
  const continuation = () =>
    [...waiting.keys()].find((text) => text.includes("【目标续跑】"));
  await until(() => !!continuation(), "goal continues");
  assert(
    (await count()) === goalCount,
    "continuation does not notify completion"
  );
  waiting.get(continuation()).textRound("goal achieved");
  await until(() => verdicts.length === 1, "final verdict waiting");
  verdicts
    .shift()
    .verdictRound({ passed: true, reason: "done", nextAction: "" });
  await until(
    () => waiting.has("goal-followup"),
    "queue follows completed goal"
  );
  assert(
    (await count()) === goalCount + 1,
    "goal completion sent before followup ends"
  );
  assert(
    await app.evaluate(
      (_electron, index) =>
        globalThis.codexlikeTestNotifications.records[index].body ===
        "目标已完成",
      goalCount
    ),
    "goal completion type"
  );
  waiting.get("goal-followup").textRound("ordinary followup done");
  await until(
    async () => (await count()) === goalCount + 2,
    "followup completion is independent"
  );
  await window.evaluate((id) => window.codexlike.tasks.goalClear(id), c.id);
  await window.evaluate(
    (id) => window.codexlike.tasks.goalSet(id, "budget-notification-goal"),
    c.id
  );
  await until(
    () => waiting.has("budget-notification-goal"),
    "budget goal starts"
  );
  await window.evaluate(
    (id) => window.codexlike.tasks.goalSetBudget(id, 1),
    c.id
  );
  const guardCount = await count();
  waiting
    .get("budget-notification-goal")
    .textRound("work", { promptTokens: 2, completionTokens: 2 });
  await until(() => verdicts.length === 1, "budget verdict waiting");
  verdicts.shift().verdictRound({
    passed: false,
    reason: "remaining",
    nextAction: "continue",
  });
  await until(
    async () => (await count()) === guardCount + 1,
    "guard stop immediately notifies"
  );
  await click(guardCount);
  await window
    .getByTestId("goal-progress-status")
    .filter({ hasText: "预算受限" })
    .waitFor();
  assert(
    await window.evaluate(
      async (id) =>
        (await window.codexlike.tasks.view(id)).goal.status ===
        "budget-limited",
      c.id
    ),
    "notification click does not resume goal"
  );
  assert(verdicts.length === 0, "click did not request another verification");
  // Opening an old notification uses current archive/deletion state, even when
  // the mounted sidebar still holds metadata from before the management IPC.
  await window.evaluate((id) => window.codexlike.tasks.archive(id, true), a.id);
  await click(1);
  await until(
    async () =>
      (
        await window.getByTestId("composer-input").getAttribute("placeholder")
      )?.includes("已归档"),
    "archived notification opens read-only history"
  );
  assert(
    await window.evaluate(
      async (id) =>
        !!(await window.codexlike.tasks.list()).find((item) => item.id === id)
          ?.archivedAt,
      a.id
    ),
    "click did not restore archived task"
  );
  await window.evaluate((id) => window.codexlike.tasks.remove(id, true), a.id);
  await click(1);
  await window.getByText("任务已删除", { exact: true }).first().waitFor();
  assert(
    await window.evaluate(
      async (id) => (await window.codexlike.tasks.view(id)) === null,
      a.id
    ),
    "deleted notification does not recreate task"
  );

  // Real new process, same isolated SQLite and preferences. Historical goal and
  // execution outcomes plus a crash-left pending interaction never replay.
  await window.evaluate(() =>
    window.codexlike.notifications.set({ sound: true, failure: false })
  );
  ctx = await sendTask(b.id, "restart-pending");
  await window.getByTestId("settings-open").click();
  ctx.toolCallRound("restart-question", "ask_user_question", { questions });
  await until(
    () =>
      window.evaluate(
        async (id) =>
          (await window.codexlike.tasks.pendingInteractions(id)).length === 1,
        b.id
      ),
    "pending interaction persisted before restart"
  );
  const stopped = new Promise((resolve) => app.process().once("exit", resolve));
  if (process.platform === "win32")
    await new Promise((resolve) =>
      execFile(
        "taskkill",
        ["/PID", String(app.process().pid), "/T", "/F"],
        resolve
      )
    );
  else app.process().kill("SIGKILL");
  await stopped;
  ({ app, window } = await launchApp({ homeDir }));
  await window.getByTestId("settings-page").waitFor();
  assert(
    (await count()) === 0,
    "startup does not notify restored history or cancelled interaction"
  );
  assert(
    await window.evaluate(
      async (id) =>
        (await window.codexlike.tasks.pendingInteractions(id)).length === 0,
      b.id
    ),
    "restart cancels old interaction"
  );
  assert(
    await window.evaluate(
      async () => (await window.codexlike.notifications.get()).settings.sound
    ),
    "sound preference survives process restart"
  );
  ctx = await sendTask(b.id, "new-after-restart");
  ctx.textRound("new result");
  await until(
    async () => (await count()) === 1,
    "new event after restart still notifies"
  );
  console.log(
    "notification E2E passed: goal final/queue/guard/click, foreground, other task, settings, hidden/minimized/blurred, main+child merge, old click, preference, queue completion, execution failure, Stop"
  );
} catch (error) {
  console.error("[notifications] scenario failed", error);
  throw error;
} finally {
  if (app) await closeApp(app);
  mock.server.closeAllConnections();
  await new Promise((resolve) => mock.server.close(resolve));
  rmSync(homeDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 500,
  });
}
