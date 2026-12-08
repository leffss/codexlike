import type { ModelMessage, ToolModelMessage } from "ai";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import {
  createContextUsageTracker,
  estimateModelMessagesTokens,
} from "../../src/context/context-usage";
import {
  createTurnAutoCompactController,
  deterministicEmergencySlim,
  flattenTurnMessages,
  foldToolRoundOutputs,
  type TurnContextState,
  type TurnToolRound,
  type TurnToolRoundCallMeta,
} from "../../src/task/turn-auto-compact";

function makeToolRound(params: {
  roundId: string;
  providerCallId: string;
  toolName?: string;
  arguments?: string;
  output: string;
  isError?: boolean;
  snapshotRef?: string;
  resultSaveStatus?: "saved" | "failed";
  withImage?: boolean;
}): TurnToolRound {
  const toolName = params.toolName ?? "read_file";
  const argsJson = params.arguments ?? '{"path":"src/app.ts"}';
  const snapshot = params.snapshotRef
    ? {
        ref: params.snapshotRef,
        outputBytes: Buffer.byteLength(params.output, "utf8"),
        argumentBytes: Buffer.byteLength(argsJson, "utf8"),
        completeness: "complete" as const,
        captureState: "complete" as const,
      }
    : undefined;
  const meta: TurnToolRoundCallMeta = {
    providerCallId: params.providerCallId,
    hostCallId: `host-${params.providerCallId}`,
    toolName,
    arguments: argsJson,
    output: params.output,
    isError: params.isError ?? false,
    ...(snapshot ? { snapshot } : {}),
    ...(params.resultSaveStatus
      ? { resultSaveStatus: params.resultSaveStatus }
      : {}),
    ...(params.withImage ? { hasImages: true } : {}),
  };
  const assistantMessage: ModelMessage = {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: params.providerCallId,
        toolName,
        input: JSON.parse(argsJson) as Record<string, unknown>,
      },
    ],
  };
  const toolMessage: ToolModelMessage = {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: params.providerCallId,
        toolName,
        output: params.withImage
          ? {
              type: "content",
              value: [
                { type: "text", text: params.output },
                {
                  type: "file",
                  data: {
                    type: "data",
                    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
                  },
                  mediaType: "image/png",
                },
              ],
            }
          : { type: "text", value: params.output },
      },
    ],
  };
  return {
    toolRoundId: params.roundId,
    assistantMessages: [assistantMessage],
    toolMessage,
    calls: [meta],
  };
}

function collectToolPairs(messages: readonly ModelMessage[]) {
  const callIds: string[] = [];
  const resultIds: string[] = [];
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part.type === "tool-call") callIds.push(part.toolCallId);
      if (part.type === "tool-result") resultIds.push(part.toolCallId);
    }
  }
  return { callIds, resultIds };
}

function summaryModel(summaryText: string) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: summaryText }],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: {
        inputTokens: {
          total: 120,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: {
          total: 40,
          text: undefined,
          reasoning: undefined,
        },
      },
      warnings: [],
    }),
  });
}

