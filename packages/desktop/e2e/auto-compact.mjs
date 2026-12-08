// E2E（ADR 0047，票 05）：低窗口自动压缩（单回合工具循环 + 跨轮）与目标模式运行期自动压缩 + 窗口化完成判定全栈验收。
// 路径：
// 1) 设置页创建低上下文窗口（6000 tokens）Mock Profile；
// 2) 任务 A（低窗口单回合工具循环 + 跨轮自动压缩）：
//    - 单回合连续 4 轮工具调用逼近 80% 水位触发第二级回合内自动压缩，观察底部运行指示切换
//      「正在自动压缩上下文…」，完成后内联呈现「自动压缩 · 回合内压缩」检查点且上方工具卡完整保留；
//    - 续发第 2 轮触发跨轮自动压缩，验证第 2 轮真实请求体含跨轮检查点摘要、不含第 1 轮原文；
// 3) 任务 B（目标模式多轮运行期自动压缩 + 窗口化完成判定）：
//    - /goal 发起两阶段目标，首轮读 stage1.txt 并产出大体积回复，第 1 次完成判定未通过；
//    - 自动续跑第 2 轮前触发跨轮自动压缩（不被 goal-stub 误判为判定请求），续跑请求携带检查点摘要与活跃目标现场；
//    - 第 2 轮读 stage2.txt 并收尾，第 2 次完成判定真实 HTTP 请求体仅带目标原文 + 最新检查点摘要（标明此前已执行阶段）
//      + 阶段 2 消息与工具证据（不含阶段 1 原文与旧工具输出），判定通过使目标转「已完成」；
// 4) 重启应用：零重放，目标「已完成」、两轮判定标记行与自动压缩检查点完整恢复。
// 运行：pnpm test:e2e:auto-compact（先全仓 pnpm build）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import {
  assert,
  closeApp,
  createProfileInSettings,
  launchApp,
  prepareDraft,
} from "./helpers.mjs";
import { startGoalMockProvider } from "./goal-stub.mjs";

const AUTO_TURN1_RAW_CLUE = "AUTO_TURN1_EARLY_CLUE_XYZ";
const INTRA_SUMMARY_MARKER = "E2E回合内自动压缩摘要M1";
const CROSS_SUMMARY_MARKER = "E2E跨轮自动压缩摘要M2";
const GOAL_TEXT = "完成两阶段核查并输出最终报告";
const OLD_STAGE1_TOOL_SECRET = "OLD_STAGE1_TOOL_SECRET_999";
const OLD_STAGE1_RAW_REPLY = "OLD_STAGE1_RAW_REPLY_888";
const NEW_STAGE2_TOOL_FACT = "NEW_STAGE2_TOOL_FACT_777";
const GOAL_STAGE1_SUMMARY_FACT = "GOAL_STAGE1_SUMMARY_FACT_666";
const GOAL_STAGE2_FINAL_REPORT = "阶段二核查与最终汇总全部完成";
const CONTINUATION_ANCHOR = "【目标续跑】";

function compactJson(summary, usage) {
  return {
    id: "chatcmpl-e2e-auto-compact",
    object: "chat.completion",
    created: 0,
    model: "mock-model",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: summary },
        finish_reason: "stop",
      },
    ],
    ...(usage
      ? {
          usage: {
            prompt_tokens: usage.promptTokens,
            completion_tokens: usage.completionTokens,
            total_tokens: usage.promptTokens + usage.completionTokens,
          },
        }
      : {}),
  };
}

function makeSummary(marker, nextStep) {
  return [
    "## 目标与用户约束",
    `- ${marker}`,
    "",
    "## 已完成工作与关键产物",
    `- ${marker}：前序阶段工作已汇总`,
    "",
    "## 关键决策与已排除路径",
    "- 无",
    "",
    "## 未决事项与下一步",
    `- ${nextStep}`,
  ].join("\n");
}

function lastUserText(body) {
  try {
    const parsed = JSON.parse(body);
    return (
      parsed.messages.findLast((message) => message.role === "user")?.content ??
      ""
    );
  } catch {
    return "";
  }
}

