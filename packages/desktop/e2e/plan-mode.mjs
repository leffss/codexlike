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
  if (seenBodies.length === 2) {
    ctx.send({
      delta: { content: "调查完成。\n```xml\n<proposed_plan>\n代码示例\n" },
      finish_reason: null,
    });
    ctx.send({
      delta: { reasoning_content: "核对代码示例与实际方案的区别" },
      finish_reason: null,
    });
    ctx.send({
      delta: { content: "</proposed_plan>\n```\n<proposed_" },
      finish_reason: null,
    });
    ctx.send({
      delta: { content: "plan>\n# 方案初稿\n" },
      finish_reason: null,
    });
    ctx.send({
      delta: { reasoning_content: "补齐方案验证步骤" },
      finish_reason: null,
    });
    return ctx.textChunksRound(["- 验证初稿\n", "</proposed_plan>"], 100);
  }
  if (seenBodies.length === 3)
    return ctx.textChunksRound(
      ["<proposed_plan>\n# 修订方案\n- 运行修订测试\n", "</proposed_plan>"],
      500
    );
  return ctx.textRound("已按修订方案实施。");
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
  await window
    .getByTestId("proposed-plan")
    .filter({ hasText: "方案初稿" })
    .waitFor();
  assert(
    (await window
      .getByTestId("proposed-plan")
      .filter({ hasText: "代码示例" })
      .count()) === 0,
    "跨过程段的代码围栏中的标签不是方案"
  );
  await window
    .getByTestId("proposed-plan")
    .filter({ hasText: "验证初稿" })
    .waitFor();
  assert(
    (await window.getByTestId("implement-plan").count()) === 1,
    "跨过程段的完整方案在重启前即可实施"
  );
  await composer.fill("修订方案");
  await composer.press("Enter");
  await window
    .getByTestId("proposed-plan")
    .filter({ hasText: "修订方案" })
    .waitFor();
  assert(
    (await window.getByTestId("implement-plan").count()) === 0,
    "修订流尚未完成时不能实施历史方案"
  );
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
  assert(
    (await window.getByTestId("proposed-plan").count()) === 2,
    "重启恢复新旧方案"
  );
  const implement = window.getByTestId("implement-plan");
  assert((await implement.count()) === 1, "仅最新方案可以实施");
  await implement.click({ clickCount: 2 });
  await window.getByTestId("composer-send").waitFor({ timeout: 15000 });
  messages = await window.evaluate(
    async (id) => window.codexlike.tasks.messages(id),
    taskId
  );
  assert(
    messages.filter((item) => item.kind === "message").at(-1).message
      .collaborationMode === "default",
    "实施计划固定默认模式发送"
  );
  assert(seenBodies.length === 4, "双击只启动一次实施");
  const implemented = messages
    .filter((item) => item.kind === "message" && item.message.role === "user")
    .at(-1).message.content;
  assert(
    implemented.includes("运行修订测试") && !implemented.includes("验证初稿"),
    "实施最新审阅方案"
  );
  assert(
    (await window
      .getByTestId("collaboration-mode-select")
      .getAttribute("data-value")) === "default",
    "实施后切回默认模式"
  );
  await closeApp(app);
  app = undefined;
  console.log("[e2e] 计划模式入口、问答、流式方案修订、重启及双击实施通过");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (app) await closeApp(app).catch(() => {});
  server.close();
  rmSync(homeDir, { recursive: true, force: true });
}
