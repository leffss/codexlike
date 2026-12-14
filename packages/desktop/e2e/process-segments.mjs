// E2E 过程段逐段呈现（ADR 0015，GLOSSARY「轮次」「过程段」；ADR 0041
// 工具调用按工具轮次成组）：
// 1) 轮完成后过程段平铺常驻：同轮多张思考卡收成锚点（ADR 0041 二期票 05），
//    思考卡/中间正文卡/工具组各自显示段耗时，
//    被隔断的中间正文以过程卡（默认收起、摘要行回看）呈现；
// 2) 运行中的工具卡默认单行，手动展开后完成仍保持展开；
// 3) 同一工具轮次的多张成功卡收成「第 N 轮工具调用 · M 个调用」组头，
//    展开组仍由原卡片渲染；失败卡析出组外单列常驻，同一轮次被失败卡
//    切成前后两组（组号相同）；
// 4) 重启恢复后轮组仍按 toolRoundId 还原、组头无用时（恢复记录缺结束时刻）；
// 5) 旧数据 fixture（无 toolRoundId）维持同类相邻旧组、不出现轮组头；
// 6) 中断终态保留部分正文（可复制），错误终态正文不伪装成功。
// 运行：pnpm test:e2e:process-segments（先 pnpm build）。
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

import {
  createProfileInSettings,
  assert,
  assertCollapseInsets,
  closeApp,
  launchApp,
  multiToolRound,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

/** 消息流顶层段序列（轮 li 与段 li 都收集，DOM 序即时序） */
async function segmentOrder(window) {
  return window.evaluate(() => {
    const stream = document.querySelector('[data-testid="message-stream"]');
    if (stream === null) return null;
    return [...stream.querySelectorAll("ol > li")].map((li) => {
      if (li.hasAttribute("data-testid")) return li.dataset.testid;
      const inner = li.querySelector("[data-testid]");
      return inner === null ? null : inner.dataset.testid;
    });
  });
}

const LEGACY_USER = "旧数据分组说明标记：连续读取两个文件";
const LEGACY_REPLY = "旧数据分组收尾标记。";

/**
 * 旧数据 fixture（ADR 0041 回退规则）：应用已退出后向首个任务追加
 * 「user → 两条无 tool_round_id 的 read_file → assistant」。插入时省略
 * tool_round_id 列（默认 NULL），模拟升级前的历史记录。
 */
function injectLegacyToolGroup(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const task = db
      .prepare("SELECT id FROM tasks ORDER BY created_at, rowid LIMIT 1")
      .get();
    assert(task?.id, "应存在可注入旧数据的任务");
    const base = Date.now() + 60_000;
    const at = (offset) => new Date(base + offset).toISOString();
    db.prepare(
      "INSERT INTO messages (id, task_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)"
    ).run(randomUUID(), task.id, LEGACY_USER, at(1000));
    ["legacy-a.txt", "legacy-b.txt"].forEach((path, index) => {
      db.prepare(
        "INSERT INTO tool_calls (id, task_id, tool_name, arguments, output, is_error, created_at) VALUES (?, ?, 'read_file', ?, ?, 0, ?)"
      ).run(
        randomUUID(),
        task.id,
        JSON.stringify({ path }),
        `旧数据内容 ${path}`,
        at(2000 + index * 1000)
      );
    });
    db.prepare(
      "INSERT INTO messages (id, task_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)"
    ).run(randomUUID(), task.id, LEGACY_REPLY, at(5000));
  } finally {
    db.close();
  }
}

