// E2E（工单 05：改动面板 + git 集成）：真实 Electron 应用走完整 git 链路——
// git repo 工作区（预置基线提交）→ 建任务 → 消息驱动 write_file 产生真实变更
// → 改动面板列出「新增」文件 → 点开 Monaco 双栏 diff → 一键创建任务分支（类型/<slug>）
// → 明确勾选 + 手写消息 → 提交所选 → 验证未选部分暂存保留及 git 落库
// → 再开非 git 工作区任务，断言面板降级提示不报错。
// 运行：pnpm --filter @codexlike/desktop run test:e2e:changes（先全仓 build）。
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import {
  assert,
  closeApp,
  closeRailPanel,
  launchApp,
  openRailPanel,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

/**
 * 场景脚本（mock 分流）：
 * - 流式请求（streamText）：第 1 次 tool_call（write_file，真实写盘）→ 第 2 次流式收尾文本；
 * - 非流式请求（generateText，生成提交消息）：返回 JSON 文本「添加 e2e-change.txt 示例文件」。
 */
async function main() {
  let streamCount = 0;
  let protectedRound;
  let markProtected;
  const protectedReached = new Promise((resolve) => {
    markProtected = resolve;
  });
  const commitRequests = [];
  const { server, port } = await startMockProvider((ctx, { body }) => {
    if (body.includes("提交保护进行中")) {
      protectedRound = ctx;
      ctx.send({ delta: { content: "保持执行" }, finish_reason: null });
      markProtected();
      return;
    }
    if (!body.includes('"stream":true')) {
      // 生成提交消息：非流式 JSON（generateCommitMessage 走一次不发工具的请求）
      commitRequests.push(body);
      ctx.respondJson({
        id: "chatcmpl-commit",
        object: "chat.completion",
        created: 0,
        model: "mock-model",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "添加 e2e-change.txt 示例文件",
            },
            finish_reason: "stop",
          },
        ],
      });
      return;
    }
    streamCount += 1;
    if (streamCount === 1) {
      ctx.toolCallRound("call-changes-e2e", "write_file", {
        path: "e2e-change.txt",
        content: "改动面板 E2E 内容",
      });
      return;
    }
    ctx.textRound("文件已创建。");
  });
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-changes-"));
  const repo = join(homeDir, "workspace");
  const plain = join(homeDir, "plain-workspace");
  let app;
  try {
    // git repo fixture：基线提交 + 本地身份（commit 需要）
    mkdirSync(repo);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.email", "e2e@codexlike.local");
    git(repo, "config", "user.name", "CodexLike E2E");
    writeFileSync(join(repo, "README.md"), "# 基线\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "基线提交");
    writeFileSync(join(repo, "README.md"), "# staged other\n");
    git(repo, "add", "README.md");
    writeFileSync(join(repo, "README.md"), "# working other\n");
    mkdirSync(plain);

    // 1) 启动 → 配置 Profile → 建任务 → 消息驱动 write_file（真实写盘）
    const first = await launchApp({ homeDir });
    app = first.app;
    let window = first.window;
    await window.getByTestId("settings-open").click();
    await window.getByTestId("profile-create").click();
    const profileForm = window.locator("form");
    await profileForm.getByLabel("名称").fill("Mock");
    await profileForm.getByLabel("baseURL").fill(`http://127.0.0.1:${port}/v1`);
    await profileForm.getByLabel("API Key").fill("sk-e2e");
    await profileForm.getByLabel("模型 1").fill("mock-model");
    // 设置页有两个「保存」按钮（Profile 表单与搜索源区，工单 10），限定在表单内点击
    await window
      .locator("form")
      .getByRole("button", { name: /保存|创建/ })
      .click();
    await window.getByText("Mock").first().waitFor();
    await window.getByTestId("settings-back").click();

    await prepareDraft(window, { approvalMode: "assist" });
    const railToggle = window.getByTestId("resources-toggle");
    await railToggle.click();
    const picker = window.getByTestId("titlebar-rail-picker");
    await picker.waitFor();
    assert(
      (await picker.getByRole("button").count()) === 3,
      "草稿期只提供三个右栏面板"
    );
    assert(
      (await window.getByTestId("rail-panel").count()) === 0,
      "选择面板前右栏保持收起"
    );
    await window.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    assert(
      (await window.getByTestId("process-pill-changes").count()) === 0,
      "草稿期没有改动胶囊"
    );

    await window.getByTestId("composer-input").fill("创建 e2e-change.txt");
    await window.getByTestId("composer-send").click();
    await window
      .getByTestId("message-assistant")
      .getByText("文件已创建。")
      .waitFor({ timeout: 20_000 });
    assert(existsSync(join(repo, "e2e-change.txt")), "write_file 未真实落盘");
    console.log("[e2e] 任务产生真实文件变更");

    // 2) 改动胶囊展开文件清单，点文件后直接打开对应 diff。
    await window.getByTestId("process-pill-changes").click();
    assert(
      (await window.getByTestId("rail-panel").count()) === 0,
      "展开改动胶囊时右栏仍收起"
    );
    await window
      .getByTestId("process-pill-change-file")
      .filter({ hasText: "e2e-change.txt" })
      .click();
    const panel = window.getByTestId("changes-panel");
    await panel.waitFor({ timeout: 10_000 });
    const fileItem = panel
      .getByTestId("changes-file-item")
      .filter({ hasText: "e2e-change.txt" });
    await fileItem.waitFor({ timeout: 10_000 });
    assert(
      (await fileItem.textContent()).includes("新增"),
      "变更文件未显示「新增」标识"
    );
    assert(
      (await panel.getByTestId("changes-branch").textContent()) === "main",
      "未显示当前分支 main"
    );
    console.log("[e2e] 改动面板：变更文件列表 + 类型标识 + 当前分支");

    // 3) Monaco 双栏 diff（原侧空、新侧有内容）
    await panel.getByTestId("changes-diff-path").waitFor({ timeout: 10_000 });
    // monaco 为懒加载 chunk；DiffEditor 的原/新两个编辑器分别渲染出行内容区
    await panel
      .locator(".editor.original .view-lines")
      .first()
      .waitFor({ timeout: 30_000 });
    await panel
      .locator(".editor.modified .view-lines")
      .first()
      .waitFor({ timeout: 30_000 });
    console.log("[e2e] Monaco 双栏 diff 渲染（原/新两侧）");

    // 已选路径不变时刷新也必须重读内容，不能只更新文件清单（F23）。
    writeFileSync(join(repo, "e2e-change.txt"), "同路径刷新后的新版本");
    await panel.getByTestId("changes-refresh").click();
    await panel
      .locator(".editor.modified .view-lines")
      .filter({ hasText: "同路径刷新后的新版本" })
      .first()
      .waitFor({ timeout: 10_000 });
    console.log("[e2e] 同路径刷新获取新的 diff 内容");

    // 4) 一键创建任务分支（类型/<slug>）→ 成功反馈
    await panel.getByTestId("changes-create-branch").click();
    await panel
      .getByTestId("changes-branch-feedback")
      .waitFor({ timeout: 10_000 });
    const branchFeedback = await panel
      .getByTestId("changes-branch-feedback")
      .textContent();
    assert(
      branchFeedback.includes("已创建并切换到分支"),
      `分支反馈异常：${branchFeedback}`
    );
    // 等面板刷新后徽标真正切到新分支（refresh 异步完成前仍是旧值）
    await panel
      .getByTestId("changes-branch")
      .filter({ hasText: /^feature\// })
      .waitFor({ timeout: 10_000 });
    const branchShown = await panel.getByTestId("changes-branch").textContent();
    console.log(`[e2e] 一键创建分支：${branchShown}`);

    // 5) 仅使用所选 diff 生成，然后核对范围变化与手写提交。
    assert(
      await panel.getByTestId("changes-commit").isDisabled(),
      "空选择必须禁用提交"
    );
    assert(
      await panel.getByTestId("changes-generate-message").isDisabled(),
      "空选择必须禁用消息生成"
    );
    await panel
      .getByRole("checkbox", { name: "提交 e2e-change.txt", exact: true })
      .check();
    assert(
      (await panel.getByTestId("changes-commit").textContent()).includes(
        "提交已选 1 个文件"
      ),
      "提交计数错误"
    );
    const messageBox = panel.getByTestId("changes-commit-message");
    await panel.getByTestId("changes-generate-message").click();
    await window.waitForFunction(
      () =>
        document.querySelector('[data-testid="changes-commit-message"]')
          ?.value === "添加 e2e-change.txt 示例文件"
    );
    assert(commitRequests.length === 1, "生成应只调用一次模型");
    assert(commitRequests[0].includes("e2e-change.txt"), "所选 diff 缺失");
    assert(
      !commitRequests[0].includes("README.md") &&
        !commitRequests[0].includes("working other") &&
        !commitRequests[0].includes("staged other"),
      "未选 diff 不得进入模型输入"
    );
    await messageBox.fill("添加 e2e-change.txt 示例文件（人工修订）");
    console.log("[e2e] 所选 diff 生成，仅输入选中文件内容");
    // Content invalidation is local; new files never expand the selection.
    await panel
      .getByRole("checkbox", { name: "提交 README.md", exact: true })
      .check();
    writeFileSync(join(repo, "e2e-change.txt"), "reviewed content changed");
    writeFileSync(join(repo, "fresh.txt"), "new unselected file");
    await panel.getByTestId("changes-refresh").click();
    await panel.getByTestId("changes-selection-feedback").waitFor();
    assert(
      !(await panel
        .getByRole("checkbox", { name: "提交 e2e-change.txt", exact: true })
        .isChecked()),
      "changed content must be deselected"
    );
    assert(
      await panel
        .getByRole("checkbox", { name: "提交 README.md", exact: true })
        .isChecked(),
      "unchanged selection must survive"
    );
    assert(
      !(await panel
        .getByRole("checkbox", { name: "提交 fresh.txt", exact: true })
        .isChecked()),
      "new file must stay unselected"
    );
    assert(
      (await messageBox.inputValue()).includes("人工修订"),
      "draft must survive invalidation"
    );
    await panel.getByTestId("changes-draft-review").waitFor();
    rmSync(join(repo, "fresh.txt"));
    git(repo, "switch", "-c", "freshness-check");
    await panel.getByTestId("changes-refresh").click();
    await panel
      .getByTestId("changes-branch")
      .filter({ hasText: "freshness-check" })
      .waitFor();
    assert(
      !(await panel
        .getByRole("checkbox", { name: "提交 README.md", exact: true })
        .isChecked()),
      "branch change must clear selection"
    );
    await panel
      .getByRole("checkbox", { name: "提交 e2e-change.txt", exact: true })
      .check();
    // Filling an unchanged value is not an edit: explicitly revise the retained draft.
    await messageBox.fill("");
    await messageBox.fill("添加 e2e-change.txt 示例文件（人工修订）");
    await panel
      .getByTestId("changes-draft-review")
      .waitFor({ state: "detached" });
    console.log("[e2e] 内容/分支复核局部失效与清空选择，草稿保留并编辑确认");

    // 同树另一子目录任务运行时，界面原因与直接宿主拒绝必须一致。
    const child = join(repo, "child");
    mkdirSync(child);
    const protectedTask = await window.evaluate(async (workspacePath) => {
      const profile = (await window.codexlike.providerProfiles.list())[0];
      return window.codexlike.tasks.start({
        requestId: "changes-protected",
        projectId: null,
        workspacePath,
        text: "提交保护进行中",
        providerProfileId: profile.id,
      });
    }, child);
    await protectedReached;
    await panel.getByTestId("changes-refresh").click();
    await panel
      .getByText(
        "同一 Git 工作树有任务正在执行或等待用户回应，请等待任务结束",
        { exact: true }
      )
      .waitFor();
    assert(
      await panel.getByTestId("changes-commit").isDisabled(),
      "同树执行时必须禁用提交"
    );
    assert(
      await panel
        .getByRole("checkbox", { name: "提交 e2e-change.txt", exact: true })
        .isEnabled(),
      "执行保护仍可勾选"
    );
    const blocked = await window.evaluate(async (excludedId) => {
      const task = (await window.codexlike.tasks.list()).find(
        (item) => item.id !== excludedId
      );
      const status = await window.codexlike.git.status(task.id);
      try {
        await window.codexlike.git.commit(
          task.id,
          "blocked",
          ["e2e-change.txt"],
          status.checkToken
        );
      } catch (error) {
        return String(error);
      }
      return "unexpected success";
    }, protectedTask.id);
    assert(blocked.includes("正在执行"), `直接IPC穿透保护：${blocked}`);
    protectedRound.finishWith("stop");
    await window.waitForFunction(
      async (id) => !(await window.codexlike.tasks.execution(id)).running,
      protectedTask.id
    );
    await panel.getByTestId("changes-refresh").click();
    await panel
      .getByText(
        "同一 Git 工作树有任务正在执行或等待用户回应，请等待任务结束",
        { exact: true }
      )
      .waitFor({ state: "detached" });
    // A live user terminal is independent of task execution admission.
    const terminal = await window.evaluate(async (excludedId) => {
      const task = (await window.codexlike.tasks.list()).find(
        (item) => item.id !== excludedId
      );
      return window.codexlike.terminals.create({ taskId: task.id });
    }, protectedTask.id);
    assert(terminal.ok, `创建存活终端失败：${JSON.stringify(terminal)}`);
    await panel.getByTestId("changes-refresh").click();
    // Refresh temporarily removes the trusted check token; await its completion.
    await window.waitForFunction(() => {
      const button = document.querySelector('[data-testid="changes-commit"]');
      return button && !button.disabled;
    });
    assert(
      await panel.getByTestId("changes-commit").isEnabled(),
      "仅终端存活不能阻止提交"
    );
    await panel.getByTestId("changes-commit").click();
    await panel
      .getByTestId("changes-commit-feedback")
      .waitFor({ timeout: 10_000 });
    assert(
      (
        await panel.getByTestId("changes-commit-feedback").textContent()
      ).includes("已提交"),
      "提交反馈异常"
    );
    await fileItem.waitFor({ state: "detached", timeout: 10_000 });
    const commitSubject = git(repo, "log", "-1", "--pretty=%s").trim();
    assert(
      (
        await window.evaluate(
          (id) => window.codexlike.terminals.session(id),
          terminal.sessionId
        )
      )?.status === "running",
      "提交不能终止存活终端"
    );
    await window.evaluate(
      (id) => window.codexlike.terminals.kill(id),
      terminal.sessionId
    );
    assert(
      commitSubject === "添加 e2e-change.txt 示例文件（人工修订）",
      `git 落库的提交消息异常：${commitSubject}`
    );
    assert(
      git(repo, "show", "HEAD:README.md") === "# 基线\n",
      "未选暂存不得进入提交"
    );
    assert(
      git(repo, "show", ":README.md") === "# staged other\n",
      "未选暂存必须保留"
    );
    assert(
      readFileSync(join(repo, "README.md"), "utf8") === "# working other\n",
      "未选磁盘必须保留"
    );
    git(repo, "restore", "--staged", "--worktree", "README.md");
    await panel.getByTestId("changes-refresh").click();
    const dirty = git(repo, "status", "--porcelain").trim();
    assert(dirty === "", `提交后工作区仍有残留变更：${dirty}`);
    console.log(
      "[e2e] 提交所选：手写消息 → 明确勾选 → 提交 → 未选暂存保留，git 侧验证通过"
    );

    await window
      .getByTestId("process-pill-changes")
      .waitFor({ state: "hidden" });

    await closeRailPanel(window);
    const externalPath = join(repo, "e2e-external.txt");
    writeFileSync(externalPath, "外部编辑");
    const changesPill = window.getByTestId("process-pill-changes");
    await changesPill.waitFor({ timeout: 12_000 });
    assert(
      (await window.getByTestId("rail-panel").count()) === 0,
      "外部编辑不打开右栏"
    );
    rmSync(externalPath);
    await changesPill.waitFor({ state: "hidden", timeout: 12_000 });

    // A renderer/app restart must discard runtime selection memory.
    writeFileSync(externalPath, "selected before restart");
    await openRailPanel(window);
    await window.getByTestId("changes-refresh").click();
    await window
      .getByTestId("changes-panel")
      .getByRole("checkbox", { name: "提交 e2e-external.txt", exact: true })
      .check();
    await closeApp(app);
    const restarted = await launchApp({ homeDir });
    app = restarted.app;
    window = restarted.window;
    await openRailPanel(window);
    await window
      .getByTestId("changes-panel")
      .getByRole("checkbox", { name: "提交 e2e-external.txt", exact: true })
      .waitFor();
    assert(
      !(await window
        .getByTestId("changes-panel")
        .getByRole("checkbox", { name: "提交 e2e-external.txt", exact: true })
        .isChecked()),
      "restart must clear selections"
    );
    console.log("[e2e] 重启后选择为空");

    // 6) 非 git 工作区：降级提示、不报错
    await closeApp(app);
    const homeSecond = homeDir; // 复用同一数据目录：Profile 已配置
    const second = await launchApp({
      homeDir: homeSecond,
      workspaceDir: plain,
    });
    app = second.app;
    window = second.window;
    await prepareDraft(window, { approvalMode: "assist" });
    await window.getByTestId("composer-input").fill("检查非 Git 目录");
    await window.getByTestId("composer-send").click();
    await window.getByTestId("message-assistant").waitFor();
    await window.getByTestId("composer-send").waitFor();
    await openRailPanel(window);
    await window.getByTestId("changes-not-git").waitFor({ timeout: 10_000 });
    assert(
      (await window.getByTestId("changes-not-git").textContent()).includes(
        "非 git 工作区"
      ),
      "非 git 工作区提示未出现"
    );
    console.log("[e2e] 非 git 工作区：面板降级提示，不报错");

    await closeApp(app);
    console.log("[e2e] 改动面板 + git 集成 E2E 通过 ✅");
  } catch (error) {
    console.error("[e2e] 改动面板 E2E 失败 ❌", error);
    process.exitCode = 1;
    try {
      await closeApp(app);
    } catch {
      // 已关闭
    }
  } finally {
    server.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
}

await main();
