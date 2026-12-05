// E2E 只看正文开关（ADR 0041 二期票 06）：
// 1) 默认关闭：完整过程序列（思考锚点/中间正文/工具轮组/失败卡/最终正文）；
// 2) 设置页开启 → 回到已打开任务：每轮过程收成一行摘要「过程 N 段 · 共 X 秒」，
//    过程内容收起，失败工具卡与最终正文常驻；
// 3) 摘要行是原生按钮：键盘聚焦 + Enter 展开，完整过程序列按原时序回归；
// 4) 关闭开关：恢复票 02/03/05 的现行呈现；
// 5) 重新开启后重启：开关持久化，恢复视图同样只显示摘要（缺打点省略用时）。
// 运行：pnpm test:e2e:final-text-only（先 pnpm build）。
import {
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
  launchApp,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

/** 同一 finish 帧下发多个 tool_call（同一工具轮次 = 一次模型响应的整批调用） */
function multiToolRound(ctx, calls) {
  ctx.send({
    delta: {
      tool_calls: calls.map(([id, name, args], index) => ({
        index,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      })),
    },
    finish_reason: null,
  });
  setTimeout(() => ctx.finishWith("tool_calls"), 20);
}

/** 设置页外观分类：切换只看正文开关并返回工作台 */
async function setFinalTextOnly(window, enabled) {
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-app").click();
  const toggle = window.getByTestId("final-text-only-toggle");
  await toggle.waitFor();
  if ((await toggle.isChecked()) !== enabled) await toggle.click();
  assert(
    (await toggle.isChecked()) === enabled,
    `只看正文应切换为 ${enabled ? "开启" : "关闭"}`
  );
  await window.getByTestId("settings-back").click();
  await window.getByTestId("message-stream").waitFor();
}

async function openFirstTask(window) {
  await window
    .getByTestId("task-item")
    .filter({ hasText: "调研文件" })
    .first()
    .click();
  await window
    .getByTestId("message-assistant")
    .getByText("最终正文。")
    .waitFor({ timeout: 30_000 });
}

async function main() {
  const { server, port, seenBodies } = await startMockProvider(
    (ctx, { index }) => {
      if (index === 1) {
        // 第 1 段思考 → 中间正文 → 同一工具轮次：2 成功 + 1 失败
        ctx.send({
          delta: { reasoning_content: "先规划读哪些文件" },
          finish_reason: null,
        });
        ctx.send({ delta: { content: "先读文件，" }, finish_reason: null });
        multiToolRound(ctx, [
          ["fto-c1", "read_file", { path: "note.txt" }],
          ["fto-c2", "read_file", { path: "note2.txt" }],
          ["fto-c3", "read_file", { path: "missing.txt" }],
        ]);
        return;
      }
      if (index === 2) {
        // 第 2 段思考 → 最终正文
        ctx.send({
          delta: { reasoning_content: "读完了，做个结论" },
          finish_reason: null,
        });
        ctx.textRound("最终正文。");
        return;
      }
      ctx.textRound("收到");
    }
  );
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-final-text-"));
  const workspaceDir = join(homeDir, "workspace");
  mkdirSync(workspaceDir);
  writeFileSync(join(workspaceDir, "note.txt"), "第一个文件内容");
  writeFileSync(join(workspaceDir, "note2.txt"), "第二个文件内容");

  let app;
  try {
    const first = await launchApp({ homeDir });
    app = first.app;
    let window = first.window;

    // 准备：设置页创建 Profile → 新建任务
    await window.getByTestId("settings-open").click();
    await window.getByTestId("profile-create").click();
    const profileForm = window.locator("form");
    await profileForm.getByLabel("名称").fill("Mock");
    await profileForm.getByLabel("baseURL").fill(`http://127.0.0.1:${port}/v1`);
    await profileForm.getByLabel("API Key").fill("sk-e2e");
    await profileForm.getByLabel("模型 1").fill("mock-model");
    await window
      .locator("form")
      .getByRole("button", { name: /保存|创建/ })
      .click();
    await window.getByText("Mock").first().waitFor();
    await window.getByTestId("settings-back").click();
    await prepareDraft(window, { approvalMode: "assist" });

    await window.getByTestId("composer-input").fill("调研文件");
    await window.getByTestId("composer-send").click();
    await window
      .getByTestId("message-assistant")
      .getByText("最终正文。")
      .waitFor({ timeout: 30_000 });
    for (let tick = 0; tick < 100 && seenBodies.length < 2; tick++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(seenBodies.length === 2, `预期 2 个请求，实际 ${seenBodies.length}`);

    // ---- 默认关闭：完整过程序列 ----
    let firstTurn = window.getByTestId("message-turn").first();
    assert(
      (await window.getByTestId("process-summary").count()) === 0,
      "默认关闭时不应渲染过程摘要"
    );
    assert(
      (await firstTurn.getByTestId("thinking-fold").count()) === 1,
      "默认应显示同轮思考聚合锚点"
    );
    assert(
      (await firstTurn.getByTestId("process-text-block").count()) === 1,
      "默认应显示中间正文过程卡"
    );
    assert(
      (await firstTurn.getByTestId("tool-call-group").count()) === 1,
      "默认应显示工具轮次组"
    );
    const failedCard = firstTurn.getByTestId("tool-call-card");
    assert(
      (await failedCard.count()) === 1 &&
        (await failedCard.textContent()).includes("missing.txt"),
      "默认失败工具卡单列可见"
    );
    assert(
      (await window
        .getByTestId("message-assistant")
        .getByText("最终正文。")
        .count()) === 1,
      "最终正文默认直接可见"
    );
    console.log(
      "[e2e] 默认关闭：思考锚点/中间正文/轮组/失败卡/最终正文完整呈现"
    );

    // ---- 开启只看正文：过程收成一行摘要 ----
    await setFinalTextOnly(window, true);
    firstTurn = window.getByTestId("message-turn").first();
    const summary = firstTurn.getByTestId("process-summary");
    await summary.waitFor({ timeout: 20_000 });
    // 2 段思考 + 1 段中间正文 + 轮组内 2 张卡 = 5 段；失败卡/最终正文不计
    assert(
      (await summary.getAttribute("data-count")) === "5",
      `摘要段数应为 5，实际 ${await summary.getAttribute("data-count")}`
    );
    const summaryToggle = summary.getByTestId("process-summary-toggle");
    assert(
      (await summaryToggle.evaluate((element) => element.tagName)) ===
        "BUTTON" &&
        (await summaryToggle.getAttribute("aria-expanded")) === "false",
      "摘要行应为默认收起的原生按钮"
    );
    assert(
      (await summaryToggle.textContent()).includes("过程 5 段"),
      `摘要文案应含段数，实际 ${await summaryToggle.textContent()}`
    );
    assert(
      (await summary.getByTestId("process-summary-duration").count()) === 1,
      "实时视图有打点时应显示用时"
    );
    assert(
      (await firstTurn.getByTestId("thinking-fold").count()) === 0 &&
        (await firstTurn.getByTestId("process-text-block").count()) === 0 &&
        (await firstTurn.getByTestId("tool-call-group").count()) === 0,
      "开启后过程段全部收起"
    );
    assert(
      (await firstTurn.getByTestId("tool-call-card").count()) === 1 &&
        (await firstTurn.getByTestId("tool-call-card").textContent()).includes(
          "missing.txt"
        ),
      "失败卡不被摘要收起、仍单列可见"
    );
    assert(
      (await window
        .getByTestId("message-assistant")
        .getByText("最终正文。")
        .count()) === 1,
      "最终正文不受开关影响"
    );
    console.log(
      "[e2e] 开启只看正文：每轮过程收成一行摘要，失败卡与最终正文常驻"
    );

    // ---- 键盘展开摘要：完整过程序列按原时序回归 ----
    await summaryToggle.focus();
    await window.keyboard.press("Enter");
    await window.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="process-summary-toggle"]')
          ?.getAttribute("aria-expanded") === "true",
      undefined,
      { timeout: 10_000 }
    );
    assert(
      (await firstTurn.getByTestId("thinking-fold").count()) === 1 &&
        (await firstTurn.getByTestId("process-text-block").count()) === 1 &&
        (await firstTurn.getByTestId("tool-call-group").count()) === 1,
      "键盘展开后完整过程序列回归"
    );
    assert((await summary.count()) === 1, "展开后摘要行保留为可再次收起的组头");
    await summaryToggle.focus();
    await window.keyboard.press("Enter");
    await window.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="process-summary-toggle"]')
          ?.getAttribute("aria-expanded") === "false",
      undefined,
      { timeout: 10_000 }
    );
    assert(
      (await firstTurn.getByTestId("thinking-fold").count()) === 0,
      "再次键盘收起后过程段重新隐藏"
    );
    console.log("[e2e] 摘要行键盘可达：Enter 展开/收起，过程序列按原时序恢复");

    // ---- 关闭开关：恢复现行呈现 ----
    await setFinalTextOnly(window, false);
    firstTurn = window.getByTestId("message-turn").first();
    await firstTurn.getByTestId("thinking-fold").waitFor();
    assert(
      (await window.getByTestId("process-summary").count()) === 0,
      "关闭后摘要行消失"
    );
    assert(
      (await firstTurn.getByTestId("process-text-block").count()) === 1 &&
        (await firstTurn.getByTestId("tool-call-group").count()) === 1,
      "关闭后中间正文卡与工具轮组恢复"
    );
    assert(
      (await firstTurn.getByTestId("tool-call-card").count()) === 1,
      "关闭后失败卡仍单列可见"
    );
    console.log("[e2e] 关闭只看正文：恢复票 02/03/05 现行呈现");

    // ---- 重新开启并重启：持久化 + 恢复视图一致 ----
    await setFinalTextOnly(window, true);
    await window
      .getByTestId("message-turn")
      .first()
      .getByTestId("process-summary")
      .waitFor({ timeout: 20_000 });
    const saved = JSON.parse(
      readFileSync(join(homeDir, "display-settings.json"), "utf8")
    );
    assert(
      saved.finalTextOnly === true,
      `开关应持久化为 {"finalTextOnly":true}，实际 ${JSON.stringify(saved)}`
    );
    await closeApp(app);

    const reopened = await launchApp({ homeDir });
    app = reopened.app;
    window = reopened.window;
    await openFirstTask(window);
    firstTurn = window.getByTestId("message-turn").first();
    const restoredSummary = firstTurn.getByTestId("process-summary");
    await restoredSummary.waitFor({ timeout: 20_000 });
    assert(
      Number(await restoredSummary.getAttribute("data-count")) > 0,
      "重启恢复视图同样显示过程摘要"
    );
    assert(
      (await restoredSummary
        .getByTestId("process-summary-duration")
        .count()) === 0,
      "恢复记录缺结束时刻时摘要省略用时"
    );
    assert(
      (await firstTurn.getByTestId("thinking-fold").count()) === 0 &&
        (await firstTurn.getByTestId("tool-call-group").count()) === 0,
      "重启后过程段仍被摘要收起"
    );
    assert(
      (await firstTurn.getByTestId("tool-call-card").count()) === 1 &&
        (await firstTurn.getByTestId("tool-call-card").textContent()).includes(
          "missing.txt"
        ),
      "重启后失败卡仍常驻可见"
    );
    assert(
      (await window
        .getByTestId("message-assistant")
        .getByText("最终正文。")
        .count()) === 1,
      "重启后最终正文直接可见"
    );
    console.log("[e2e] 重启后开关保持，实时/恢复视图一致（缺打点省略用时）");
    console.log("[e2e] 只看正文开关场景通过 ✅");
    await closeApp(app);
  } catch (error) {
    console.error("[e2e] 只看正文开关场景失败 ❌", error);
    process.exitCode = 1;
    try {
      await closeApp(app);
    } catch {
      // 已关闭
    }
  } finally {
    server.close();
    // Windows 上 Electron 退出后短暂持有 homeDir 句柄（crashpad 等）；
    // 清理失败不掩盖 try 内的原始错误，尽力删即可（同 theme.mjs 先例）。
    try {
      rmSync(homeDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    } catch {
      console.warn(`[e2e] 临时目录清理失败（不影响结果）：${homeDir}`);
    }
  }
}

await main();
