// ADR 0040 验收：侧栏右键「删除任务…」——确认卡、取消、回落、磁盘保留、
// 归档任务可删除、运行中/等待回应任务被宿主拒绝。
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assert,
  closeApp,
  launchApp,
  startMockProvider,
  taskMenu,
} from "./helpers.mjs";

async function main() {
  const root = mkdtempSync(join(tmpdir(), "codexlike-deletion-"));
  const homeDir = join(root, "home");
  const workspaceDir = join(root, "项目");
  mkdirSync(workspaceDir, { recursive: true });
  // 删除是「删记录」：磁盘成果文件必须原样保留（ADR 0010 / 0040）
  const marker = join(workspaceDir, "keep.txt");
  writeFileSync(marker, "永久删除不能清理磁盘成果");

  // 第 3 轮对话回一个交互问答：任务进入等待回应，用来验收活动保护
  const model = await startMockProvider((ctx, { index }) => {
    if (index === 3)
      ctx.toolCallRound("question", "ask_user_question", {
        questions: [
          {
            id: "q",
            header: "任务",
            question: "选择后继续？",
            multiSelect: false,
            options: [{ id: "yes", label: "继续" }],
          },
        ],
      });
    else ctx.textRound("删除验收完成");
  });

  let app;
  try {
    let window;
    ({ app, window } = await launchApp({ homeDir, workspaceDir }));
    await window.getByTestId("add-project").click();
    await window.getByTestId("project-group").waitFor();
    await window.getByTestId("settings-open").click();
    await window.getByTestId("profile-create").click();
    const form = window.locator("form");
    await form.getByLabel("名称").fill("Deletion Mock");
    await form.getByLabel("baseURL").fill(`http://127.0.0.1:${model.port}/v1`);
    await form.getByLabel("API Key").fill("test");
    await form.getByLabel("模型 1").fill("mock-model");
    await form.getByRole("button", { name: /保存|创建/ }).click();
    await window.getByText("Deletion Mock", { exact: true }).waitFor();
    await window.getByTestId("settings-back").click();

    /** interactive=true 的任务会停在交互问答（第 3 轮 mock 脚本），不等助手回复 */
    async function create(title, interactive = false) {
      await window.getByTestId("new-task").click();
      await window.getByTestId("draft-select-workspace").click();
      await window.getByTestId("composer-input").fill(title);
      await window.getByTestId("composer-send").click();
      if (interactive) {
        await window.getByTestId("interaction-panel").waitFor();
        return;
      }
      await window
        .getByTestId("message-assistant")
        .waitFor()
        .catch(async (error) => {
          console.error(
            "[e2e:deletion] 发送未完成，页面文本：",
            (await window.evaluate(() => document.body.innerText)).slice(
              0,
              1200
            )
          );
          throw error;
        });
      await window.getByTestId("composer-send").waitFor();
    }
    const item = (title, archived = false) =>
      window
        .getByTestId(archived ? "archived-task-item" : "task-item")
        .filter({ hasText: title });
    const records = () => window.evaluate(() => window.codexlike.tasks.list());
    const dialog = () => window.getByTestId("task-deletion-dialog");
    async function openDeleteDialog(title, archived = false) {
      await (
        await taskMenu(window, item(title, archived))
      )
        .getByTestId("delete-button")
        .click();
      await dialog().waitFor();
    }
    async function waitTitle(title) {
      await window.waitForFunction(
        (text) =>
          document.querySelector('[data-testid="task-title"]')?.textContent ===
          text,
        title
      );
    }

    await create("待删除任务");
    await create("幸存任务");
    assert((await records()).length === 2, "两个任务已建立");
    await item("待删除任务").click();
    await waitTitle("待删除任务");

    // 取消路径：确认卡带任务标题，取消后记录原样
    await openDeleteDialog("待删除任务");
    assert(
      (await dialog().textContent()).includes("待删除任务"),
      "确认卡显示任务标题"
    );
    assert(
      (await dialog().textContent()).includes("磁盘上的工作区目录"),
      "确认卡说明磁盘文件保留"
    );
    await window.getByTestId("task-deletion-cancel").click();
    await dialog().waitFor({ state: "detached" });
    assert((await records()).length === 2, "取消后任务未被删除");

    // 确认路径：只删目标记录，当前视图回落到下一个未归档任务
    await openDeleteDialog("待删除任务");
    await window.getByTestId("task-deletion-confirm").click();
    await item("待删除任务").waitFor({ state: "detached" });
    const remaining = await records();
    assert(
      remaining.length === 1 && remaining[0].title === "幸存任务",
      `只删除目标任务：${JSON.stringify(remaining.map((row) => row.title))}`
    );
    await waitTitle("幸存任务");
    await window.getByTestId("toast-region").getByText("任务已删除").waitFor();
    assert(existsSync(marker), "磁盘成果文件不随删除清理");

    // 归档任务同样可删除
    // 先归档，再从归档区的右键菜单删除
    await (
      await taskMenu(window, item("幸存任务"))
    )
      .getByTestId("archive-button")
      .click();
    await item("幸存任务").waitFor({ state: "detached" });
    await window.getByTestId("toggle-archived").click();
    await openDeleteDialog("幸存任务", true);
    await window.getByTestId("task-deletion-confirm").click();
    await item("幸存任务", true).waitFor({ state: "detached" });
    assert((await records()).length === 0, "归档任务删除后记录为空");

    // 等待回应的任务被拒绝，且记录保持
    await create("等待回应任务", true);
    await openDeleteDialog("等待回应任务");
    await window.getByTestId("task-deletion-confirm").click();
    const error = window.getByTestId("task-deletion-error");
    await error.waitFor();
    assert(
      (await error.textContent()).includes("请先停止再整理"),
      `拒绝原因透传：${await error.textContent()}`
    );
    await window.getByTestId("task-deletion-cancel").click();
    await dialog().waitFor({ state: "detached" });
    assert((await records()).length === 1, "拒绝删除后任务仍在");
    console.log("[e2e:deletion] 通过");
  } finally {
    if (app) await closeApp(app);
    model.server.close();
    model.server.closeAllConnections();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
