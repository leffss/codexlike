// E2E（ADR 0047，票 01）：非破坏性压缩检查点与手动 /compact [重点保留说明] 全栈验收。
// 路径：建 Profile（本地 mock，stream 分流：对话走 SSE、压缩走 JSON）→ 建任务 A（4 轮对话）+ 任务 B
// → 挂起 /compact 后切任务并点击停止（断言零假助手消息、零检查点、原 4 轮完整保留）
// → 命令菜单核对 /compact 提示 → 执行 /compact <重点保留说明> → 压缩期间提交普通消息入队
// → 放行压缩，断言检查点卡内联渲染、上方 4 轮原样保留、排队消息自动发出且真实请求体
//    = 检查点摘要 + 保留轮次 + 排队消息（不含已归纳第 1 轮）
// → 展开检查点卡核对重点保留标签与四栏摘要 → /status 核对已压缩与前后 token 变化
// → 侧栏任务搜索仍能命中检查点之前的第 1 轮独家线索
// → 挂起二次 /compact 触发退出屏障（取消保留 / 确认排空退出）→ 重启应用验证检查点与全部原始轮次零重放恢复。
// 运行：pnpm --filter @codexlike/desktop run test:e2e:compact（先全仓 pnpm build）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import {
  createProfileInSettings,
  assert,
  closeApp,
  launchApp,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

const SUMMARY_MARKER = "E2E压缩摘要标记ABC";
const SEARCH_CLUE = "登录401独家线索";
const FOCUS_TEXT = "重点保留登录401排查结论";
const FIRST_QUESTION = `第1轮问题（${SEARCH_CLUE}）。请先在无登录状态复现个人信息页报错，记录初始请求、返回状态码、完整错误文本和预期页面。补充背景：${"请完整核对鉴权中间件、令牌刷新时序、缓存头、跨域配置与错误重试日志。".repeat(8)}`;
const SUMMARY_MARKDOWN = [
  "## 目标与用户约束",
  `- ${SUMMARY_MARKER}`,
  "",
  "## 已完成工作与关键产物",
  "- 复现无登录状态 401 报错",
  "",
  "## 关键决策与已排除路径",
  "- 排除静态路由错误",
  "",
  "## 未决事项与下一步",
  "- 验证 token 刷新流程",
].join("\n");

/** 发送一条普通消息并等回复完成（assistant 消息数增至 target） */
async function sendAndAwait(window, composer, text, targetAssistantCount) {
  await composer.fill(text);
  await composer.press("Enter");
  await window.waitForFunction(
    (target) =>
      document.querySelectorAll('[data-testid="message-assistant"]').length >=
      target,
    targetAssistantCount,
    { timeout: 20_000 }
  );
}

/**
 * 场景脚本（mock 分流）：
 * - 对话（stream:true）→ SSE 回复「收到。」；
 * - 压缩（非流式）→ JSON 返回四栏结构化摘要。
 * 全部请求体由骨架记录（seenBodies，注入上下文的真实证据）。
 */
