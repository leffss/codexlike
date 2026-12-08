import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import { buildGoalContinuationInput } from "../../src/goal/continuation";
import {
  goalSpentTokens,
  isGoalBudgetExceeded,
  taskUsageTokens,
} from "../../src/goal/budget";
import { GOAL_VERIFICATION_MARKER } from "../../src/goal/verifier";
import type { ProviderProfile } from "../../src/provider/provider-profile";
import { createTaskManager } from "../../src/task/manager";
import { createSqliteTaskStore } from "../../src/task/persistence";
import type { TaskEvent } from "../../src/task/types";
import type { ToolDefinition } from "../../src/tools/types";

function profileWithWindow(contextWindowTokens: number): ProviderProfile {
  return {
    id: "profile-goal-auto",
    name: "GoalAutoCompact",
    baseURL: "https://example.test/v1",
    apiKey: "sk-test",
    models: [{ id: "goal-model", contextWindowTokens }],
  };
}

function fakeClock() {
  let tick = 0;
  return () => {
    tick += 1;
    const min = Math.floor(tick / 60);
    const sec = tick % 60;
    return `2026-12-08T09:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000Z`;
  };
}

function usageObj(inputTokens?: number, outputTokens = 30) {
  return {
    inputTokens: {
      total: inputTokens,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: outputTokens,
      text: undefined,
      reasoning: undefined,
    },
  };
}

function textStream(
  text: string,
  inputTokens?: number,
  outputTokens = 40
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "text-start", id: "t1" });
      controller.enqueue({ type: "text-delta", id: "t1", delta: text });
      controller.enqueue({ type: "text-end", id: "t1" });
      controller.enqueue({
        type: "finish",
        usage: usageObj(inputTokens, outputTokens),
        finishReason: { unified: "stop", raw: "stop" },
      });
      controller.close();
    },
  });
}

function toolCallStream(
  calls: { id: string; name: string; input: Record<string, unknown> }[],
  inputTokens?: number,
  outputTokens = 30
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      for (const call of calls) {
        controller.enqueue({
          type: "tool-call",
          toolCallId: call.id,
          toolName: call.name,
          input: JSON.stringify(call.input),
        });
      }
      controller.enqueue({
        type: "finish",
        usage: usageObj(inputTokens, outputTokens),
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
      });
      controller.close();
    },
  });
}

function generateResult(text: string, inputTokens = 120, outputTokens = 50) {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: "stop" },
    usage: usageObj(inputTokens, outputTokens),
    warnings: [],
  };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part: { text?: string }) => part.text ?? "").join("");
  }
  return String(content);
}

async function collect(
  iterable: AsyncIterable<TaskEvent>
): Promise<TaskEvent[]> {
  const list: TaskEvent[] = [];
  for await (const event of iterable) {
    list.push(event);
  }
  return list;
}