describe("turn-auto-compact 深模块（单回合两级减负 + 冷却 + 确定性降级）", () => {
  it("第一级存根折叠：保留最近 3 轮不动，折叠更早大输出保留 ref、无快照不编造 ref、剥离旧图二进制", () => {
    const bigOutput = "export const line = 'payload';\n".repeat(120);
    const rounds: TurnToolRound[] = [
      makeToolRound({
        roundId: "r1",
        providerCallId: "p1",
        toolName: "read_file",
        arguments: '{"path":"src/old.ts"}',
        output: bigOutput,
        snapshotRef: "snap-1",
        resultSaveStatus: "saved",
      }),
      makeToolRound({
        roundId: "r2",
        providerCallId: "p2",
        toolName: "browser_screenshot",
        arguments: '{"fullPage":true}',
        output: "整页截图已保存：C:\\shots\\old.png（PNG，18 KB）",
        snapshotRef: "snap-2",
        resultSaveStatus: "saved",
        withImage: true,
      }),
      makeToolRound({
        roundId: "r3",
        providerCallId: "p3",
        toolName: "run_terminal_command",
        arguments: '{"command":"pnpm test"}',
        output: `FAIL: broken assertion\n${"log line\n".repeat(100)}`,
        isError: true,
        resultSaveStatus: "failed",
      }),
      // 最近 3 轮保持原样
      makeToolRound({
        roundId: "r4",
        providerCallId: "p4",
        output: bigOutput,
        snapshotRef: "snap-4",
        resultSaveStatus: "saved",
      }),
      makeToolRound({
        roundId: "r5",
        providerCallId: "p5",
        output: "短结果 ok",
        snapshotRef: "snap-5",
        resultSaveStatus: "saved",
      }),
      makeToolRound({
        roundId: "r6",
        providerCallId: "p6",
        output: bigOutput,
        snapshotRef: "snap-6",
        resultSaveStatus: "saved",
      }),
    ];

    const result = foldToolRoundOutputs(rounds, { keepRecentRounds: 3 });
    expect(result.foldedCalls).toBe(3);
    expect(result.strippedImages).toBe(1);

    // 原始输入数组不被原地改写
    const origR1Part = rounds[0]!.toolMessage.content[0]!;
    expect(
      origR1Part.type === "tool-result" &&
        origR1Part.output.type === "text" &&
        origR1Part.output.value
    ).toBe(bigOutput);

    // r1 折叠带 ref 与 read_tool_result 提示
    const r1Part = result.rounds[0]!.toolMessage.content[0]!;
    expect(r1Part.type).toBe("tool-result");
    if (r1Part.type === "tool-result" && r1Part.output.type === "text") {
      expect(r1Part.output.value).toContain("read_file");
      expect(r1Part.output.value).toContain("src/old.ts");
      expect(r1Part.output.value).toContain("snap-1");
      expect(r1Part.output.value).toContain("read_tool_result");
      expect(r1Part.output.value.length).toBeLessThan(bigOutput.length / 4);
    } else {
      throw new Error("expected folded text output");
    }

    // r2 剥离内联图片二进制，仅保留纯文本路径说明与快照 ref
    const r2Part = result.rounds[1]!.toolMessage.content[0]!;
    expect(r2Part.type).toBe("tool-result");
    if (r2Part.type === "tool-result") {
      expect(r2Part.output.type).toBe("text");
      if (r2Part.output.type === "text") {
        expect(r2Part.output.value).toContain("C:\\shots\\old.png");
        expect(r2Part.output.value).toContain("snap-2");
        expect(r2Part.output.value).not.toContain("iVBORw0KGgo");
      }
    }

    // r3 快照保存失败：不编造 ref，保留失败状态与节选
    const r3Part = result.rounds[2]!.toolMessage.content[0]!;
    if (r3Part.type === "tool-result" && r3Part.output.type === "text") {
      expect(r3Part.output.value).toContain("失败");
      expect(r3Part.output.value).not.toContain("read_tool_result");
      expect(r3Part.output.value).toContain("FAIL: broken assertion");
    } else {
      throw new Error("expected folded text output for r3");
    }

    // 最近 3 轮保持原样
    const r4Part = result.rounds[3]!.toolMessage.content[0]!;
    if (r4Part.type === "tool-result" && r4Part.output.type === "text") {
      expect(r4Part.output.value).toBe(bigOutput);
    }

    // 配对 100% 保持一致
    const flattened = flattenTurnMessages({
      prefixMessages: [],
      triggerMessage: { role: "user", content: "检查代码" },
      toolRounds: result.rounds,
    });
    const pairs = collectToolPairs(flattened);
    expect(pairs.callIds).toEqual(pairs.resultIds);
    expect(pairs.callIds).toEqual(["p1", "p2", "p3", "p4", "p5", "p6"]);
  });

  it("控制器：第一级折叠后回落至安全恢复线以下时零模型调用直接返回", async () => {
    const model = summaryModel("## 目标与用户约束\n- 不应调用");
    const tracker = createContextUsageTracker();
    const controller = createTurnAutoCompactController({
      contextWindowTokens: 3000,
      model: () => model,
      maxRetries: 0,
    });

    const big = "const value = 1234567890;\n".repeat(90); // ~600 tokens each
    const state: TurnContextState = {
      prefixMessages: [],
      triggerMessage: { role: "user", content: "排查全部文件" },
      toolRounds: [
        makeToolRound({
          roundId: "r1",
          providerCallId: "p1",
          output: big,
          snapshotRef: "s1",
          resultSaveStatus: "saved",
        }),
        makeToolRound({
          roundId: "r2",
          providerCallId: "p2",
          output: big,
          snapshotRef: "s2",
          resultSaveStatus: "saved",
        }),
        makeToolRound({
          roundId: "r3",
          providerCallId: "p3",
          output: big,
          snapshotRef: "s3",
          resultSaveStatus: "saved",
        }),
        makeToolRound({
          roundId: "r4",
          providerCallId: "p4",
          output: "short-4",
          snapshotRef: "s4",
          resultSaveStatus: "saved",
        }),
        makeToolRound({
          roundId: "r5",
          providerCallId: "p5",
          output: "short-5",
          snapshotRef: "s5",
          resultSaveStatus: "saved",
        }),
        makeToolRound({
          roundId: "r6",
          providerCallId: "p6",
          output: "short-6",
          snapshotRef: "s6",
          resultSaveStatus: "saved",
        }),
      ],
    };

    const outcome = await controller.relieveMidTurn({
      state,
      roundNumber: 6,
      enabled: true,
      thresholdPercent: 80,
      overheadTokens: 600,
      measureUsage: (candidate) =>
        tracker.measure({
          overheadTokens: 600,
          overheadSignature: "sig",
          messagesTokens: estimateModelMessagesTokens(
            flattenTurnMessages(candidate)
          ),
          checkpointId: null,
        }),
    });

    expect(outcome.kind).toBe("tier1");
    expect(model.doGenerateCalls).toHaveLength(0);
    if (outcome.kind === "tier1") {
      expect(outcome.foldedCalls).toBe(3);
      expect(outcome.usageAfter.tokens).toBeLessThan(Math.floor(3000 * 0.7));
    }
  });

  it("控制器：第一级后仍超水位则触发第二级摘要，严格保持工具配对并进入冷却防死循环", async () => {
    const model = summaryModel(
      "## 目标与用户约束\n- 持续排查\n## 已完成工作与关键产物\n- 已查完前两轮\n## 关键决策与已排除路径\n- 无\n## 未决事项与下一步\n- 继续"
    );
    const tracker = createContextUsageTracker();
    const phases: string[] = [];
    const controller = createTurnAutoCompactController({
      contextWindowTokens: 4000,
      model: () => model,
      maxRetries: 0,
      cooldownRounds: 3,
    });

    const big = "日志内容记录一长串细节。".repeat(80);
    const state: TurnContextState = {
      prefixMessages: [
        { role: "user", content: `早期历史：${big}` },
        { role: "assistant", content: `早期回复：${big}` },
      ],
      triggerMessage: { role: "user", content: "当前任务指令" },
      toolRounds: [
        makeToolRound({
          roundId: "r1",
          providerCallId: "p1",
          output: "r1 输出",
          snapshotRef: "s1",
          resultSaveStatus: "saved",
        }),
        makeToolRound({
          roundId: "r2",
          providerCallId: "p2",
          output: "r2 输出",
          snapshotRef: "s2",
          resultSaveStatus: "saved",
        }),
      ],
    };

    const outcome = await controller.relieveMidTurn({
      state,
      roundNumber: 2,
      enabled: true,
      thresholdPercent: 80,
      overheadTokens: 3150, // 模拟较大系统提示，压缩后仍略超 80%（3200）以检验冷却
      measureUsage: (candidate) =>
        tracker.measure({
          overheadTokens: 3150,
          overheadSignature: "sig",
          messagesTokens: estimateModelMessagesTokens(
            flattenTurnMessages(candidate)
          ),
          checkpointId: null,
        }),
      getLiveSnapshotText: () => "### 当前工作计划\n- [in_progress] 核对配置",
      onPhaseStart: () => {
        phases.push("start");
      },
      onPhaseEnd: (result) => {
        phases.push(`end:${result}`);
      },
    });

    expect(outcome.kind).toBe("tier2");
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(phases).toEqual(["start", "end:checkpoint"]);

    if (outcome.kind === "tier2") {
      const flattened = flattenTurnMessages(outcome.state);
      const pairs = collectToolPairs(flattened);
      expect(pairs.callIds).toEqual(pairs.resultIds);
      expect(pairs.callIds.length).toBeGreaterThanOrEqual(1);
      // 保留本轮起始触发输入与活跃现场快照
      expect(JSON.stringify(flattened)).toContain("当前任务指令");
      expect(JSON.stringify(flattened)).toContain("核对配置");
      expect(JSON.stringify(flattened)).not.toContain("早期历史：");

      // 下一轮仍在高水位（overhead=3000 + 新增少量 > 3200），但受冷却保护不再重复调摘要模型
      const nextState: TurnContextState = {
        ...outcome.state,
        toolRounds: [
          ...outcome.state.toolRounds,
          makeToolRound({
            roundId: "r3",
            providerCallId: "p3",
            output: "小增量",
            snapshotRef: "s3",
            resultSaveStatus: "saved",
          }),
        ],
      };
      const second = await controller.relieveMidTurn({
        state: nextState,
        roundNumber: 3,
        enabled: true,
        thresholdPercent: 80,
        overheadTokens: 3150,
        measureUsage: (candidate) =>
          tracker.measure({
            overheadTokens: 3150,
            overheadSignature: "sig",
            messagesTokens: estimateModelMessagesTokens(
              flattenTurnMessages(candidate)
            ),
            checkpointId: null,
          }),
      });
      expect(second.kind).toBe("cooldown-skipped");
      expect(model.doGenerateCalls).toHaveLength(1);
    }
  });

  it("第二级摘要非中断失败时回退确定性紧急瘦身，按整轮边界裁剪并保留活跃现场；最小必需超窗才报错", async () => {
    const failingModel = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new APICallError({
          message: "Rate limited",
          url: "https://example.test",
          requestBodyValues: {},
          statusCode: 429,
          isRetryable: false,
        });
      },
    });
    const tracker = createContextUsageTracker();
    const controller = createTurnAutoCompactController({
      contextWindowTokens: 2000,
      model: () => failingModel,
      maxRetries: 0,
    });

    const bigTurn = "历史背景内容非常冗长。".repeat(120);
    const state: TurnContextState = {
      prefixMessages: [
        { role: "user", content: `第一轮问：${bigTurn}` },
        { role: "assistant", content: `第一轮答：${bigTurn}` },
        { role: "user", content: "第二轮短问" },
        { role: "assistant", content: "第二轮短答" },
      ],
      triggerMessage: { role: "user", content: "本轮目标" },
      toolRounds: [
        makeToolRound({
          roundId: "r1",
          providerCallId: "p1",
          output: "工具输出数据\n".repeat(120),
          snapshotRef: "s1",
          resultSaveStatus: "saved",
        }),
      ],
    };

    const outcome = await controller.relieveMidTurn({
      state,
      roundNumber: 1,
      enabled: true,
      thresholdPercent: 80,
      overheadTokens: 300,
      measureUsage: (candidate) =>
        tracker.measure({
          overheadTokens: 300,
          overheadSignature: "sig",
          messagesTokens: estimateModelMessagesTokens(
            flattenTurnMessages(candidate)
          ),
          checkpointId: null,
        }),
      getLiveSnapshotText: () => "### 存活终端会话\n- sessionId=term-1",
    });

    expect(outcome.kind).toBe("fallback");
    if (outcome.kind === "fallback") {
      const flattened = flattenTurnMessages(outcome.state);
      const text = JSON.stringify(flattened);
      expect(text).toContain("emergency-context-trim");
      expect(text).toContain("sessionId=term-1");
      expect(text).toContain("本轮目标");
      // 最早超长整轮被裁掉，工具输出折叠保留快照 ref
      expect(text).not.toContain("第一轮问：");
      expect(text).toContain("s1");
      expect(outcome.estimatedTokens).toBeLessThan(2000);
      const pairs = collectToolPairs(flattened);
      expect(pairs.callIds).toEqual(pairs.resultIds);
    }

    // 最小必需单轮请求本身超出窗口时返回 exceedsWindow=true
    const impossible = deterministicEmergencySlim(
      {
        prefixMessages: [],
        triggerMessage: { role: "user", content: "超大单条".repeat(800) },
        toolRounds: [],
      },
      {
        overheadTokens: 400,
        contextWindowTokens: 1000,
        thresholdTokens: 800,
      }
    );
    expect(impossible.exceedsWindow).toBe(true);
  });

  it("第一级严格保留最近 3 轮工具结果不动；折叠后降至触发水位以下（即使高于安全恢复线）即直接跳过第二级", async () => {
    const model = summaryModel("## 目标与用户约束\n- 不应调用");
    const tracker = createContextUsageTracker();
    // 窗口 4000，触发水位 80% = 3200，安全恢复线 70% = 2800
    const controller = createTurnAutoCompactController({
      contextWindowTokens: 4000,
      model: () => model,
      maxRetries: 0,
    });

    const bigOld = "export const oldPayload = 'abcdefghij1234567890';\n".repeat(
      60
    ); // ~750 tokens
    const bigRecent =
      "export const recentPayload = '0987654321zyxwvutsrq';\n".repeat(55); // ~720 tokens
    // overhead(1550) + r1(750) + r2(720) + r3(250) + r4(250) ≈ 3520 >= 3200
    // 折叠 r1（~750 → ~70）后 ≈ 2840：严格低于触发水位 3200，但高于安全恢复线 2800！
    const state: TurnContextState = {
      prefixMessages: [],
      triggerMessage: { role: "user", content: "检查最近三轮" },
      toolRounds: [
        makeToolRound({
          roundId: "r1",
          providerCallId: "p1",
          output: bigOld,
          snapshotRef: "s1",
          resultSaveStatus: "saved",
        }),
        makeToolRound({
          roundId: "r2",
          providerCallId: "p2",
          output: bigRecent,
          snapshotRef: "s2",
          resultSaveStatus: "saved",
        }),
        makeToolRound({
          roundId: "r3",
          providerCallId: "p3",
          output: "RECENT_ROUND_3_RAW ".repeat(40),
          snapshotRef: "s3",
          resultSaveStatus: "saved",
        }),
        makeToolRound({
          roundId: "r4",
          providerCallId: "p4",
          output: "RECENT_ROUND_4_RAW ".repeat(40),
          snapshotRef: "s4",
          resultSaveStatus: "saved",
        }),
      ],
    };

    const outcome = await controller.relieveMidTurn({
      state,
      roundNumber: 4,
      enabled: true,
      thresholdPercent: 80,
      overheadTokens: 1550,
      measureUsage: (candidate) =>
        tracker.measure({
          overheadTokens: 1550,
          overheadSignature: "sig",
          messagesTokens: estimateModelMessagesTokens(
            flattenTurnMessages(candidate)
          ),
          checkpointId: null,
        }),
    });

    expect(outcome.kind).toBe("tier1");
    expect(model.doGenerateCalls).toHaveLength(0);
    if (outcome.kind === "tier1") {
      // 仅折叠更早的 r1，最近 3 轮（r2/r3/r4）保持原样未折叠
      expect(outcome.foldedCalls).toBe(1);
      expect(outcome.usageAfter.tokens).toBeLessThan(3200);
      expect(outcome.usageAfter.tokens).toBeGreaterThanOrEqual(2800);
      const r1Part = outcome.state.toolRounds[0]!.toolMessage.content[0]!;
      const r2Part = outcome.state.toolRounds[1]!.toolMessage.content[0]!;
      const r3Part = outcome.state.toolRounds[2]!.toolMessage.content[0]!;
      const r4Part = outcome.state.toolRounds[3]!.toolMessage.content[0]!;
      expect(
        r1Part.type === "tool-result" &&
          r1Part.output.type === "text" &&
          r1Part.output.value
      ).toContain("[已折叠旧工具输出]");
      expect(
        r2Part.type === "tool-result" &&
          r2Part.output.type === "text" &&
          r2Part.output.value
      ).toBe(bigRecent);
      expect(
        r3Part.type === "tool-result" &&
          r3Part.output.type === "text" &&
          r3Part.output.value
      ).toContain("RECENT_ROUND_3_RAW");
      expect(
        r4Part.type === "tool-result" &&
          r4Part.output.type === "text" &&
          r4Part.output.value
      ).toContain("RECENT_ROUND_4_RAW");
    }
  });

  it("前序检查点 keptRounds=0（仅有 priorSummary 无新前序历史）且本轮工具轮次不足切分时，不调用摘要模型且不落盘 0-compacted 检查点", async () => {
    const model = summaryModel("## 目标与用户约束\n- 融合摘要");
    const tracker = createContextUsageTracker();
    const committed: unknown[] = [];
    const controller = createTurnAutoCompactController({
      contextWindowTokens: 3000,
      model: () => model,
      maxRetries: 0,
      tier2KeepRecentRounds: 2,
    });

    const priorSummary =
      "## 目标与用户约束\n- 前序 keptRounds=0 摘要\n## 已完成工作与关键产物\n- 无\n## 关键决策与已排除路径\n- 无\n## 未决事项与下一步\n- 继续";
    // 仅有 1 轮工具且无 priorTimelineItems：无可归纳的新内容，绝不调用 LLM 或提交 0-compacted 检查点
    const singleRoundState: TurnContextState = {
      prefixMessages: [
        {
          role: "user",
          content: `<compact-summary>\n以下是本任务此前对话历史的压缩摘要：\n${priorSummary}\n</compact-summary>`,
        },
      ],
      triggerMessage: { role: "user", content: "继续执行" },
      toolRounds: [
        makeToolRound({
          roundId: "r1",
          providerCallId: "p1",
          output: "大输出数据内容\n".repeat(120),
          snapshotRef: "s1",
          resultSaveStatus: "saved",
        }),
      ],
      priorSummary,
    };

    const singleOutcome = await controller.relieveMidTurn({
      state: singleRoundState,
      roundNumber: 1,
      enabled: true,
      thresholdPercent: 80,
      overheadTokens: 1850,
      measureUsage: (candidate) =>
        tracker.measure({
          overheadTokens: 1850,
          overheadSignature: "sig",
          messagesTokens: estimateModelMessagesTokens(
            flattenTurnMessages(candidate)
          ),
          checkpointId: "cp-prev-zero",
        }),
      buildPriorTimelineItems: () => [],
      onCommitTier2: (payload) => {
        committed.push(payload);
      },
    });

    expect(model.doGenerateCalls).toHaveLength(0);
    expect(committed).toHaveLength(0);
    expect(singleOutcome.kind).toBe("tier1");

    // 推进至 2 轮工具（仍 <= tier2KeepRecentRounds=2）：应切分出 r1 作为 olderRounds 融合 priorSummary，而非提交空 timelineItems
    controller.resetCooldown();
    const twoRoundsState: TurnContextState = {
      ...singleRoundState,
      toolRounds: [
        makeToolRound({
          roundId: "r1",
          providerCallId: "p1",
          output: "第一轮较大工具输出内容\n".repeat(90),
          snapshotRef: "s1",
          resultSaveStatus: "saved",
        }),
        makeToolRound({
          roundId: "r2",
          providerCallId: "p2",
          output: "第二轮输出",
          snapshotRef: "s2",
          resultSaveStatus: "saved",
        }),
      ],
    };

    const twoOutcome = await controller.relieveMidTurn({
      state: twoRoundsState,
      roundNumber: 2,
      enabled: true,
      thresholdPercent: 80,
      overheadTokens: 1700,
      measureUsage: (candidate) =>
        tracker.measure({
          overheadTokens: 1700,
          overheadSignature: "sig",
          messagesTokens: estimateModelMessagesTokens(
            flattenTurnMessages(candidate)
          ),
          checkpointId: "cp-prev-zero",
        }),
      buildPriorTimelineItems: () => [],
      onCommitTier2: (payload) => {
        committed.push(payload);
      },
    });

    expect(twoOutcome.kind).toBe("tier2");
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(committed).toHaveLength(1);
    if (twoOutcome.kind === "tier2") {
      expect(twoOutcome.olderRounds).toHaveLength(1);
      expect(twoOutcome.olderRounds[0]?.toolRoundId).toBe("r1");
      expect(twoOutcome.keptRounds).toHaveLength(1);
      expect(twoOutcome.keptRounds[0]?.toolRoundId).toBe("r2");
    }
  });
});