async function main() {
  let taskAToolSteps = 0;
  let holdIntraCompact = true;
  let releaseIntraCompact;
  let goalRound1ToolCalled = false;
  let goalRound2ToolCalled = false;
  const compactBodies = [];
  const verdictBodies = [];

  const { server, port, seenBodies, requestCount } =
    await startGoalMockProvider({
      work(ctx, { body }) {
        const parsed = JSON.parse(body);
        const isStream = parsed.stream === true;
        if (!isStream) {
          compactBodies.push(body);
          if (
            goalRound1ToolCalled ||
            body.includes(OLD_STAGE1_RAW_REPLY) ||
            body.includes(GOAL_TEXT) ||
            body.includes(GOAL_STAGE1_SUMMARY_FACT)
          ) {
            ctx.respondJson(
              compactJson(
                makeSummary(
                  GOAL_STAGE1_SUMMARY_FACT,
                  "核查 stage2.txt 并输出最终报告"
                ),
                { promptTokens: 320, completionTokens: 60 }
              )
            );
            return;
          }
          if (holdIntraCompact) {
            holdIntraCompact = false;
            releaseIntraCompact = () =>
              ctx.respondJson(
                compactJson(
                  makeSummary(INTRA_SUMMARY_MARKER, "完成剩余文件核查"),
                  { promptTokens: 300, completionTokens: 55 }
                )
              );
            return;
          }
          ctx.respondJson(
            compactJson(
              makeSummary(CROSS_SUMMARY_MARKER, "继续回答第 2 轮问题"),
              { promptTokens: 280, completionTokens: 50 }
            )
          );
          return;
        }

        const lastUser = lastUserText(body);

        // 任务 B：目标模式续跑轮
        if (lastUser.includes(CONTINUATION_ANCHOR)) {
          if (!goalRound2ToolCalled) {
            goalRound2ToolCalled = true;
            ctx.toolCallRound(
              "goal-r2-read",
              "read_file",
              { path: "stage2.txt" },
              { promptTokens: 900, completionTokens: 30 }
            );
            return;
          }
          ctx.textRound(GOAL_STAGE2_FINAL_REPORT, {
            promptTokens: 1100,
            completionTokens: 50,
          });
          return;
        }

        // 任务 B：目标首轮
        if (lastUser === GOAL_TEXT) {
          if (!goalRound1ToolCalled) {
            goalRound1ToolCalled = true;
            ctx.toolCallRound(
              "goal-r1-read",
              "read_file",
              { path: "stage1.txt" },
              { promptTokens: 2200, completionTokens: 30 }
            );
            return;
          }
          ctx.textRound(
            `${OLD_STAGE1_RAW_REPLY} ${"第一阶段核查明细与日志输出。".repeat(420)}`,
            { promptTokens: 5000, completionTokens: 120 }
          );
          return;
        }

        // 任务 A：第 2 轮（跨轮自动压缩后）
        if (lastUser.includes("AUTO_TURN2_FOLLOWUP")) {
          ctx.textRound("跨轮自动压缩后回复完成。", {
            promptTokens: 1000,
            completionTokens: 40,
          });
          return;
        }

        // 任务 A：第 1 轮（连续 4 轮工具调用触发第二级回合内自动压缩）
        if (taskAToolSteps < 4) {
          taskAToolSteps += 1;
          ctx.toolCallRound(
            `auto-step-${taskAToolSteps}`,
            "read_file",
            { path: `step${taskAToolSteps}.txt` },
            {
              promptTokens:
                taskAToolSteps === 4 ? 5000 : 1800 + taskAToolSteps * 400,
              completionTokens: 30,
            }
          );
          return;
        }
        ctx.textRound("单回合自动压缩后完成。", {
          promptTokens: 5100,
          completionTokens: 60,
        });
      },
      verdict(ctx, { body, index }) {
        verdictBodies.push(body);
        if (index === 1) {
          ctx.verdictRound(
            {
              passed: false,
              reason: "阶段1已完成，阶段2尚未核查",
              nextAction: "核查 stage2.txt 并输出最终报告",
            },
            "raw",
            { promptTokens: 220, completionTokens: 40 }
          );
          return;
        }
        ctx.verdictRound(
          {
            passed: true,
            reason: "结合检查点阶段1总结与阶段2实测证据，目标已达成",
            nextAction: "",
          },
          "raw",
          { promptTokens: 240, completionTokens: 45 }
        );
      },
    });

  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-auto-compact-"));
  const workspaceDir = join(homeDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  // 每个文件 ~360 UTF-8 字节（低于 Tier 1 的 512 字节门槛），确保多轮后触发第二级回合内自动压缩
  for (let i = 1; i <= 4; i += 1) {
    writeFileSync(
      join(workspaceDir, `step${i}.txt`),
      `STEP_${i}_DATA: ${"check-ok-module-contract-line ".repeat(11)}\n`,
      "utf8"
    );
  }
  writeFileSync(
    join(workspaceDir, "stage1.txt"),
    `${OLD_STAGE1_TOOL_SECRET}\nstage1_done=true\n`,
    "utf8"
  );
  writeFileSync(
    join(workspaceDir, "stage2.txt"),
    `${NEW_STAGE2_TOOL_FACT}\nstage2_verified=true\n`,
    "utf8"
  );

  let app;
  try {
    const launched = await launchApp({ homeDir });
    app = launched.app;
    let window = launched.window;

    // 1) 设置页创建低窗口（6000 tokens）Profile
    await window.getByTestId("settings-open").click();
    await createProfileInSettings(window, {
      name: "LowWindowMock",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-e2e",
      models: ["mock-model"],
      contextWindowTokens: 6000,
    });
    await window.getByTestId("settings-back").click();

    // 2) 任务 A：单回合工具循环触发第二级回合内自动压缩 + 运行期阶段提示
    await prepareDraft(window, { approvalMode: "assist" });
    const composer = window.getByTestId("composer-input");
    await composer.fill(
      `${AUTO_TURN1_RAW_CLUE} 请连续巡检 step1 到 step4。${"背景约束与核查规范。".repeat(260)}`
    );
    await composer.press("Enter");

    const runningIndicator = window.getByTestId("running-indicator");
    await window.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="running-indicator"]')
          ?.getAttribute("data-phase") === "auto-compacting",
      undefined,
      { timeout: 20_000 }
    );
    assert(
      (
        (await runningIndicator.getByTestId("running-label").textContent()) ??
        ""
      ).includes("正在自动压缩上下文"),
      "自动压缩进行中底部运行指示应显示「正在自动压缩上下文…」"
    );
    assert(
      typeof releaseIntraCompact === "function",
      "回合内第二级自动压缩请求应已到达 mock"
    );
    releaseIntraCompact();
    releaseIntraCompact = undefined;

    await window
      .getByTestId("message-assistant")
      .filter({ hasText: "单回合自动压缩后完成。" })
      .waitFor({ timeout: 20_000 });
    await window.getByTestId("composer-send").waitFor({ timeout: 10_000 });

    const autoCheckpointsA = window
      .getByTestId("compact-checkpoint")
      .and(window.locator('[data-trigger="auto"]'));
    await autoCheckpointsA.first().waitFor({ timeout: 10_000 });
    assert(
      (await autoCheckpointsA.count()) === 1,
      "单回合自动压缩后应内联渲染 1 张自动检查点卡片"
    );
    assert(
      (
        (await autoCheckpointsA
          .first()
          .getByTestId("compact-checkpoint-scope")
          .textContent()) ?? ""
      ).includes("回合内压缩"),
      "回合内检查点卡片范围应标注「回合内压缩」"
    );
    assert(
      (await window.getByTestId("tool-call-card").count()) >= 4,
      "回合内自动压缩不应删除检查点上方的历史工具调用卡"
    );
    console.log(
      "[e2e] 任务 A：单回合工具循环自动压缩（含运行阶段提示与回合内检查点）通过"
    );

    // 3) 任务 A：续发第 2 轮触发跨轮自动压缩
    await composer.fill("AUTO_TURN2_FOLLOWUP 请总结刚才的巡检结果");
    await composer.press("Enter");
    await window
      .getByTestId("message-assistant")
      .filter({ hasText: "跨轮自动压缩后回复完成。" })
      .waitFor({ timeout: 20_000 });
    await window.getByTestId("composer-send").waitFor({ timeout: 10_000 });

    assert(
      (await autoCheckpointsA.count()) === 2,
      "跨轮自动压缩后任务 A 应共有 2 张自动压缩检查点卡片"
    );
    const turn2Body = seenBodies.find(
      (body) =>
        body.includes("AUTO_TURN2_FOLLOWUP") &&
        (body.includes('"stream":true') || body.includes('"stream": true'))
    );
    assert(turn2Body !== undefined, "未捕获第 2 轮真实流式请求体");
    assert(
      turn2Body.includes(CROSS_SUMMARY_MARKER),
      "跨轮自动压缩后第 2 轮请求体应携带跨轮检查点摘要"
    );
    assert(
      !turn2Body.includes(AUTO_TURN1_RAW_CLUE),
      "跨轮自动压缩后第 2 轮请求体不应再包含已被归纳的第 1 轮原文"
    );
    console.log("[e2e] 任务 A：跨轮自动压缩触发与后续请求体瘦身验证通过");

    // 4) 任务 B：目标模式多轮运行期自动压缩 + 窗口化完成判定通过
    await prepareDraft(window, { approvalMode: "assist" });
    await composer.fill(`/goal ${GOAL_TEXT}`);
    await composer.press("Enter");

    const goalRow = window.getByTestId("goal-progress-row");
    await goalRow
      .and(window.locator('[data-goal-status="completed"]'))
      .waitFor({ timeout: 30_000 });
    await window.getByTestId("composer-send").waitFor({ timeout: 10_000 });

    const goalMarkers = await window
      .getByTestId("goal-verification-marker")
      .allTextContents();
    assert(
      goalMarkers.length === 2 &&
        goalMarkers[0].includes("未完成") &&
        goalMarkers[1].includes("已完成"),
      `目标模式应记录两轮判定（未完成 → 已完成），实际：${JSON.stringify(goalMarkers)}`
    );

    const goalCheckpoint = window
      .getByTestId("compact-checkpoint")
      .and(window.locator('[data-trigger="auto"]'));
    await goalCheckpoint.first().waitFor({ timeout: 10_000 });
    await goalCheckpoint
      .first()
      .getByTestId("compact-checkpoint-toggle")
      .click();
    const goalCpContent = goalCheckpoint
      .first()
      .getByTestId("compact-checkpoint-content");
    await goalCpContent.waitFor({ state: "visible", timeout: 5_000 });
    assert(
      ((await goalCpContent.textContent()) ?? "").includes(
        GOAL_STAGE1_SUMMARY_FACT
      ),
      "目标模式自动检查点展开后应展示阶段 1 结构化摘要"
    );

    // 验证真实 HTTP 请求体：
    // ① 续跑主请求带检查点摘要与活跃目标现场，不含阶段 1 原文；
    const goalContBody = seenBodies.find(
      (body) =>
        (body.includes('"stream":true') || body.includes('"stream": true')) &&
        lastUserText(body).includes(CONTINUATION_ANCHOR)
    );
    assert(goalContBody !== undefined, "未捕获目标模式续跑主请求体");
    assert(
      goalContBody.includes(GOAL_STAGE1_SUMMARY_FACT),
      "目标续跑主请求体未携带检查点摘要"
    );
    assert(
      goalContBody.includes("阶段1已完成，阶段2尚未核查"),
      "目标续跑主请求体未携带活跃目标最近判定现场"
    );
    assert(
      !goalContBody.includes(OLD_STAGE1_RAW_REPLY),
      "目标续跑主请求体不应携带压缩前的阶段 1 原文"
    );

    // ② 第 2 次完成判定请求窗口化：含目标原文 + 检查点摘要（标明此前已执行阶段）+ 阶段 2 证据，不含阶段 1 原文与旧工具输出
    assert(
      verdictBodies.length === 2,
      `应恰好发起 2 次完成判定请求（压缩请求未被误判分流），实际 ${verdictBodies.length}`
    );
    const verdict2Body = verdictBodies[1];
    assert(verdict2Body.includes(GOAL_TEXT), "第 2 次判定请求缺失目标原文");
    assert(
      verdict2Body.includes(GOAL_STAGE1_SUMMARY_FACT) &&
        verdict2Body.includes("此前已执行阶段"),
      "第 2 次判定请求缺失最新检查点阶段归纳摘要"
    );
    assert(
      verdict2Body.includes(NEW_STAGE2_TOOL_FACT) &&
        verdict2Body.includes(GOAL_STAGE2_FINAL_REPORT),
      "第 2 次判定请求缺失检查点之后的阶段 2 工具与回复证据"
    );
    assert(
      !verdict2Body.includes(OLD_STAGE1_RAW_REPLY),
      "第 2 次判定请求不应再包含检查点前的阶段 1 原文"
    );
    assert(
      !verdict2Body.includes(OLD_STAGE1_TOOL_SECRET),
      "第 2 次判定请求不应再包含检查点前的阶段 1 旧工具输出"
    );
    console.log(
      "[e2e] 任务 B：目标模式自动压缩与窗口化完成判定通过（旧轮原文与旧工具输出已隔离）"
    );

    // 5) 重启应用：零重放，目标「已完成」、检查点与两轮判定标记完整恢复
    const requestsBeforeRestart = requestCount();
    await closeApp(app);
    app = undefined;

    const reopened = await launchApp({ homeDir });
    app = reopened.app;
    window = reopened.window;
    await window
      .getByTestId("goal-progress-row")
      .and(window.locator('[data-goal-status="completed"]'))
      .waitFor({ timeout: 15_000 });
    await window
      .getByTestId("compact-checkpoint")
      .and(window.locator('[data-trigger="auto"]'))
      .first()
      .waitFor({ timeout: 10_000 });
    assert(
      (await window.getByTestId("goal-verification-marker").count()) === 2,
      "重启后目标两轮完成判定标记行应完整恢复"
    );
    assert(
      requestCount() === requestsBeforeRestart,
      "重启后不应重放任何对话、压缩或判定请求"
    );

    await closeApp(app);
    app = undefined;
    console.log(
      "[e2e] ADR 0047 低窗口自动压缩与目标模式窗口化判定全链路 E2E 通过 ✅"
    );
  } catch (error) {
    console.error("[e2e] auto-compact 全链路 E2E 失败 ❌", error);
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
