// 计划模式入口验收：真实选择器、/plan、问答续跑、模式快照与重启恢复。
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assert,
  closeApp,
  createMockProfile,
  launchApp,
  prepareDraft,
  selectComposerOption,
  startMockProvider,
} from "./helpers.mjs";

const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-plan-mode-"));
mkdirSync(join(homeDir, "workspace"));
const { server, port, seenBodies } = await startMockProvider((ctx) => {
  if (seenBodies.length === 1)
    return ctx.toolCallRound("clarify-plan", "ask_user_question", {
      questions: [
        {
          id: "scope",
          header: "范围",
          question: "选择调查范围",
          multiSelect: false,
          options: [
            { id: "local", label: "仅本地" },
            { id: "all", label: "全部" },
          ],
        },
      ],
    });
  return ctx.textRound("调查完成，方案已准备。");
});
let app;
try {
  let launched = await launchApp({ homeDir });
  app = launched.app;
  let window = launched.window;
  await createMockProfile(window, { name: "Mock", port });
  await prepareDraft(window, { approvalMode: "assist" });
  await selectComposerOption(window, "collaboration-mode-select", "plan");
  assert(
    (await window
      .getByTestId("collaboration-mode-select")
      .getAttribute("data-value")) === "plan",
    "新建任务选择计划模式"
  );
  const composer = window.getByTestId("composer-input");
  await composer.fill("先讨论调查方案");
  await composer.press("Enter");
  await window.getByTestId("question-option-local").waitFor({ timeout: 15000 });
  await window.getByTestId("question-option-local").check();
  await window.getByTestId("question-submit").click();
  await window
    .getByTestId("message-assistant")
    .filter({ hasText: "调查完成" })
    .waitFor({ timeout: 15000 });
  await window.getByTestId("composer-send").waitFor();
  const taskId = await window.evaluate(
    async () => (await window.codexlike.tasks.list())[0].id
  );
  let messages = await window.evaluate(
    async (id) => window.codexlike.tasks.messages(id),
    taskId
  );
  assert(
    messages
      .filter((item) => item.kind === "message")
      .every((item) => item.message.collaborationMode === "plan"),
    "用户和助手消息留存计划模式"
  );
  assert(seenBodies[0].includes("proposed_plan"), "模型收到计划指令");
  assert(
    !seenBodies[0].includes("## 工作计划策略"),
    "计划模式没有执行工作计划策略"
  );
  await selectComposerOption(window, "collaboration-mode-select", "default");
  await composer.fill("/plan");
  await composer.press("Enter");
  await window.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="collaboration-mode-select"]')
        ?.getAttribute("data-value") === "plan"
  );
  await composer.fill("/plan");
  await composer.press("Enter");
  assert(
    (await window
      .getByTestId("collaboration-mode-select")
      .getAttribute("data-value")) === "plan",
    "重复 /plan 保持计划模式"
  );
  await closeApp(app);
  launched = await launchApp({ homeDir });
  app = launched.app;
  window = launched.window;
  await window
    .getByTestId("collaboration-mode-select")
    .waitFor({ timeout: 15000 });
  await window.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="collaboration-mode-select"]')
        ?.getAttribute("data-value") === "plan"
  );
  await selectComposerOption(window, "collaboration-mode-select", "default");
  await window.getByTestId("composer-input").fill("开始下一轮");
  await window.getByTestId("composer-input").press("Enter");
  await window.getByTestId("composer-send").waitFor({ timeout: 15000 });
  messages = await window.evaluate(
    async (id) => window.codexlike.tasks.messages(id),
    taskId
  );
  assert(
    messages.filter((item) => item.kind === "message").at(-1).message
      .collaborationMode === "default",
    "显式切回默认模式发送"
  );
  await closeApp(app);
  app = undefined;
  console.log("[e2e] 计划模式入口、问答、模式留存及重启通过");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (app) await closeApp(app).catch(() => {});
  server.close();
  rmSync(homeDir, { recursive: true, force: true });
}