async function main() {
  let holdCompact = true;
  let heldSummary;
  let firstRoundToolSent = false;
  const finishSummary = (ctx) =>
    ctx.respondJson({
      id: "chatcmpl-e2e-compact",
      object: "chat.completion",
      created: 0,
      model: "mock-model",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: SUMMARY_MARKDOWN },
          finish_reason: "stop",
        },
      ],
    });
  const { server, port, seenBodies } = await startMockProvider(
    (ctx, { body }) => {
      const isStream =
        body.includes('"stream":true') || body.includes('"stream": true');
      if (isStream) {
        if (!firstRoundToolSent && body.includes(SEARCH_CLUE)) {
          firstRoundToolSent = true;
          ctx.toolCallRound("call-clue-1", "read_file", { path: "clue.txt" });
          return;
        }
        ctx.textRound("收到。");
        return;
      }
      if (holdCompact) heldSummary = () => finishSummary(ctx);
      else finishSummary(ctx);
    }
  );
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-compact-"));
  const workspaceDir = join(homeDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(
    join(workspaceDir, "clue.txt"),
    "401_CLUE_FILE: GET /api/profile returned HTTP 401 Unauthorized\n",
    "utf8"
  );

  let app;
  try {
    const { app: launchedApp, window } = await launchApp({ homeDir });
    app = launchedApp;

    // 1) 设置页创建 Profile
    await window.getByTestId("settings-open").click();
    await createProfileInSettings(window, {
      name: "Mock",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-e2e",
      models: ["mock-model"],
    });

    // 2) 建任务 A + 4 轮对话（先验证新建草稿初始态不渲染上下文用量指示器）
    await window.getByTestId("settings-back").click();
    await prepareDraft(window);
    assert(
      (await window.getByTestId("composer-context-usage").count()) === 0,
      "新建任务草稿态发送首条消息前不应渲染上下文用量指示器"
    );
    const composer = window.getByTestId("composer-input");
    for (let i = 1; i <= 4; i += 1) {
      await sendAndAwait(
        window,
        composer,
        i === 1 ? FIRST_QUESTION : `第${i}轮问题`,
        i
      );
    }

    // 3) 挂起 Compact 后 A→B→A：停止入口恢复，点击停止不写假消息、不写检查点
    await window.getByTestId("new-task").click();
    await sendAndAwait(window, composer, "任务B", 1);
    const chooseA = () =>
      window.getByTestId("task-item").filter({ hasText: "第1轮问题" }).click();
    const chooseB = () =>
      window.getByTestId("task-item").filter({ hasText: "任务B" }).click();
    await chooseA();
    await composer.fill("/compact");
    await composer.press("Enter");
    await window.getByTestId("compacting-indicator").waitFor();
    await chooseB();
    await chooseA();
    await window.getByTestId("compacting-indicator").waitFor();
    await window.getByTestId("composer-stop").click();
    await window
      .getByTestId("compacting-indicator")
      .waitFor({ state: "hidden" });
    assert(
      (await window.getByTestId("message-user").count()) === 4,
      "停止 Compact 不裁旧历史"
    );
    assert(
      (await window.getByTestId("message-assistant").count()) === 4,
      "停止 Compact 绝不写入伪造助手消息"
    );
    assert(
      (await window.getByTestId("compact-checkpoint").count()) === 0,
      "停止 Compact 不生成检查点"
    );
    heldSummary?.();
    heldSummary = undefined;

    // 4) 命令菜单验证 /compact 支持可选重点保留说明，并以带参形式发起手动压缩
    await composer.fill("/comp");
    const menu = window.getByTestId("composer-menu");
    await menu.waitFor({ timeout: 5_000 });
    const menuText = (await menu.textContent()) ?? "";
    assert(menuText.includes("/compact"), "命令菜单未展示 /compact");
    assert(
      menuText.includes("重点保留说明"),
      `命令菜单未提示可选重点保留说明：${menuText}`
    );

    const bodiesBeforeCompact = seenBodies.length;
    await composer.fill(`/compact ${FOCUS_TEXT}`);
    await composer.press("Enter");

    await window.getByTestId("compacting-indicator").waitFor();
    await chooseB();
    await chooseA();
    await window.getByTestId("compacting-indicator").waitFor();
    await window.waitForFunction(async () => {
      const task = (await window.codexlike.tasks.list()).find((s) =>
        s.title.startsWith("第1轮问题")
      );
      const view = await window.codexlike.tasks.view(task.id);
      return view.activity.running && view.activity.operation === "compact";
    });

    // 5) 手动压缩期间提交普通消息 → 进入输入队列（不锁输入框）
    await composer.fill("压缩期间排队消息");
    await window.getByTestId("composer-enqueue").click();
    await window.getByTestId("queue-bar").waitFor({ timeout: 5_000 });
    assert(
      ((await window.getByTestId("queue-bar").textContent()) ?? "").includes(
        "压缩期间排队消息"
      ),
      "压缩期间提交的消息未出现在输入队列条"
    );

    assert(typeof heldSummary === "function", "压缩请求已进入模型闸门");
    heldSummary();
    heldSummary = undefined;
    holdCompact = false;

    // 6) 检查点卡片内联出现，且排队消息自动发出并完成第 5 轮回复
    const checkpointCard = window.getByTestId("compact-checkpoint");
    await checkpointCard.waitFor({ timeout: 20_000 });
    await window.waitForFunction(
      () =>
        document.querySelectorAll('[data-testid="message-assistant"]').length >=
        5,
      undefined,
      { timeout: 20_000 }
    );
    console.log("[e2e] /compact 检查点已内联渲染，且压缩期排队消息自动发出");

    // 压缩请求体核验：包含压缩系统提示、用户重点保留说明、第 1 轮，不含保留的第 2-4 轮
    const recentBodies = seenBodies.slice(bodiesBeforeCompact);
    const compactBody = recentBodies.find(
      (body) =>
        !body.includes(SUMMARY_MARKER) && body.includes("对话历史压缩器")
    );
    assert(compactBody !== undefined, "未发出压缩请求（system 压缩指令缺失）");
    assert(compactBody.includes(FOCUS_TEXT), "压缩请求未携带重点保留说明");
    assert(compactBody.includes("第1轮问题"), "压缩请求未携带第 1 轮");
    assert(!compactBody.includes("第2轮问题"), "压缩请求不应携带保留的第 2 轮");
    assert(!compactBody.includes("第3轮问题"), "压缩请求不应携带保留的第 3 轮");

    // 7) 非破坏性消息流结构：原始 4 轮 + 排队第 5 轮 = 5 条用户消息与第 1 轮工具调用卡全部保留
    assert(
      (await window.getByTestId("message-user").count()) === 5,
      "非破坏性压缩后消息流应完整保留全部 5 条用户消息"
    );
    assert(
      (await window.getByTestId("tool-call-card").count()) >= 1,
      "非破坏性压缩后检查点上方的历史工具调用卡应原样保留"
    );
    // 检查点折叠态默认不显示正文；点击展开显示重点保留标签与摘要 Markdown，无旧版原文加载钮
    assert(
      (await checkpointCard
        .getByTestId("compact-checkpoint-content")
        .count()) === 0,
      "检查点卡片折叠态不应渲染摘要全文"
    );
    const triggerText =
      (await checkpointCard
        .getByTestId("compact-checkpoint-trigger")
        .textContent()) ?? "";
    const tokensText =
      (await checkpointCard
        .getByTestId("compact-checkpoint-tokens")
        .textContent()) ?? "";
    assert(
      triggerText.includes("手动压缩"),
      `触发方式应为手动压缩：${triggerText}`
    );
    assert(
      /\d[\d,]* → \d[\d,]* tokens/.test(tokensText),
      `检查点卡片应展示压缩前后 token 变化：${tokensText}`
    );
    await checkpointCard.getByTestId("compact-checkpoint-toggle").click();
    const expanded = checkpointCard.getByTestId("compact-checkpoint-content");
    await expanded.waitFor({ timeout: 5_000, state: "visible" });
    assert(
      ((await expanded.textContent()) ?? "").includes(SUMMARY_MARKER),
      "展开检查点卡片未显示摘要正文"
    );
    assert(
      (
        (await checkpointCard
          .getByTestId("compact-checkpoint-focus")
          .textContent()) ?? ""
      ).includes(FOCUS_TEXT),
      "展开检查点卡片未显示重点保留说明"
    );
    assert(
      (await checkpointCard.getByTestId("compact-load-originals").count()) ===
        0,
      "新检查点不应展示旧版查看原文按钮"
    );
    console.log(
      "[e2e] 检查点卡片折叠/展开、重点保留标签与全量原消息保留验证通过"
    );

    // 8) 压缩后自动发出的第 5 轮真实请求体：含检查点摘要 + 第 2-4 轮 + 排队消息，不含被归纳第 1 轮
    const followUpBody = recentBodies.find((body) =>
      body.includes("压缩期间排队消息")
    );
    assert(followUpBody !== undefined, "未捕获压缩后排队消息的真实请求体");
    assert(
      followUpBody.includes(SUMMARY_MARKER),
      "压缩后对话请求未携带检查点摘要"
    );
    assert(followUpBody.includes("第2轮问题"), "压缩后对话请求未保留第 2 轮");
    assert(followUpBody.includes("第4轮问题"), "压缩后对话请求未保留第 4 轮");
    assert(
      !followUpBody.includes(SEARCH_CLUE),
      "被归纳的第 1 轮原文不应再进入后续对话请求"
    );
    console.log("[e2e] 压缩后对话请求体 = 检查点摘要 + 最近 3 轮 + 新消息");

    // 9) /status：已压缩标记（含触发方式与统一上下文用量变化）+ 输入框工具栏上下文用量指示器
    await composer.fill("/status");
    await composer.press("Enter");
    const statusCards = window.getByTestId("message-status");
    await statusCards.last().waitFor({ timeout: 10_000 });
    const statusText = (await statusCards.last().textContent()) ?? "";
    assert(
      statusText.includes("已压缩") && statusText.includes("手动压缩"),
      `/status 未显示已压缩与手动压缩标记：${statusText}`
    );
    assert(statusText.includes("tokens"), "/status 未显示压缩后用量");
    assert(
      /保留 3 轮，上下文用量 \d+ → \d+ tokens/.test(statusText),
      `/status 未显示保留轮数与前后上下文用量：${statusText}`
    );
    assert(
      statusText.includes("2 条历史消息"),
      `/status 未显示压缩条数：${statusText}`
    );
    const contextIndicator = window.getByTestId("composer-context-usage");
    await contextIndicator.waitFor({ timeout: 10_000 });
    await contextIndicator.click();
    const contextPopover = window.getByTestId("composer-context-usage-popover");
    await contextPopover.waitFor({ timeout: 5_000 });
    assert(
      (
        (await window
          .getByTestId("composer-context-usage-detail")
          .textContent()) ?? ""
      ).includes("tokens"),
      "输入框容量指示器浮层未展示上下文用量明细"
    );
    const oneClickBtn = window.getByTestId("composer-compact-button");
    assert(
      ((await oneClickBtn.textContent()) ?? "").includes("立即压缩上下文"),
      "输入框容量指示器浮层未展示一键压缩按钮"
    );
    await window.keyboard.press("Escape");
    console.log("[e2e] /status 与输入框上下文用量指示器可见且口径统一");

    // 9.5) 输入框工具栏一键手动压缩端到端验证：先补充一轮较长对话，再点「立即压缩上下文」生成第 2 条检查点
    await sendAndAwait(
      window,
      composer,
      `第6轮补充详情：${"核对路由守卫、令牌续签窗口与缓存失效策略。".repeat(25)}`,
      6
    );
    await contextIndicator.click();
    await contextPopover.waitFor({ timeout: 5_000 });
    await oneClickBtn.click();
    await window.waitForFunction(
      () =>
        document.querySelectorAll('[data-testid="compact-checkpoint"]')
          .length >= 2,
      undefined,
      { timeout: 20_000 }
    );
    console.log("[e2e] 输入框工具栏一键手动压缩触发并生成第 2 条检查点");

    // 10) 侧栏任务搜索：仍能命中检查点之前的第 1 轮独家线索
    await window.getByTestId("task-search-toggle").click();
    const searchInput = window.getByTestId("task-search-input");
    await searchInput.waitFor({ timeout: 5_000 });
    await searchInput.fill(SEARCH_CLUE);
    const searchItem = window
      .getByTestId("task-search-result")
      .filter({ hasText: "第1轮问题" });
    await searchItem.first().waitFor({ timeout: 10_000 });
    await window.keyboard.press("Escape");
    console.log("[e2e] 侧栏任务搜索命中检查点之前的第 1 轮历史消息");

    // 11) 挂起三次 Compact 时退出：先发第 7 轮使可压缩空间充足，取消保留执行；确认等 flush 再停止，重启零重放
    await sendAndAwait(window, composer, "第7轮退出屏障前置消息", 7);
    holdCompact = true;
    await composer.fill("/compact");
    await composer.press("Enter");
    await window.getByTestId("compacting-indicator").waitFor();
    await chooseB();
    await app.evaluate(({ app }) => app.quit());
    await window.getByTestId("exit-cancel").click();
    await chooseA();
    await window.getByTestId("compacting-indicator").waitFor();
    const requestsBeforeExit = seenBodies.length;
    const exited = new Promise((resolve) =>
      app.process().once("exit", resolve)
    );
    await app.evaluate(({ app }) => app.quit());
    await window.getByTestId("exit-confirm").click();
    let timeout;
    try {
      await Promise.race([
        exited,
        new Promise((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Compact 确认退出未排空")),
            10_000
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    app = null;

    // 重启应用：原检查点卡片与全部 6 条用户消息及工具卡完整恢复，中止的第三次 Compact 未改写历史也未重放
    const { app: relaunchedApp, window: relaunchedWindow } = await launchApp({
      homeDir,
    });
    app = relaunchedApp;
    const restoredCheckpoints =
      relaunchedWindow.getByTestId("compact-checkpoint");
    await restoredCheckpoints.first().waitFor({ timeout: 15_000 });
    assert(
      (await restoredCheckpoints.count()) === 2,
      "重启后应仅保留已完成的 2 条检查点"
    );
    await restoredCheckpoints
      .first()
      .getByTestId("compact-checkpoint-toggle")
      .click();
    await restoredCheckpoints
      .first()
      .getByTestId("compact-checkpoint-content")
      .waitFor({ timeout: 5_000, state: "visible" });
    assert(
      (await relaunchedWindow.getByTestId("message-user").count()) === 7,
      "重启后消息流应完整保留全部 7 条用户消息"
    );
    assert(
      (await relaunchedWindow.getByTestId("message-assistant").count()) === 7,
      "重启后消息流应完整保留全部 7 条助手消息（无假中断消息）"
    );
    assert(
      (await relaunchedWindow.getByTestId("tool-call-card").count()) >= 1,
      "重启后检查点上方的工具调用卡仍完整保留"
    );
    // 重启恢复后的空闲态（尚未发新消息）：输入框上下文用量指示器应渲染冷态估算用量
    const restoredIndicator = relaunchedWindow.getByTestId(
      "composer-context-usage"
    );
    await restoredIndicator.waitFor({ timeout: 10_000 });
    await restoredIndicator.click();
    await relaunchedWindow
      .getByTestId("composer-context-usage-popover")
      .waitFor({ timeout: 5_000 });
    assert(
      (
        (await relaunchedWindow
          .getByTestId("composer-context-usage-detail")
          .textContent()) ?? ""
      ).includes("tokens"),
      "重启恢复后的空闲态应展示冷态估算的上下文用量明细"
    );
    await relaunchedWindow.keyboard.press("Escape");
    assert(
      seenBodies.length === requestsBeforeExit,
      "重启不重放 Compact 或消息"
    );
    console.log(
      "[e2e] Compact 切换、停止、排队续发、侧栏搜索、退出取消/确认及重启零重放通过"
    );

    await closeApp(app);
    console.log("[e2e] ADR 0047 非破坏性压缩检查点 E2E 通过 ✅");
  } catch (error) {
    console.error("[e2e] compact 冒烟失败 ❌", error);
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
