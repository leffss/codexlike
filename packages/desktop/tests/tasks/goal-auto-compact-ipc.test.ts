import { describe, expect, it } from "vitest";

import {
  CONTINUATION_ANCHOR,
  FAILED,
  PASSED,
  ipcInvoke as invoke,
  setupGoalApp,
} from "./goal-harness";

describe("目标模式运行期自动压缩与预算对账（宿主 IPC 接缝，ADR 0035 + ADR 0047）", () => {
  it("续跑轮触发跨轮自动压缩后，续跑主请求与完成判定仅带最新检查点与后续证据，并正常判定通过", async () => {
    const app = await setupGoalApp({
      contextWindowTokens: 6000,
      autoCompactEnabled: () => true,
      autoCompactThresholdPercent: () => 80,
      compactKeepRounds: () => 1,
    });
    const task = await app.newTask("goal-auto-compact-ipc");
    const goalText = "完成目标两阶段并验证通过";

    await invoke("goal-set", task.id, goalText, {
      providerProfileId: app.profile.id,
    });
    const round1 = await app.hold(goalText);
    round1.write(`ROUND1_RAW_REPLY ${"首轮详细执行分析记录。".repeat(420)}`);
    round1.finish({ promptTokens: 4900, completionTokens: 120 });

    const verdict1 = await app.nextVerdict();
    verdict1.respond(FAILED, { promptTokens: 300, completionTokens: 40 });

    // 续跑轮发起前自动触发跨轮压缩（非流式 generateText）
    const compactReq = await app.holdWhere(
      (_text, body) => body.stream !== true
    );
    expect(app.activityOf(task.id)).toMatchObject({
      running: true,
      autoCompacting: true,
    });
    compactReq.json(
      [
        "## 目标与用户约束",
        `- ${goalText}`,
        "",
        "## 已完成工作与关键产物",
        "- IPC_STAGE1_SUMMARY：首轮分析与前置改造已完成",
        "",
        "## 关键决策与已排除路径",
        "- 无",
        "",
        "## 未决事项与下一步",
        "- 继续实现剩余步骤",
      ].join("\n"),
      { promptTokens: 400, completionTokens: 100 }
    );

    const continuation = await app.holdWhere((text) =>
      text.includes(CONTINUATION_ANCHOR)
    );
    const continuationBody = JSON.stringify(continuation.body);
    expect(continuationBody).toContain("IPC_STAGE1_SUMMARY");
    expect(continuationBody).toContain(goalText);
    expect(continuationBody).toContain("尚有步骤未完成");
    expect(continuationBody).not.toContain("ROUND1_RAW_REPLY");

    continuation.write("ROUND2_FINAL_REPLY 全部步骤已实现并通过");
    continuation.finish({ promptTokens: 500, completionTokens: 80 });

    const verdict2 = await app.nextVerdict();
    const verdict2Body = JSON.stringify(verdict2.body);
    expect(verdict2Body).toContain("IPC_STAGE1_SUMMARY");
    expect(verdict2Body).toContain("ROUND2_FINAL_REPLY");
    expect(verdict2Body).not.toContain("ROUND1_RAW_REPLY");
    expect(verdict2Body).not.toContain("建立任务-goal-auto-compact-ipc");

    verdict2.respond(PASSED, { promptTokens: 250, completionTokens: 30 });
    await app.idle(task.id);

    expect(app.goalOf(task.id)?.status).toBe("completed");
    expect(app.manager.compactCheckpoints(task.id)).toHaveLength(1);
    const record = app.manager.list().find((item) => item.id === task.id)!;
    // round1(4900+120) + verdict1(300+40) + autoCompact(400+100) + round2(500+80) + verdict2(250+30)
    expect(record.mainInputTokens).toBe(4900 + 300 + 400 + 500 + 250);
    expect(record.mainOutputTokens).toBe(120 + 40 + 100 + 80 + 30);
  }, 20_000);

  it("目标 token 预算对账准确计入自动压缩与完成判定的真实任务用量增量并在越线后转「预算受限」", async () => {
    const app = await setupGoalApp({
      contextWindowTokens: 6000,
      autoCompactEnabled: () => true,
      autoCompactThresholdPercent: () => 80,
      compactKeepRounds: () => 1,
    });
    const task = await app.newTask("goal-auto-compact-budget");
    const goalText = "在严格 token 预算内推进目标";

    await invoke("goal-set", task.id, goalText, {
      providerProfileId: app.profile.id,
    });
    // 预算 6000：首轮 5000 + 判定1 300 = 5300 < 6000（照常续跑）；
    // 续跑前自动压缩 500 + 续跑轮 400 + 判定2 200 = 6400 >= 6000（转预算受限）
    await invoke("goalSetBudget", task.id, 6000);

    const round1 = await app.hold(goalText);
    round1.write(`BUDGET_R1 ${"首轮内容详情记录。".repeat(420)}`);
    round1.finish({ promptTokens: 4900, completionTokens: 100 });

    const verdict1 = await app.nextVerdict();
    verdict1.respond(FAILED, { promptTokens: 250, completionTokens: 50 });

    const compactReq = await app.holdWhere(
      (_text, body) => body.stream !== true
    );
    compactReq.json(
      "## 目标与用户约束\n- 严格预算\n## 已完成工作与关键产物\n- 首轮完成\n## 关键决策与已排除路径\n- 无\n## 未决事项与下一步\n- 继续",
      { promptTokens: 400, completionTokens: 100 }
    );

    const continuation = await app.holdWhere((text) =>
      text.includes(CONTINUATION_ANCHOR)
    );
    continuation.write("续跑一轮");
    continuation.finish({ promptTokens: 350, completionTokens: 50 });

    const verdict2 = await app.nextVerdict();
    verdict2.respond(FAILED, { promptTokens: 150, completionTokens: 50 });
    await app.idle(task.id);

    expect(app.goalOf(task.id)?.status).toBe("budget-limited");
    expect(app.manager.compactCheckpoints(task.id)).toHaveLength(1);
    const record = app.manager.list().find((item) => item.id === task.id)!;
    expect((record.mainInputTokens ?? 0) + (record.mainOutputTokens ?? 0)).toBe(
      6400
    );
  }, 20_000);
});
