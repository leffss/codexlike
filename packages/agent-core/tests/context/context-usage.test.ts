import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_AUTO_COMPACT_ENABLED,
  DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT,
  computeContextUsage,
  createContextUsageTracker,
  estimateToolsSchemaTokens,
  shouldTriggerAutoCompact,
  type ProviderProfile,
  type ToolDefinition,
} from "../../src/index";
import {
  createAgentTask,
  createSqliteTaskStore,
  createTaskManager,
} from "../../src/node";
import type { TaskRecord } from "../../src/task/types";
import { fakeResourceSnapshot } from "../task/resource-fixture";

const profile: ProviderProfile = {
  id: "profile-1",
  name: "Mock",
  baseURL: "https://example.invalid/v1",
  apiKey: "sk-test",
  models: [{ id: "mock-model", contextWindowTokens: 100_000 }],
};

function makeRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task-1",
    title: "demo",
    workspacePath: "C:\\work\\demo",
    providerProfileId: null,
    model: null,
    status: "idle",
    workspaceMode: "local",
    projectId: null,
    workspaceOriginPath: null,
    approvalMode: "assist",
    archivedAt: null,
    createdAt: "2026-11-11T08:00:00.000Z",
    updatedAt: "2026-11-11T08:00:00.000Z",
    ...overrides,
  };
}

function streamWithUsage(
  text: string,
  inputTokens: number,
  outputTokens = 20
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "text-start", id: "t1" });
      controller.enqueue({ type: "text-delta", id: "t1", delta: text });
      controller.enqueue({ type: "text-end", id: "t1" });
      controller.enqueue({
        type: "finish",
        usage: {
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
        },
        finishReason: { unified: "stop" as const, raw: "stop" },
      });
      controller.close();
    },
  });
}

function toolCallStream(
  callId: string,
  toolName: string,
  input: string,
  inputTokens: number
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({
        type: "tool-call",
        toolCallId: callId,
        toolName,
        input,
      });
      controller.enqueue({
        type: "finish",
        usage: {
          inputTokens: {
            total: inputTokens,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: 15,
            text: undefined,
            reasoning: undefined,
          },
        },
        finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
      });
      controller.close();
    },
  });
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