async function main() {
  const { server, port, seenBodies } = await startMockProvider(
    (ctx, { index }) => {
      if (index === 1) {
        // 工具轮次 1：思考 → 中间正文 → 同一响应下发 5 个 read_file
        // （成功、成功、失败、成功、成功）——失败卡把同一轮次切成前后两组
        ctx.send({
          delta: { reasoning_content: "先规划读哪些文件" },
          finish_reason: null,
        });
        ctx.send({ delta: { content: "先读文件，" }, finish_reason: null });
        multiToolRound(ctx, [
          ["worked-c1", "read_file", { path: "note.txt" }],
          ["worked-c2", "read_file", { path: "note2.txt" }],
          ["worked-c3", "read_file", { path: "missing.txt" }],
          ["worked-c4", "read_file", { path: "note.txt" }],
          ["worked-c5", "read_file", { path: "note2.txt" }],
        ]);
        return;
      }
      if (index === 2) {
        // 工具轮次 2：同轮一个快读 + 一个慢命令（约 2 秒）。
        // 慢命令运行期间整轮逐卡单行显示；结束后因退出码 7 为失败卡，
        // 该轮不成组（失败卡不进组，与轮次 1 的组形成对照）。
        multiToolRound(ctx, [
          ["worked-c6", "read_file", { path: "note.txt" }],
          [
            "worked-c7",
            "run_terminal_command",
            {
              command: "node slow.js #" + "中".repeat(4000) + "parameter-tail",
            },
          ],
        ]);
        return;
      }
      if (index === 3) {
        // 第 1 轮收尾：再思考 → 最终正文
        ctx.send({
          delta: { reasoning_content: "读完了，做个结论" },
          finish_reason: null,
        });
        ctx.textRound("调研完成：文件都看过了");
        return;
      }
      if (index === 4) {
        // 第 2 条消息：思考 + 慢速长文（供中途停止）
        ctx.send({
          delta: { reasoning_content: "开始写长文" },
          finish_reason: null,
        });
        ctx.textChunksRound(
          Array.from({ length: 20 }, (_, i) => `第${i}段长文。`),
          300
        );
        return;
      }
      if (index === 5) {
        ctx.send({
          delta: { content: "失败前保留的正文" },
          finish_reason: null,
        });
        ctx.toolCallRound("failed-c1", "read_file", { path: "note.txt" });
        return;
      }
      if (index === 6) {
        ctx.res.writeHead(401, { "content-type": "application/json" });
        ctx.res.end(
          JSON.stringify({
            error: { message: "测试失败", type: "invalid_api_key" },
          })
        );
        return;
      }
      ctx.textRound("收到");
    }
  );
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-process-"));
  const workspaceDir = join(homeDir, "workspace");
  mkdirSync(workspaceDir);
  writeFileSync(join(workspaceDir, "note.txt"), "第一个文件内容");
  writeFileSync(join(workspaceDir, "note2.txt"), "第二个文件内容");
  // 慢速脚本：空转 2 秒后退出（node <脚本> 在 assist 档自动放行）
  writeFileSync(
    join(workspaceDir, "slow.js"),
    "setTimeout(() => { process.stdout.write('snapshot-head\\n' + '中🙂line\\n'.repeat(8192)); process.stderr.write('ERROR: snapshot-failure-tail'); process.exitCode = 7; }, 2000);\n"
  );

  let app;
  try {
    const first = await launchApp({ homeDir });
    app = first.app;
    let window = first.window;

    // 准备：设置页创建 Profile → 新建任务
    await window.getByTestId("settings-open").click();
    await createProfileInSettings(window, {
      name: "Mock",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-e2e",
      models: ["mock-model"],
    });
    await window.getByTestId("settings-back").click();
    await prepareDraft(window, { approvalMode: "assist" });

    // ---- 场景 0：运行中的工具卡默认展开（ADR 0015）----
    await window.getByTestId("composer-input").fill("调研这些文件");
    await window.getByTestId("composer-send").click();
    const termCard = window.locator(
      '[data-testid="tool-call-card"][data-tool-name="run_terminal_command"]'
    );
    await termCard.waitFor({ timeout: 30_000 });
    assert(
      (await termCard
        .getByTestId("tool-call-toggle")
        .getAttribute("aria-expanded")) === "false",
      "运行中工具默认单行收起"
    );
    assert(
      (await termCard.getByTestId("tool-call-body").count()) === 0,
      "运行中不挂载详情"
    );
    await termCard.getByTestId("tool-call-toggle").click();
    await termCard.getByTestId("tool-call-output").waitFor();
    await termCard
      .getByTestId("tool-call-arguments-next")
      .waitFor({ timeout: 1500 });
    assert(
      (await termCard.getByTestId("tool-call-status").textContent()).includes(
        "运行中"
      ),
      "运行时已按需读取原参数，且大参数按页显示"
    );
    // 运行中的工具轮次不提前成组：轮次 2 的慢命令还在跑，整轮成员逐卡单行
    // 显示（轮次 1 已完成的两组照常存在，但不能出现「第 2 轮」组头）。
    assert(
      (await window
        .getByTestId("tool-call-round-title")
        .filter({ hasText: "第 2 轮工具调用" })
        .count()) === 0,
      "运行中的工具轮次不得提前收成组头"
    );
    console.log("[e2e] 运行中的工具卡默认单行，用户可展开详情");

    // ---- 场景 1：轮完成后过程段平铺常驻，各段自带工时 ----
    await window
      .getByTestId("message-assistant")
      .getByText("调研完成：文件都看过了")
      .waitFor({ timeout: 30_000 });
    for (let tick = 0; tick < 100 && seenBodies.length < 3; tick++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(seenBodies.length === 3, `预期 3 个请求，实际 ${seenBodies.length}`);
    await new Promise((r) => setTimeout(r, 300));

    assert(
      (await termCard
        .getByTestId("tool-call-toggle")
        .getAttribute("aria-expanded")) === "true",
      "手动展开不被完成状态覆盖"
    );
    await termCard.getByTestId("tool-call-toggle").click();
    await termCard
      .getByTestId("tool-call-output")
      .waitFor({ state: "detached" });
    console.log("[e2e] 工具卡完成保留手动展开，仍可手动收起");
    const status = await termCard.getByTestId("tool-call-status").textContent();
    assert(
      status.includes("snapshot-failure-tail") && status.includes("退出码 7"),
      "失败摘要直接显示错误与退出码"
    );
    const commandResult = JSON.parse(seenBodies[2]).messages.find(
      (message) =>
        message.role === "tool" && message.tool_call_id === "worked-c7"
    );
    assert(
      Buffer.byteLength(commandResult.content) <= 8192,
      "真实模型请求结果在 8 KiB 内"
    );
    assert(
      commandResult.content.includes("read_tool_result"),
      "模型收到原次快照补读方式"
    );
    await termCard.getByTestId("tool-call-toggle").click();
    await termCard.getByTestId("tool-call-output-next").waitFor();
    let original = "";
    for (;;) {
      original += await termCard.getByTestId("tool-call-output").textContent();
      const next = termCard.getByTestId("tool-call-output-next");
      if ((await next.count()) === 0) break;
      const previousOffset = await termCard
        .getByTestId("tool-call-output")
        .getAttribute("data-page-offset");
      await next.click();
      await window.waitForFunction((before) => {
        const output = document.querySelector(
          '[data-tool-name="run_terminal_command"] [data-testid="tool-call-output"]'
        );
        return (
          output?.dataset.pageOffset !== undefined &&
          output.dataset.pageOffset !== before
        );
      }, previousOffset);
    }
    assert(
      original ===
        "snapshot-head\n" +
          "中🙂line\n".repeat(8192) +
          "[stderr]\nERROR: snapshot-failure-tail\n[退出码 7]\n",
      "UI 分页还原原次完整命令输出"
    );
    console.log("[e2e] 真实请求有界，UI 按需分页还原原次长输出");
    await termCard.getByTestId("tool-call-toggle").click();

    const order = await segmentOrder(window);
    assert(
      JSON.stringify(order) ===
        JSON.stringify([
          "message-turn",
          "message-user",
          "thinking-fold",
          "process-text-block",
          "tool-call-group", // 第 1 轮失败前 2 张成功卡
          "tool-call-card", // 失败卡（组外单列）
          "tool-call-group", // 第 1 轮失败后 2 张成功卡
          "tool-call-group", // 第 2 轮被失败切出的单卡片段（1 个调用）
          "tool-call-card", // 第 2 轮失败卡（组外单列）
          "message-assistant",
        ]),
      `轮完成后过程段应平铺常驻（思考锚点/中间正文卡/轮组/失败卡/轮组/单卡片段/失败卡/最终正文）：${JSON.stringify(order)}`
    );

    // 同轮两段思考聚合为一个锚点（ADR 0041 二期票 05）：展开锚点后
    // 两张原思考卡按原时序呈现，各自摘要行仍带段耗时。
    const thinkingFold = window.getByTestId("thinking-fold");
    assert(
      (await thinkingFold.getAttribute("data-count")) === "2",
      "同轮两段思考应聚合为一个锚点"
    );
    await thinkingFold.getByTestId("thinking-fold-toggle").click();

    // 各段自带耗时：思考卡、中间正文卡、单张工具卡摘要行、组头跨度
    assert(
      (await window.getByTestId("thinking-duration").count()) === 2,
      "两个思考卡摘要行应显示段耗时"
    );
    assert(
      (await window.getByTestId("process-text-duration").count()) === 1,
      "中间正文卡摘要行应显示段耗时"
    );
    const processSummary = await window
      .getByTestId("process-text-summary")
      .textContent();
    assert(
      processSummary !== null && processSummary.includes("先读文件，"),
      `中间正文卡摘要行应显示首行：${processSummary ?? "(空)"}`
    );
    assert(
      (await window
        .locator(
          '[data-testid="tool-call-card"][data-tool-name="run_terminal_command"]'
        )
        .getByTestId("tool-call-duration")
        .count()) === 1,
      "单张工具卡摘要行应显示耗时"
    );
    assert(
      (await window.getByTestId("tool-call-group-duration").count()) === 3,
      "三个轮组组头都应显示跨度汇总（含第 2 轮单卡片段）"
    );
    console.log("[e2e] 过程段平铺常驻：思考锚点/中间正文卡/工具卡逐段自带耗时");

    // ---- 场景 2：按工具轮次成组 + 失败卡析出（ADR 0041）----
    const groups = window.getByTestId("tool-call-group");
    // 第 1 轮失败前后两组 + 第 2 轮被失败切出的单卡片段（1 个调用）
    assert(
      (await groups.count()) === 3,
      `第 1 轮两组 + 第 2 轮单卡片段组，实际 ${await groups.count()} 组`
    );
    const roundOneGroups = window.locator(
      '[data-testid="tool-call-group"][data-round-number="1"]'
    );
    assert(
      (await roundOneGroups.count()) === 2,
      `同一轮次的成功卡应被失败卡切成前后两组，实际 ${await roundOneGroups.count()} 组`
    );
    const roundTitles = window.getByTestId("tool-call-round-title");
    assert(
      (await roundTitles.count()) === 3,
      "轮组头（含单卡片段）都应显示「第 N 轮工具调用」标题"
    );
    for (let i = 0; i < 2; i++) {
      const group = roundOneGroups.nth(i);
      assert(
        (await group.getAttribute("data-tool-name")) === null &&
          (await group.getAttribute("data-count")) === "2" &&
          (await group.getAttribute("data-round-number")) === "1",
        `轮组应统计第 1 轮的成功调用 × 2：${JSON.stringify({
          toolName: await group.getAttribute("data-tool-name"),
          count: await group.getAttribute("data-count"),
          round: await group.getAttribute("data-round-number"),
        })}`
      );
      const title = await group
        .getByTestId("tool-call-round-title")
        .textContent();
      assert(
        title === "第 1 轮工具调用 · 2 个调用",
        `轮组头文案应为「第 1 轮工具调用 · 2 个调用」，实际 ${JSON.stringify(title)}`
      );
      assert(
        (await group.getByTestId("tool-call-group-name").count()) === 0,
        "轮组不应再显示旧版「工具名 × 计数」标题"
      );
    }
    const roundIds = await Promise.all(
      [0, 1].map((i) =>
        roundOneGroups.nth(i).getAttribute("data-tool-round-id")
      )
    );
    assert(
      typeof roundIds[0] === "string" &&
        roundIds[0] !== "" &&
        roundIds[0] === roundIds[1],
      `失败卡前后两组应指向同一工具轮次：${JSON.stringify(roundIds)}`
    );
    // 第 2 轮被失败卡切出的单卡片段仍带轮组头（轮次总调用数 2 > 1）
    const roundTwoGroups = window.locator(
      '[data-testid="tool-call-group"][data-round-number="2"]'
    );
    assert(
      (await roundTwoGroups.count()) === 1 &&
        (await roundTwoGroups.getAttribute("data-count")) === "1",
      "第 2 轮单卡片段应保留一个 1 调用轮组"
    );
    assert(
      (await roundTwoGroups
        .getByTestId("tool-call-round-title")
        .textContent()) === "第 2 轮工具调用 · 1 个调用",
      "单卡片段组头应显示「第 2 轮工具调用 · 1 个调用」"
    );
    assert(
      (await window.getByTestId("tool-call-group-error").count()) === 0,
      "失败卡不进入轮组，组头不应出现「含失败」"
    );
    assert(
      (await window.getByTestId("tool-call-group-items").count()) === 0,
      "轮组默认收起，组内原卡不挂载"
    );

    // 失败卡单列常驻：组收起时仍能看到失败卡，且它不在任何组内
    const failedCard = window
      .locator('[data-testid="tool-call-card"]')
      .filter({ hasText: "missing.txt" });
    assert(
      (await failedCard.count()) === 1 && (await failedCard.isVisible()),
      "失败卡应在组外单列常驻可见"
    );
    assert(
      await failedCard.evaluate(
        (node) =>
          node.closest('[data-testid="tool-call-group"]') === null &&
          node.closest('[data-testid="tool-call-group-items"]') === null
      ),
      "失败卡不得被轮组吞掉"
    );
    // 组头是单行行族、无展开体：只校验标题文字左缘（与工具卡徽章同口径）
    await assertCollapseInsets(
      roundOneGroups.nth(0).getByTestId("tool-call-group-toggle"),
      "轮组组头",
      { title: roundOneGroups.nth(0).getByTestId("tool-call-round-title") }
    );

    // 展开组：原工具卡可见；内层卡开合不得收起组；再次点组头收起
    const firstGroup = roundOneGroups.nth(0);
    await firstGroup.getByTestId("tool-call-group-toggle").click();
    await firstGroup.getByTestId("tool-call-group-items").waitFor();
    assert(
      (await firstGroup.getByTestId("tool-call-card").count()) === 2,
      "展开轮组后应渲染原来的 2 张工具卡"
    );
    const firstCard = firstGroup.getByTestId("tool-call-card").first();
    await firstCard.getByTestId("tool-call-toggle").click();
    await firstCard.getByText("第一个文件内容").waitFor({ timeout: 10_000 });
    assert(
      (await firstGroup
        .getByTestId("tool-call-group-toggle")
        .getAttribute("aria-expanded")) === "true",
      "展开内层工具卡不得收起轮组"
    );
    assert(
      (await firstCard.getByTestId("tool-call-duration").count()) === 1,
      "组内工具卡摘要行应显示耗时"
    );
    // 折叠卡内距契约（2026-11-26 用户反馈）：已思考/过程段与工具卡同基准——
    // 摘要标题文字左缘 26px、展开体正文左缘 28px。工具卡即基准卡。
    const thinkingCard = window.getByTestId("thinking-block").first();
    await thinkingCard.getByTestId("thinking-toggle").click();
    await thinkingCard.getByTestId("thinking-content").waitFor();
    const processCard = window.getByTestId("process-text-block");
    await processCard.getByTestId("process-text-toggle").click();
    await processCard.getByTestId("process-text-content").waitFor();
    await assertCollapseInsets(thinkingCard, "已思考卡", {
      title: thinkingCard.getByTestId("thinking-summary"),
      body: thinkingCard.getByTestId("thinking-content"),
    });
    await assertCollapseInsets(processCard, "过程段卡", {
      title: processCard.getByTestId("process-text-summary"),
      body: processCard.getByTestId("process-text-content"),
    });
    await assertCollapseInsets(firstCard, "工具卡", {
      title: firstCard.getByTestId("tool-call-name"),
      body: firstCard.getByTestId("tool-call-body"),
    });
    await firstGroup.getByTestId("tool-call-group-toggle").click();
    await firstGroup
      .getByTestId("tool-call-group-items")
      .waitFor({ state: "detached" });
    assert(
      (await firstGroup
        .getByTestId("tool-call-group-toggle")
        .getAttribute("aria-expanded")) === "false",
      "再次点组头应收起轮组"
    );
    // 失败卡状态位悬停可查错误详情（组外单卡行为不变）
    await failedCard.getByTestId("tool-call-toggle").click();
    const failedStatus = failedCard.getByTestId("tool-call-status");
    assert(
      (await failedStatus.textContent())?.includes("失败") === true,
      "失败卡状态位应显示失败"
    );
    const failedDetail = await failedStatus.getAttribute("title");
    assert(
      failedDetail !== null && failedDetail.length > 0,
      "失败详情应在状态位可查（悬停提示）"
    );
    // 第 2 轮慢命令退出码 7 为失败：失败卡不进组；同轮成功卡成为
    // 单卡片段轮组（B2），失败卡仍单列在组外
    assert(
      await termCard.evaluate(
        (node) =>
          node.closest('[data-testid="tool-call-group"]') === null &&
          node.closest('[data-testid="tool-call-group-items"]') === null
      ),
      "第 2 轮失败卡应单列在轮组之外"
    );
    assert(
      (await roundTwoGroups.getByTestId("tool-call-card").count()) === 0,
      "第 2 轮轮组默认收起，只包含成功的单卡片段"
    );
    console.log(
      "[e2e] 按工具轮次成组 + 失败卡析出单列 + 原卡渲染 + 耗时/失败详情"
    );

    // ---- 场景 3：中断终态保留部分正文（可复制），思考卡收起 ----
    await window.evaluate(() => {
      window.interruptedMessage = null;
      window.removeInterruptedListener = window.codexlike.onTaskEvent(
        ({ event }) => {
          if (event.type === "assistant-aborted")
            window.interruptedMessage = event.message;
        }
      );
    });
    await window.getByTestId("composer-input").fill("写一篇长文");
    await window.getByTestId("composer-send").click();
    await window
      .getByTestId("message-assistant")
      .getByText("第0段长文")
      .waitFor({ timeout: 20_000 });
    const interruptedTurn = window.getByTestId("message-turn").last();
    assert(
      (await interruptedTurn.getByTestId("assistant-actions").count()) === 0,
      "流式部分正文不得提前显示操作栏"
    );
    await window.getByTestId("composer-stop").click();
    await window
      .getByText("（已中断，以上为部分回复）")
      .first()
      .waitFor({ timeout: 10_000 });

    const interruptedThinking = window.getByTestId("thinking-block").last();
    assert(
      await interruptedThinking.getByTestId("thinking-toggle").isVisible(),
      "中断轮的思考卡摘要行应可见（过程段平铺常驻）"
    );
    assert(
      !(await interruptedThinking.getByTestId("thinking-content").isVisible()),
      "中断轮的思考卡应自动收起（内容不可见）"
    );
    await interruptedTurn.getByTestId("assistant-copy").waitFor();
    assert(
      (await interruptedTurn.getByTestId("assistant-completed-at").count()) ===
        0,
      "中断正文不能显示成功完成时间"
    );
    const partialContent = await interruptedTurn
      .getByTestId("assistant-content")
      .textContent();
    const terminalContent = await window.evaluate(() => {
      window.removeInterruptedListener();
      return window.interruptedMessage?.content;
    });
    // 当前场景只有一个正文段，终态会用完整消息纠正增量；期望取公开终态原文，
    // 不把最后一次 delta 或经 Markdown 渲染/trim 后的文本当作原始正文。
    assert(
      typeof terminalContent === "string" && terminalContent.length > 0,
      "必须收到非空中断终态正文"
    );
    assert(
      partialContent === terminalContent,
      "纯文本场景的可见正文应与中断终态一致"
    );
    // 非交互桌面的 OS 剪贴板可能不可用；与 terminal-sessions 场景同口径探测。
    const clipboardProbe = await app.evaluate(async ({ clipboard }) => {
      try {
        await clipboard.writeText("process-clipboard-probe");
        const observed = await clipboard.readText();
        return { available: observed === "process-clipboard-probe", observed };
      } catch (error) {
        return { available: false, observed: String(error) };
      }
    });
    const body = interruptedTurn.getByTestId("assistant-content");
    await body.scrollIntoViewIfNeeded();
    const fragment = await body.evaluate((element) => {
      const node = document
        .createTreeWalker(element, NodeFilter.SHOW_TEXT)
        .nextNode();
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(3, node.length));
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const rect = range.getBoundingClientRect();
      return {
        text: selection.toString(),
        x: rect.x + 2,
        y: rect.y + rect.height / 2,
      };
    });
    assert(fragment.text && fragment.text !== partialContent, "应选中部分正文");
    // Playwright 无法点击系统菜单，拦截一次弹出并执行对应的原生复制命令。
    await app.evaluate(({ Menu }) => {
      const popup = Menu.prototype.popup;
      Menu.prototype.popup = function (options) {
        Menu.prototype.popup = popup;
        const item = this.items.find(
          (i) => i.label === "复制" && i.role === "copy"
        );
        if (item) options.window.webContents.copy();
        globalThis.copyMenuFound = Boolean(item);
      };
    });
    await window.mouse.click(fragment.x, fragment.y, { button: "right" });
    await window.waitForTimeout(200);
    assert(
      await app.evaluate(() => globalThis.copyMenuFound),
      "正文右键应提供复制"
    );
    if (clipboardProbe.available) {
      const copied = await app.evaluate(({ clipboard }) =>
        clipboard.readText()
      );
      assert(copied === fragment.text, "右键复制应只包含选中正文");
    }
    await interruptedTurn.getByTestId("assistant-copy").click();
    await interruptedTurn
      .getByTestId("assistant-copy-feedback")
      .filter({ hasText: "已复制" })
      .waitFor({ state: "attached" });
    if (clipboardProbe.available) {
      let copiedContent = "";
      for (let i = 0; i < 30 && copiedContent !== terminalContent; i++) {
        copiedContent = await app.evaluate(({ clipboard }) =>
          clipboard.readText()
        );
        if (copiedContent !== terminalContent) await window.waitForTimeout(100);
      }
      assert(
        copiedContent === terminalContent,
        `中断正文应复制当前段原文且不含中断提示：${JSON.stringify({ expected: terminalContent, actual: copiedContent })}`
      );
    } else {
      console.log(
        `[e2e] 跳过 OS 剪贴板读回：探测读回 ${JSON.stringify(clipboardProbe.observed)}`
      );
    }
    console.log("[e2e] 中断终态保留可复制正文，思考卡自动收起");

    // ---- 场景 4：错误终态保留的正文可复制，不伪装成功 ----
    await window.getByTestId("composer-input").fill("执行到一半失败");
    await window.getByTestId("composer-send").click();
    const failedTurn = window.getByTestId("message-turn").last();
    await failedTurn.getByTestId("message-error").waitFor({ timeout: 20_000 });
    await failedTurn.getByTestId("assistant-copy").waitFor();
    assert(
      (await failedTurn.getByTestId("assistant-completed-at").count()) === 0,
      "错误终态不能显示成功时间"
    );
    await failedTurn.getByTestId("assistant-copy").click();
    await failedTurn
      .getByTestId("assistant-copy-feedback")
      .filter({ hasText: "已复制" })
      .waitFor({ state: "attached" });
    if (clipboardProbe.available) {
      let copiedContent = "";
      for (let i = 0; i < 30 && copiedContent !== "失败前保留的正文"; i++) {
        copiedContent = await app.evaluate(({ clipboard }) =>
          clipboard.readText()
        );
        if (copiedContent !== "失败前保留的正文")
          await window.waitForTimeout(100);
      }
      assert(
        copiedContent === "失败前保留的正文",
        "错误正文复制不能混入错误提示或先前轮次内容"
      );
    }

    await closeApp(app);
    const requestCountBeforeRestart = seenBodies.length;
    const reopened = await launchApp({ homeDir });
    app = reopened.app;
    window = reopened.window;
    const recovered = window.locator(
      '[data-testid="tool-call-card"][data-tool-name="run_terminal_command"]'
    );
    await recovered.waitFor({ timeout: 20_000 });
    // 轮组从 tool_round_id 恢复：组头仍在、仍按轮聚合；恢复记录只有
    // startedAt（缺 endedAt），组头不显示用时；默认收起不挂载原卡。
    const restoredGroups = window.getByTestId("tool-call-group");
    assert(
      (await restoredGroups.count()) === 3,
      `重启恢复后应按工具轮次恢复三个组（第 1 轮两组 + 第 2 轮单卡片段），实际 ${await restoredGroups.count()} 组`
    );
    assert(
      (await window.getByTestId("tool-call-round-title").count()) === 3,
      "重启恢复后组头仍显示「第 N 轮工具调用」"
    );
    assert(
      (await window.getByTestId("tool-call-group-duration").count()) === 0,
      "恢复记录缺少结束时刻，组头不应显示用时"
    );
    assert(
      (await window.getByTestId("tool-call-group-items").count()) === 0,
      "恢复后轮组默认收起"
    );
    await restoredGroups.first().getByTestId("tool-call-group-toggle").click();
    await restoredGroups.first().getByTestId("tool-call-group-items").waitFor();
    assert(
      (await restoredGroups.first().getByTestId("tool-call-card").count()) ===
        2,
      "恢复后展开轮组仍见原来的两张工具卡"
    );
    await restoredGroups.first().getByTestId("tool-call-group-toggle").click();
    await restoredGroups
      .first()
      .getByTestId("tool-call-group-items")
      .waitFor({ state: "detached" });
    assert(
      (await recovered.getByTestId("tool-call-body").count()) === 0,
      "重启恢复工具默认收起"
    );
    await recovered.getByTestId("tool-call-toggle").click();
    await recovered
      .getByTestId("tool-call-output")
      .filter({ hasText: "snapshot-head" })
      .waitFor();
    await recovered.getByTestId("tool-call-output-next").waitFor();
    assert(
      (
        await recovered.getByTestId("tool-call-arguments").textContent()
      ).includes("node slow.js"),
      "重启后原次参数可读取"
    );
    assert(
      seenBodies.length === requestCountBeforeRestart,
      "重启和查看原次详情不重新执行工具或请求模型"
    );
    console.log("[e2e] 重启后轮组恢复、按需详情及分页仍可读取，没有重跑原命令");
    await closeApp(app);

    // ---- 场景 5：旧数据 fixture（无 toolRoundId）维持同类相邻旧组 ----
    injectLegacyToolGroup(join(homeDir, "task-workbench.db"));
    const legacyLaunch = await launchApp({ homeDir });
    app = legacyLaunch.app;
    window = legacyLaunch.window;
    await window
      .getByTestId("task-item")
      .filter({ hasText: "调研这些文件" })
      .first()
      .click();
    await window
      .getByTestId("message-user")
      .filter({ hasText: LEGACY_USER })
      .waitFor({ timeout: 20_000 });
    await window
      .getByTestId("message-assistant")
      .filter({ hasText: LEGACY_REPLY })
      .first()
      .waitFor({ timeout: 20_000 });
    const legacyGroup = window
      .getByTestId("tool-call-group")
      .filter({ has: window.getByTestId("tool-call-group-name") });
    assert(
      (await legacyGroup.count()) === 1,
      `旧数据应维持一个同类相邻旧组，实际 ${await legacyGroup.count()} 组`
    );
    assert(
      (await legacyGroup.getAttribute("data-tool-name")) === "read_file" &&
        (await legacyGroup.getAttribute("data-count")) === "2" &&
        (await legacyGroup.getAttribute("data-tool-round-id")) === null &&
        (await legacyGroup.getAttribute("data-round-number")) === null,
      "旧组应统计 read_file × 2，且不带工具轮次标识"
    );
    assert(
      (await legacyGroup.getByTestId("tool-call-round-title").count()) === 0,
      "旧数据不得出现「第 N 轮工具调用」组头"
    );
    assert(
      (
        await legacyGroup.getByTestId("tool-call-group-name").textContent()
      )?.includes("读取文件") === true,
      "旧组组头仍显示工具名"
    );
    assert(
      (await window.getByTestId("tool-call-round-title").count()) === 3,
      "旧数据注入不应影响新任务的轮组呈现"
    );
    assert(
      (await window.getByTestId("tool-call-group-items").count()) === 0,
      "旧组同样默认收起"
    );
    await legacyGroup.getByTestId("tool-call-group-toggle").click();
    await legacyGroup.getByTestId("tool-call-group-items").waitFor();
    assert(
      (await legacyGroup.getByTestId("tool-call-card").count()) === 2,
      "展开旧组后应见两张旧工具卡"
    );
    console.log("[e2e] 旧数据无 toolRoundId：维持同类相邻旧组，不出现轮组头");
    await closeApp(app);
    console.log("[e2e] 过程段逐段呈现场景通过 ✅");
  } catch (error) {
    console.error("[e2e] 过程段逐段呈现场景失败 ❌", error);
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