const stores: ReturnType<typeof createSqliteTaskStore>[] = [];
function memoryStore() {
  const store = createSqliteTaskStore(":memory:");
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

describe("目标模式自动压缩与完成判定窗口化（ADR 0035 + ADR 0047）", () => {
  it("多轮续跑触发跨轮自动压缩后，续跑主请求与完成判定均只带最新检查点摘要与保留起点之后证据，且关键成果使判定通过并计入预算用量", async () => {
    const profile = profileWithWindow(6000);
    const persistence = memoryStore();
    const goalText = "完成两阶段重构并通过全部回归测试";

    const tools: ToolDefinition[] = [
      {
        name: "run_stage",
        description: "执行阶段检查",
        permission: "readonly",
        parameters: {
          type: "object",
          properties: { stage: { type: "number" } },
        },
        async execute(args) {
          const stage = (args as { stage: number }).stage;
          if (stage === 1) {
            return {
              output: `OLD_ROUND1_TOOL_OUTPUT ${"阶段1详细日志。".repeat(80)}`,
              isError: false,
            };
          }
          return {
            output: "POST_CP_ROUND2_TOOL_OUTPUT 阶段2全部 42 项回归测试通过",
            isError: false,
          };
        },
      },
    ];

    let streamStep = 0;
    let verdictStep = 0;
    const compactPrompts: string[] = [];
    const verdictPrompts: { system: string; user: string; tools: unknown }[] =
      [];

    const model = new MockLanguageModelV4({
      doStream: async () => {
        streamStep += 1;
        if (streamStep === 1) {
          return {
            stream: toolCallStream(
              [{ id: "s1-call", name: "run_stage", input: { stage: 1 } }],
              2200,
              30
            ),
          };
        }
        if (streamStep === 2) {
          return {
            stream: textStream(
              `OLD_ROUND1_ASSISTANT ${"第一阶段产出详细说明。".repeat(160)}`,
              4900,
              60
            ),
          };
        }
        if (streamStep === 3) {
          return {
            stream: toolCallStream(
              [{ id: "s2-call", name: "run_stage", input: { stage: 2 } }],
              180,
              30
            ),
          };
        }
        return {
          stream: textStream(
            "POST_CP_ROUND2_ASSISTANT 第二阶段与回归已全部完成",
            220,
            50
          ),
        };
      },
      doGenerate: async ({ prompt, tools: reqTools }) => {
        const system = textOf(prompt[0]?.content);
        const user = textOf(prompt[1]?.content);
        if (system.startsWith(GOAL_VERIFICATION_MARKER)) {
          verdictStep += 1;
          verdictPrompts.push({ system, user, tools: reqTools });
          if (verdictStep === 1) {
            return generateResult(
              JSON.stringify({
                passed: false,
                reason: "第一阶段已完成，第二阶段回归测试尚未执行",
                nextAction: "执行第二阶段并运行全部回归测试",
              }),
              150,
              40
            );
          }
          const hasStage1Summary = user.includes("STAGE1_SUMMARY_FACT");
          const hasStage2Evidence = user.includes("POST_CP_ROUND2_TOOL_OUTPUT");
          return generateResult(
            JSON.stringify({
              passed: hasStage1Summary && hasStage2Evidence,
              reason:
                hasStage1Summary && hasStage2Evidence
                  ? "结合检查点阶段1总结与阶段2实测证据，目标已达成"
                  : "缺少关键阶段证据",
              nextAction: "",
            }),
            160,
            45
          );
        }
        compactPrompts.push(user);
        return generateResult(
          [
            "## 目标与用户约束",
            `- ${goalText}`,
            "",
            "## 已完成工作与关键产物",
            "- STAGE1_SUMMARY_FACT：第一阶段核心模块改造已完成并通过初检",
            "",
            "## 关键决策与已排除路径",
            "- 采用增量迁移方案",
            "",
            "## 未决事项与下一步",
            "- 执行第二阶段并运行全部回归测试",
          ].join("\n"),
          240,
          75
        );
      },
    });

    const manager = createTaskManager({
      persistence,
      tools,
      languageModelFor: () => model,
      autoCompactEnabled: () => true,
      autoCompactThresholdPercent: () => 80,
      compactKeepRounds: () => 1,
      modelMaxRetries: () => 0,
      now: fakeClock(),
    });

    const task = manager.create({ workspacePath: "C:/work/demo" });
    manager.setGoal(task.id, goalText);
    manager.setGoalBudget(task.id, 10_000);

    // 第 1 轮工作（大上下文）+ 第 1 次完成判定（未通过）
    const round1Text = `${goalText}\nOLD_ROUND1_RAW_USER ${"背景约束明细。".repeat(180)}`;
    await collect(task.sendMessage({ text: round1Text, profile }));
    const v1 = await manager.verifyGoal(task.id, {
      profile,
      toolActivity: true,
    });
    expect(v1.kind).toBe("verified");
    if (v1.kind !== "verified") throw new Error("expected verified");
    expect(v1.verification.outcome).toBe("unpassed");

    // 第 1 次判定无检查点：走原有完整历史口径
    expect(verdictPrompts[0]!.user).toContain("【完整消息历史】");
    expect(verdictPrompts[0]!.user).toContain("OLD_ROUND1_RAW_USER");
    expect(verdictPrompts[0]!.user).toContain("OLD_ROUND1_TOOL_OUTPUT");

    // 第 2 轮目标续跑：触发跨轮自动压缩，再执行阶段 2 工具与回复
    const continuationText = buildGoalContinuationInput(
      manager.goal(task.id)!,
      {
        kind: "verification",
        verification: v1.verification,
      }
    );
    const round2Events = await collect(
      task.sendMessage({
        text: continuationText,
        profile,
        goalContinuation: true,
      })
    );
    expect(round2Events.some((e) => e.type === "compact-checkpoint")).toBe(
      true
    );
    expect(compactPrompts).toHaveLength(1);

    // 断言第 2 轮主模型请求：携带检查点摘要 + 活跃目标快照（含目标原文、迭代与最近判定）+ 续跑指令，不含旧轮原文
    const round2MainPrompt = JSON.stringify(model.doStreamCalls[2]?.prompt);
    expect(round2MainPrompt).toContain("STAGE1_SUMMARY_FACT");
    expect(round2MainPrompt).toContain(goalText);
    expect(round2MainPrompt).toContain(
      "第一阶段已完成，第二阶段回归测试尚未执行"
    );
    expect(round2MainPrompt).toContain("执行第二阶段并运行全部回归测试");
    expect(round2MainPrompt).not.toContain("OLD_ROUND1_RAW_USER");
    expect(round2MainPrompt).not.toContain("OLD_ROUND1_ASSISTANT");

    // 第 2 次完成判定：应按最新检查点窗口化读取
    const v2 = await manager.verifyGoal(task.id, {
      profile,
      toolActivity: true,
    });
    expect(v2.kind).toBe("verified");
    if (v2.kind !== "verified") throw new Error("expected verified");
    expect(v2.verification.outcome).toBe("passed");

    const secondVerdict = verdictPrompts[1]!;
    expect(secondVerdict.tools).toBeUndefined();
    expect(secondVerdict.system.startsWith(GOAL_VERIFICATION_MARKER)).toBe(
      true
    );
    expect(secondVerdict.user).toContain(goalText);
    expect(secondVerdict.user).toContain("STAGE1_SUMMARY_FACT");
    expect(secondVerdict.user).toContain("此前已执行阶段");
    expect(secondVerdict.user).toContain("POST_CP_ROUND2_TOOL_OUTPUT");
    expect(secondVerdict.user).toContain("POST_CP_ROUND2_ASSISTANT");
    expect(secondVerdict.user).toContain("【目标续跑】");
    // 旧轮次原文与旧工具输出严禁再进入判定请求
    expect(secondVerdict.user).not.toContain("OLD_ROUND1_RAW_USER");
    expect(secondVerdict.user).not.toContain("OLD_ROUND1_ASSISTANT");
    expect(secondVerdict.user).not.toContain("OLD_ROUND1_TOOL_OUTPUT");

    // 目标 token 预算对账：真实计入工作轮 + 自动压缩摘要 + 两次完成判定的全部任务用量
    const taskRecord = manager.list().find((t) => t.id === task.id)!;
    // input: 2200+4900+150+240+180+220+160 = 8050; output: 30+60+40+75+30+50+45 = 330 -> total = 8380
    expect(taskRecord.mainInputTokens).toBe(8050);
    expect(taskRecord.mainOutputTokens).toBe(330);
    const goalRecord = manager.goal(task.id)!;
    const totalUsage = taskUsageTokens(taskRecord);
    expect(goalSpentTokens(goalRecord, totalUsage)).toBe(8380);
    expect(isGoalBudgetExceeded(goalRecord, totalUsage)).toBe(false);
  });

  it("目标续跑单回合工具循环触发回合内检查点后，完成判定仅含最新回合内检查点摘要与 retainedFrom 之后的工具证据（不含被压入摘要的早期工具输出）", async () => {
    const profile = profileWithWindow(3200);
    const persistence = memoryStore();
    const goalText = "排查全部服务模块并确认最终健康检查通过";
    const pad = "模块巡检结论：依赖拓扑与接口状态校验正常。".repeat(6);

    const tools: ToolDefinition[] = [
      {
        name: "check_service",
        description: "检查服务模块",
        permission: "readonly",
        parameters: {
          type: "object",
          properties: { idx: { type: "number" } },
        },
        async execute(args) {
          const idx = (args as { idx: number }).idx;
          return {
            output: `SVC_CHECK_MARKER_${idx} ${pad}`,
            isError: false,
          };
        },
      },
    ];

    let streamStep = 0;
    const verdictPrompts: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async () => {
        streamStep += 1;
        if (streamStep <= 7) {
          return {
            stream: toolCallStream([
              {
                id: `svc-${streamStep}`,
                name: "check_service",
                input: { idx: streamStep },
              },
            ]),
          };
        }
        return {
          stream: textStream("FINAL_HEALTH_OK 所有服务健康检查通过"),
        };
      },
      doGenerate: async ({ prompt }) => {
        const system = textOf(prompt[0]?.content);
        const user = textOf(prompt[1]?.content);
        if (system.startsWith(GOAL_VERIFICATION_MARKER)) {
          verdictPrompts.push(user);
          return generateResult(
            JSON.stringify({
              passed:
                user.includes("INTRA_CP_SUMMARY_FACT") &&
                user.includes("SVC_CHECK_MARKER_7") &&
                user.includes("FINAL_HEALTH_OK"),
              reason: "回合内压缩摘要与最终巡检结果均已证实",
              nextAction: "",
            })
          );
        }
        return generateResult(
          [
            "## 目标与用户约束",
            `- ${goalText}`,
            "",
            "## 已完成工作与关键产物",
            "- INTRA_CP_SUMMARY_FACT：早期服务模块巡检全部完成",
            "",
            "## 关键决策与已排除路径",
            "- 无",
            "",
            "## 未决事项与下一步",
            "- 完成最后模块巡检并输出最终报告",
          ].join("\n")
        );
      },
    });

    const manager = createTaskManager({
      persistence,
      tools,
      languageModelFor: () => model,
      autoCompactEnabled: () => true,
      autoCompactThresholdPercent: () => 75,
      modelMaxRetries: () => 0,
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });
    manager.setGoal(task.id, goalText);

    const events = await collect(
      task.sendMessage({
        text: `${goalText} ${"详细验收要求说明。".repeat(120)}`,
        profile,
        goalContinuation: true,
      })
    );
    expect(events.at(-1)?.type).toBe("assistant-done");

    const checkpoints = manager.compactCheckpoints(task.id);
    expect(checkpoints.length).toBeGreaterThanOrEqual(1);
    const latestCp = checkpoints.at(-1)!;
    expect(latestCp.retainedFrom.boundary).toBe("intra-turn");

    const verified = await manager.verifyGoal(task.id, {
      profile,
      toolActivity: true,
    });
    expect(verified.kind).toBe("verified");
    if (verified.kind !== "verified") throw new Error("expected verified");
    expect(verified.verification.outcome).toBe("passed");

    const verdictInput = verdictPrompts[0]!;
    expect(verdictInput).toContain("INTRA_CP_SUMMARY_FACT");
    expect(verdictInput).toContain("SVC_CHECK_MARKER_7");
    expect(verdictInput).toContain("FINAL_HEALTH_OK");
    // 早期被压入回合内检查点的第 1 轮工具输出不再塞入判定请求
    expect(verdictInput).not.toContain("SVC_CHECK_MARKER_1");
  });

  it("自动压缩开关关闭时目标续跑不触发自动压缩；开启并多次压缩后完成判定始终只取最新检查点", async () => {
    const profile = profileWithWindow(6000);
    const persistence = memoryStore();
    const goalText = "分三阶段完成清理并确认结果";
    let autoEnabled = false;
    let streamCount = 0;
    let compactCount = 0;
    const verdictPrompts: string[] = [];

    const model = new MockLanguageModelV4({
      doStream: async () => {
        streamCount += 1;
        if (streamCount === 1) {
          return {
            stream: textStream(
              `STAGE1_RAW_REPLY ${"阶段一输出。".repeat(160)}`,
              4900,
              40
            ),
          };
        }
        if (streamCount === 2) {
          return {
            stream: textStream(
              `STAGE2_RAW_REPLY ${"阶段二输出。".repeat(160)}`,
              4950,
              40
            ),
          };
        }
        if (streamCount === 3) {
          return {
            stream: textStream(
              `STAGE2B_RAW_REPLY ${"阶段二补充输出。".repeat(180)}`,
              4950,
              40
            ),
          };
        }
        return {
          stream: textStream("STAGE3_FINAL_REPLY 阶段三全部完成", 300, 40),
        };
      },
      doGenerate: async ({ prompt }) => {
        const system = textOf(prompt[0]?.content);
        const user = textOf(prompt[1]?.content);
        if (system.startsWith(GOAL_VERIFICATION_MARKER)) {
          verdictPrompts.push(user);
          return generateResult(
            JSON.stringify({
              passed: true,
              reason: "最新检查点与阶段三结果齐备",
              nextAction: "",
            })
          );
        }
        compactCount += 1;
        return generateResult(
          [
            "## 目标与用户约束",
            `- ${goalText}`,
            "",
            "## 已完成工作与关键产物",
            `- CHECKPOINT_SUMMARY_V${compactCount}`,
            "",
            "## 关键决策与已排除路径",
            "- 无",
            "",
            "## 未决事项与下一步",
            "- 继续推进下一阶段",
          ].join("\n")
        );
      },
    });

    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      autoCompactEnabled: () => autoEnabled,
      autoCompactThresholdPercent: () => 80,
      compactKeepRounds: () => 1,
      modelMaxRetries: () => 0,
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });
    manager.setGoal(task.id, goalText);

    // 阶段 1 + 阶段 2（关闭自动压缩 → 零检查点）
    await collect(
      task.sendMessage({
        text: `STAGE1_RAW_USER ${"一阶段要求。".repeat(180)}`,
        profile,
      })
    );
    await collect(
      task.sendMessage({
        text: `STAGE2_RAW_USER ${"二阶段续跑。".repeat(180)}`,
        profile,
        goalContinuation: true,
      })
    );
    expect(manager.compactCheckpoints(task.id)).toHaveLength(0);

    // 先手动压缩一次生成 CP1，再推进一轮积累新内容，随后开启自动压缩跑阶段 3 触发 CP2
    await task.compact({ profile });
    expect(manager.compactCheckpoints(task.id)).toHaveLength(1);

    await collect(
      task.sendMessage({
        text: `STAGE2B_RAW_USER ${"阶段二补充续跑。".repeat(200)}`,
        profile,
        goalContinuation: true,
      })
    );
    expect(manager.compactCheckpoints(task.id)).toHaveLength(1);

    autoEnabled = true;
    await collect(
      task.sendMessage({
        text: `STAGE3_CONTINUATION ${"三阶段续跑说明。".repeat(220)}`,
        profile,
        goalContinuation: true,
      })
    );
    expect(manager.compactCheckpoints(task.id).length).toBeGreaterThanOrEqual(
      2
    );

    const verified = await manager.verifyGoal(task.id, { profile });
    expect(verified.kind).toBe("verified");
    const lastVerdict = verdictPrompts[0]!;
    expect(lastVerdict).toContain(`CHECKPOINT_SUMMARY_V${compactCount}`);
    expect(lastVerdict).toContain("STAGE3_FINAL_REPLY");
    expect(lastVerdict).not.toContain("STAGE1_RAW_USER");
    expect(lastVerdict).not.toContain("STAGE1_RAW_REPLY");
    expect(lastVerdict).not.toContain("STAGE2B_RAW_USER");
    expect(lastVerdict).not.toContain("CHECKPOINT_SUMMARY_V1");
  });
});