describe("统一上下文用量（Context Usage 锚点校准与全量兜底）", () => {
  it("首次调用前使用包含系统提示、规范目录、工具定义与当前消息的全量估算兜底", () => {
    const persistence = memoryStore();
    const record = makeRecord();
    persistence.insertTask(record);

    const extraTool: ToolDefinition = {
      name: "custom_inspect",
      description: "检查工作区自定义诊断信息并返回详细报告".repeat(5),
      permission: "readonly",
      parameters: {
        type: "object",
        properties: {
          targetPath: { type: "string", description: "要检查的目标文件路径" },
          verbose: { type: "boolean", description: "是否返回完整诊断详情" },
        },
        required: ["targetPath"],
      },
      execute: async () => ({ output: "ok", isError: false }),
    };

    const taskWithoutExtra = createAgentTask({
      record,
      persistence,
      systemPrompt: "系统基础指令",
    });
    const taskWithExtra = createAgentTask({
      record,
      persistence,
      systemPrompt: "系统基础指令".repeat(20),
      tools: [extraTool],
    });

    const baseUsage = taskWithoutExtra.contextUsage();
    const richUsage = taskWithExtra.contextUsage();

    expect(baseUsage.source).toBe("estimated");
    expect(baseUsage.anchorInputTokens).toBeNull();
    expect(baseUsage.tokens).toBe(baseUsage.estimatedTokens);
    expect(baseUsage.overheadTokens).toBeGreaterThan(0);

    expect(richUsage.source).toBe("estimated");
    expect(richUsage.tokens).toBeGreaterThan(baseUsage.tokens);
    expect(richUsage.overheadTokens).toBeGreaterThan(baseUsage.overheadTokens);
    expect(estimateToolsSchemaTokens([extraTool])).toBeGreaterThan(0);
  });

  it("主执行模型返回有效 inputTokens 后校准锚点，后续新增助手输出与工具结果按增量叠加", async () => {
    const persistence = memoryStore();
    const record = makeRecord();
    persistence.insertTask(record);

    let callCount = 0;
    const midTurnSnapshots: ReturnType<
      ReturnType<typeof createAgentTask>["contextUsage"]
    >[] = [];

    const probeTool: ToolDefinition = {
      name: "echo_probe",
      description: "返回一段长结果用于验证锚点叠加",
      permission: "readonly",
      parameters: {
        type: "object",
        properties: { note: { type: "string" } },
      },
      execute: async () => ({
        output: "工具返回详细诊断日志：".repeat(60),
        isError: false,
      }),
    };

    const model = new MockLanguageModelV4({
      doStream: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            stream: toolCallStream(
              "call-1",
              "echo_probe",
              JSON.stringify({ note: "check" }),
              4_000
            ),
          };
        }
        return {
          stream: streamWithUsage("最终回答正文".repeat(15), 5_200, 80),
        };
      },
    });

    const task = createAgentTask({
      record,
      persistence,
      tools: [probeTool],
      languageModelFor: () => model,
    });

    for await (const event of task.sendMessage({ text: "开始排查", profile })) {
      if (event.type === "tool-result") {
        // 工具结果已落盘但尚未发起第二轮 streamText，此时锚点应为 4000
        midTurnSnapshots.push(task.contextUsage());
      }
    }

    expect(midTurnSnapshots).toHaveLength(1);
    expect(midTurnSnapshots[0]!.source).toBe("calibrated");
    expect(midTurnSnapshots[0]!.anchorInputTokens).toBe(4_000);

    // 回合结束后：主模型第二轮真实 inputTokens = 5_200，最终回答落库后继续按统一口径输出
    const afterTurn1 = task.contextUsage();
    expect(afterTurn1.source).toBe("calibrated");
    expect(afterTurn1.anchorInputTokens).toBe(5_200);
    expect(afterTurn1.tokens).toBeGreaterThan(0);

    // 再跑一轮纯文本对话（无工具调用），验证 anchorInputTokens + 助手回复增量精确累加
    const model2 = new MockLanguageModelV4({
      doStream: async () => ({
        stream: streamWithUsage("新增简短结论", 8_000, 30),
      }),
    });
    const task2 = createAgentTask({
      record: makeRecord({ id: "task-2" }),
      persistence: (() => {
        const p = memoryStore();
        p.insertTask(makeRecord({ id: "task-2" }));
        return p;
      })(),
      languageModelFor: () => model2,
    });
    for await (const _e of task2.sendMessage({ text: "纯文本问题", profile })) {
      // consume
    }
    const afterTextTurn = task2.contextUsage();
    expect(afterTextTurn.source).toBe("calibrated");
    expect(afterTextTurn.anchorInputTokens).toBe(8_000);
    // 8000（真实 inputTokens） + estimateTokens("新增简短结论")（4 tokens）= 8004
    expect(afterTextTurn.tokens).toBe(8_004);
  });

  it("辅助调用（compact 与 verifyGoal）计入任务用量，绝不覆盖主执行锚点；新检查点生成后重置锚点并统一前/后用量", async () => {
    const persistence = memoryStore();
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      compactKeepRounds: () => 1,
    });

    let streamInputTokens = 10_000;
    let generateKind: "verify" | "compact" = "verify";
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: streamWithUsage("好的，已记录。", streamInputTokens, 25),
      }),
      doGenerate: async () => {
        if (generateKind === "verify") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  passed: false,
                  reason: "还需补测",
                  nextAction: "继续验证",
                }),
              },
            ],
            finishReason: { unified: "stop" as const, raw: "stop" },
            usage: {
              inputTokens: {
                total: 77_777,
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
          };
        }
        return {
          content: [
            {
              type: "text",
              text: "## 目标与用户约束\n- 保留核心目标\n\n## 已完成工作与关键产物\n- 完成初轮排查\n\n## 关键决策与已排除路径\n- 无\n\n## 未决事项与下一步\n- 继续执行",
            },
          ],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: {
              total: 66_666,
              noCache: undefined,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 60, text: undefined, reasoning: undefined },
          },
          warnings: [],
        };
      },
    });

    const task = manager.create({ workspacePath: "C:\\work\\demo" });
    manager.setGoal(task.id, "完成上下文验证");

    // 跑 2 轮（第一轮长文本确保可压缩）
    streamInputTokens = 9_000;
    for await (const _e of task.sendMessage({
      text: "第1轮超长排查背景：".repeat(120),
      profile,
    })) {
      // consume
    }
    streamInputTokens = 12_000;
    for await (const _e of task.sendMessage({
      text: "第2轮继续确认",
      profile,
    })) {
      // consume
    }

    const beforeVerifyUsage = task.contextUsage();
    expect(beforeVerifyUsage.source).toBe("calibrated");
    expect(beforeVerifyUsage.anchorInputTokens).toBe(12_000);

    // 1) verifyGoal 返回 77_777 inputTokens：应入账到 TaskUsage，但绝不能覆盖主上下文锚点！
    generateKind = "verify";
    const verifyRes = await manager.verifyGoal(task.id, { profile });
    expect(verifyRes.kind).toBe("verified");
    expect(task.contextUsage()).toEqual(beforeVerifyUsage);
    expect(manager.contextUsage(task.id)).toEqual(beforeVerifyUsage);
    const afterVerifyRecord = manager.list().find((t) => t.id === task.id)!;
    expect(afterVerifyRecord.mainInputTokens).toBe(9_000 + 12_000 + 77_777);

    // 2) compact 返回 66_666 inputTokens：入账到 TaskUsage，但不把 66_666 当主锚点；
    //    新检查点使旧锚点失效，回退到全量估算，且 checkpoint.contextTokensBefore/After 与统一口径完全一致！
    generateKind = "compact";
    const compactRes = await task.compact({ profile });
    const afterCompactRecord = manager.list().find((t) => t.id === task.id)!;
    expect(afterCompactRecord.mainInputTokens).toBe(
      9_000 + 12_000 + 77_777 + 66_666
    );

    const afterCompactUsage = task.contextUsage();
    expect(afterCompactUsage.source).toBe("estimated");
    expect(afterCompactUsage.anchorInputTokens).toBeNull();
    expect(compactRes.checkpoint.contextTokensBefore).toBe(
      beforeVerifyUsage.tokens
    );
    expect(compactRes.checkpoint.contextTokensAfter).toBe(
      afterCompactUsage.tokens
    );
    expect(manager.contextUsage(task.id).tokens).toBe(afterCompactUsage.tokens);

    // 3) 压缩后的下一次主模型调用返回 3_500，锚点重新校准
    streamInputTokens = 3_500;
    for await (const _e of task.sendMessage({ text: "压缩后继续", profile })) {
      // consume
    }
    const recalibrated = task.contextUsage();
    expect(recalibrated.source).toBe("calibrated");
    expect(recalibrated.anchorInputTokens).toBe(3_500);
  });

  it("系统资源或工具表变化后旧锚点失效，自动回退全量估算", async () => {
    const persistence = memoryStore();
    let includeDynamicTool = false;
    let resourceText = "第一版规范";
    const dynamicTool: ToolDefinition = {
      name: "mcp_extra_tool",
      description: "动态启用的 MCP 工具说明".repeat(20),
      permission: "readonly",
      parameters: { type: "object", properties: { q: { type: "string" } } },
      execute: async () => ({ output: "ok", isError: false }),
    };

    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: streamWithUsage("收到", 6_000, 10),
      }),
    });

    const manager = createTaskManager({
      persistence,
      tools: () => (includeDynamicTool ? [dynamicTool] : []),
      resourcesFor: () => fakeResourceSnapshot(resourceText),
      languageModelFor: () => model,
    });
    const task = manager.create({ workspacePath: "C:\\work\\demo" });

    for await (const _e of task.sendMessage({ text: "你好", profile })) {
      // consume
    }
    expect(task.contextUsage().source).toBe("calibrated");
    expect(task.contextUsage().anchorInputTokens).toBe(6_000);

    // 工具表发生变化（如 MCP 工具启用）：旧锚点失效，回退全量估算
    includeDynamicTool = true;
    const afterToolChange = task.contextUsage();
    expect(afterToolChange.source).toBe("estimated");
    expect(afterToolChange.anchorInputTokens).toBeNull();

    // 恢复原工具表但传入变化后的资源快照（如磁盘 AGENTS.md 被修改）：同样回退全量估算
    includeDynamicTool = false;
    resourceText = "大幅扩展的新版规范内容".repeat(40);
    const afterResourceChange = manager.contextUsage(task.id, {
      resourceSnapshot: fakeResourceSnapshot(resourceText),
    });
    expect(afterResourceChange.source).toBe("estimated");
    expect(afterResourceChange.anchorInputTokens).toBeNull();
  });

  it("自动压缩阈值判断纯函数与执行设置默认值", () => {
    expect(DEFAULT_AUTO_COMPACT_ENABLED).toBe(true);
    expect(DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT).toBe(80);

    expect(
      shouldTriggerAutoCompact(80_000, 100_000, {
        enabled: true,
        thresholdPercent: 80,
      })
    ).toBe(true);
    expect(
      shouldTriggerAutoCompact(79_999, 100_000, {
        enabled: true,
        thresholdPercent: 80,
      })
    ).toBe(false);
    expect(
      shouldTriggerAutoCompact(95_000, 100_000, {
        enabled: false,
        thresholdPercent: 80,
      })
    ).toBe(false);

    // 独立 tracker 可供子代理（票 04）低开销复用
    const tracker = createContextUsageTracker();
    const initial = tracker.measure({
      overheadTokens: 100,
      overheadSignature: "v1",
      messagesTokens: 400,
      checkpointId: null,
    });
    expect(initial).toMatchObject({
      tokens: 500,
      source: "estimated",
      anchorInputTokens: null,
    });

    tracker.calibrate({
      inputTokens: 650,
      baselineEstimatedTokens: 500,
      overheadTokens: 100,
      overheadSignature: "v1",
      checkpointId: null,
      recordedAt: "2026-11-11T08:00:00.000Z",
    });

    const grown = tracker.measure({
      overheadTokens: 100,
      overheadSignature: "v1",
      messagesTokens: 700,
      checkpointId: null,
    });
    expect(grown).toMatchObject({
      tokens: 950, // 650 + (800 - 500)
      source: "calibrated",
      anchorInputTokens: 650,
    });

    // 上下文缩减（例如第一级工具存根折叠）时按校准比例平滑缩减，不会出现负增量偏差
    const shrunk = tracker.measure({
      overheadTokens: 100,
      overheadSignature: "v1",
      messagesTokens: 150,
      checkpointId: null,
    });
    expect(shrunk.source).toBe("calibrated");
    expect(shrunk.tokens).toBe(325); // 250 * (650 / 500)

    // computeContextUsage 无锚点纯函数入口
    expect(
      computeContextUsage({
        overheadTokens: 50,
        overheadSignature: "s",
        messagesTokens: 150,
        checkpointId: null,
        anchor: null,
      })
    ).toMatchObject({ tokens: 200, source: "estimated" });
  });

  it("冷态与热态上下文用量同口径一致：计划模式与子代理配置下 overhead 零漂移", async () => {
    const persistence = memoryStore();
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: streamWithUsage("方案已制定", 0, 10),
      }),
    });
    const resourceSnapshot = fakeResourceSnapshot("团队架构规范与目录说明");
    const subagents = {
      tools: [],
      settings: () => ({ maxConcurrent: 2 }),
      resolveModel: async () => null,
    };

    const manager1 = createTaskManager({
      persistence,
      subagents,
      resourcesFor: () => resourceSnapshot,
      languageModelFor: () => model,
    });
    const task = manager1.create({ workspacePath: "C:\\work\\plan-parity" });
    for await (const _e of task.sendMessage({
      text: "请制定重构方案",
      profile,
      collaborationMode: "plan",
    })) {
      // consume
    }
    const warmUsage = task.contextUsage({ resourceSnapshot });

    // 等价重启后的冷态 TaskManager（未调用 get 实例化）：应与热态完全一致（含 PLAN_MODE_POLICY 与 spawn_subagent schema）
    const manager2 = createTaskManager({
      persistence,
      subagents,
      resourcesFor: () => resourceSnapshot,
      languageModelFor: () => model,
    });
    const coldUsage = manager2.contextUsage(task.id, { resourceSnapshot });
    expect(coldUsage).toEqual(warmUsage);
    // 实例化后的热态空闲估算也与冷态完全一致
    const restoredWarmUsage = manager2
      .get(task.id)!
      .contextUsage({ resourceSnapshot });
    expect(restoredWarmUsage).toEqual(coldUsage);
  });
});
