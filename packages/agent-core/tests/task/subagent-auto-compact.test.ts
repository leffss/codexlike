import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import type { ProviderProfile } from "../../src/provider/provider-profile";
import { createTaskManager } from "../../src/task/manager";
import { createSqliteTaskStore } from "../../src/task/persistence";
import type { TaskEvent } from "../../src/task/types";
import type { ToolDefinition } from "../../src/tools/types";

function profileWithWindow(
  id: string,
  modelId: string,
  contextWindowTokens?: number
): ProviderProfile {
  return {
    id,
    name: id,
    baseURL: "https://example.test/v1",
    apiKey: "sk-test",
    models: [
      contextWindowTokens === undefined
        ? { id: modelId }
        : { id: modelId, contextWindowTokens },
    ],
  };
}

function fakeClock() {
  let tick = 0;
  return () => `2026-12-08T09:00:${String(++tick).padStart(2, "0")}.000Z`;
}

function usageObj(inputTokens?: number, outputTokens = 20) {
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
  outputTokens = 24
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

function extractToolPairs(prompt: unknown): {
  callIds: string[];
  resultIds: string[];
} {
  const callIds: string[] = [];
  const resultIds: string[] = [];
  if (!Array.isArray(prompt)) return { callIds, resultIds };
  for (const msg of prompt) {
    if (
      typeof msg !== "object" ||
      msg === null ||
      !Array.isArray((msg as { content?: unknown }).content)
    )
      continue;
    for (const part of (msg as { content: Record<string, unknown>[] })
      .content) {
      if (part.type === "tool-call" && typeof part.toolCallId === "string") {
        callIds.push(part.toolCallId);
      }
      if (part.type === "tool-result" && typeof part.toolCallId === "string") {
        resultIds.push(part.toolCallId);
      }
    }
  }
  return { callIds, resultIds };
}

function reasoningAndToolStream(
  reasoning: string,
  text: string,
  calls: { id: string; name: string; input: Record<string, unknown> }[],
  inputTokens?: number,
  outputTokens = 20
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      if (reasoning) {
        controller.enqueue({ type: "reasoning-start", id: "r1" });
        controller.enqueue({
          type: "reasoning-delta",
          id: "r1",
          delta: reasoning,
        });
        controller.enqueue({ type: "reasoning-end", id: "r1" });
      }
      if (text) {
        controller.enqueue({ type: "text-start", id: "t1" });
        controller.enqueue({ type: "text-delta", id: "t1", delta: text });
        controller.enqueue({ type: "text-end", id: "t1" });
      }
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

async function collect(
  iterable: AsyncIterable<TaskEvent>
): Promise<TaskEvent[]> {
  const list: TaskEvent[] = [];
  for await (const event of iterable) {
    list.push(event);
  }
  return list;
}

describe("子代理长工具循环静默两级自动减负与用量记账（ADR 0047）", () => {
  it("按子代理独立模型窗口触发第一级零成本存根折叠并支持 read_tool_result 补读；关闭自动压缩时不触发", async () => {
    const mainProfile = profileWithWindow("main-p", "main-huge", 128_000);
    const subProfile = profileWithWindow("sub-p", "sub-small", 4_800);
    const persistence = memoryStore();

    const bigPayload1 = `SUB_SECRET_HEAD_1\n${"const subRow1 = 'abcdefghij1234567890';\n".repeat(120)}SUB_SECRET_TAIL_1`;
    const bigPayload2 = `SUB_SECRET_HEAD_2\n${"const subRow2 = '0987654321zyxwvutsrq';\n".repeat(120)}SUB_SECRET_TAIL_2`;

    const fetchBlobTool: ToolDefinition = {
      name: "fetch_blob",
      description: "返回大块调研数据",
      permission: "readonly",
      parameters: {
        type: "object",
        properties: { tag: { type: "string" } },
      },
      async execute(args) {
        const tag = (args as { tag?: string }).tag;
        if (tag === "big1") return { output: bigPayload1, isError: false };
        if (tag === "big2") return { output: bigPayload2, isError: false };
        if (tag === "small3") {
          return {
            output: `中等输出-${tag} ${"sub_context_pad_item ".repeat(30)}`,
            isError: false,
          };
        }
        return {
          output: `中等输出-${tag} ${"sub_context_pad_item ".repeat(90)}`,
          isError: false,
        };
      },
    };

    // 第一阶段：自动压缩关闭时，即使子代理模型窗口很小，也不折叠旧大输出
    let autoCompactEnabled = false;
    let mainStep = 0;
    const mainModel = new MockLanguageModelV4({
      doStream: async () => {
        mainStep += 1;
        if (mainStep === 1 || mainStep === 3) {
          return {
            stream: toolCallStream([
              {
                id: `spawn-${mainStep}`,
                name: "spawn_subagent",
                input: { task: `调研大数据批次-${mainStep}` },
              },
            ]),
          };
        }
        return { stream: textStream(`主任务完成-${mainStep}`) };
      },
    });

    let subStep = 0;
    let capturedRef = "";
    const subModel = new MockLanguageModelV4({
      doStream: async (options) => {
        subStep += 1;
        // 第一次委派（autoCompactEnabled = false）：4 轮工具后输出报告
        if (subStep === 1) {
          return {
            stream: toolCallStream([
              { id: "d1-c1", name: "fetch_blob", input: { tag: "big1" } },
            ]),
          };
        }
        if (subStep === 2) {
          return {
            stream: toolCallStream([
              { id: "d1-c2", name: "fetch_blob", input: { tag: "big2" } },
            ]),
          };
        }
        if (subStep === 3) {
          return {
            stream: toolCallStream([
              { id: "d1-c3", name: "fetch_blob", input: { tag: "small3" } },
            ]),
          };
        }
        if (subStep === 4) {
          return {
            stream: toolCallStream([
              { id: "d1-c4", name: "fetch_blob", input: { tag: "small4" } },
            ]),
          };
        }
        if (subStep === 5) {
          return { stream: textStream("关闭开关时的报告") };
        }

        // 第二次委派（autoCompactEnabled = true）：第 4 轮后触发 Tier-1 存根折叠（保最近 3 轮不动）并补读
        if (subStep === 6) {
          return {
            stream: toolCallStream([
              { id: "d2-c1", name: "fetch_blob", input: { tag: "big1" } },
            ]),
          };
        }
        if (subStep === 7) {
          return {
            stream: toolCallStream([
              { id: "d2-c2", name: "fetch_blob", input: { tag: "big2" } },
            ]),
          };
        }
        if (subStep === 8) {
          return {
            stream: toolCallStream([
              { id: "d2-c3", name: "fetch_blob", input: { tag: "small3" } },
            ]),
          };
        }
        if (subStep === 9) {
          return {
            stream: toolCallStream([
              { id: "d2-c4", name: "fetch_blob", input: { tag: "small4" } },
            ]),
          };
        }
        if (subStep === 10) {
          const promptText = JSON.stringify(options.prompt);
          const match = /ref=([0-9a-f-]+)/i.exec(promptText);
          capturedRef = match?.[1] ?? "";
          return {
            stream: toolCallStream([
              {
                id: "d2-c5",
                name: "read_tool_result",
                input: { ref: capturedRef, offset: 0, limit: 2048 },
              },
            ]),
          };
        }
        return { stream: textStream("已通过快照补读并产出报告") };
      },
      doGenerate: async () => {
        throw new Error("Tier-1 足以释放空间时不应发起子代理摘要模型请求");
      },
    });

    const manager = createTaskManager({
      persistence,
      tools: [fetchBlobTool],
      languageModelFor: () => mainModel,
      subagents: {
        tools: [fetchBlobTool],
        languageModelFor: () => subModel,
        settings: () => ({ maxConcurrent: 3 }),
        resolveModel: async () => ({ profile: subProfile, model: "sub-small" }),
        autoCompactEnabled: () => autoCompactEnabled,
        autoCompactThresholdPercent: () => 80,
      },
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/sub-tier1" });

    // 1) 自动压缩关闭：旧大输出原文完整保留在子代理第 5 次请求的 prompt 中
    await collect(
      task.sendMessage({ text: "先关闭自动压缩跑一次", profile: mainProfile })
    );
    const disabledPrompt = JSON.stringify(subModel.doStreamCalls[4]?.prompt);
    expect(disabledPrompt).toContain("SUB_SECRET_HEAD_1");
    expect(disabledPrompt).not.toContain("[已折叠旧工具输出]");

    // 2) 开启自动压缩：主模型窗口很大（128k），但子代理按独立模型窗口（5.4k）在第 4 轮后触发第一级折叠
    autoCompactEnabled = true;
    const events = await collect(
      task.sendMessage({ text: "开启自动压缩再跑一次", profile: mainProfile })
    );

    expect(subModel.doGenerateCalls).toHaveLength(0);
    expect(mainModel.doGenerateCalls).toHaveLength(0);
    expect(events.some((e) => e.type === "compact-checkpoint")).toBe(false);
    expect(events.some((e) => e.type === "auto-compact-start")).toBe(false);
    expect(events.some((e) => e.type === "auto-compact-end")).toBe(false);
    expect(persistence.listCompactCheckpoints(task.id)).toHaveLength(0);

    // 第 10 次调用（第二轮委派的第 5 步）中，较早大输出 big1 已折叠为带 ref 的存根，最近 3 轮原样保留
    const foldedPrompt = JSON.stringify(subModel.doStreamCalls[9]?.prompt);
    expect(foldedPrompt).toContain("[已折叠旧工具输出]");
    expect(foldedPrompt).toContain("read_tool_result");
    expect(foldedPrompt).not.toContain("SUB_SECRET_HEAD_1");
    expect(foldedPrompt).toContain("SUB_SECRET_HEAD_2");
    expect(capturedRef).not.toBe("");

    // 第 11 次调用收到 read_tool_result 补读回来的子代理快照原内容
    const afterReadPrompt = JSON.stringify(subModel.doStreamCalls[10]?.prompt);
    expect(afterReadPrompt).toContain("SUB_SECRET_HEAD_1");
  });

  it("子代理配置为跟随主任务模型（resolveModel 返回 null）时，按主任务当前模型窗口触发减负；未配置窗口时回退默认窗口不误触发", async () => {
    const mainSmallProfile = profileWithWindow("main-p", "main-small", 4_800);
    const defaultWindowProfile = profileWithWindow(
      "default-p",
      "custom-unknown-model"
    );
    const persistence = memoryStore();
    const bigPayload1 = `FOLLOW_MAIN_ROUND1\n${"const followRow1 = '1234567890abcdefghij';\n".repeat(120)}FOLLOW_END_1`;
    const bigPayload2 = `FOLLOW_MAIN_ROUND2\n${"const followRow2 = 'abcdefghij1234567890';\n".repeat(120)}FOLLOW_END_2`;

    const fetchTool: ToolDefinition = {
      name: "fetch_blob",
      description: "返回大块数据",
      permission: "readonly",
      parameters: { type: "object", properties: { tag: { type: "string" } } },
      async execute(args) {
        const tag = (args as { tag?: string }).tag;
        if (tag === "big1") return { output: bigPayload1, isError: false };
        if (tag === "big2") return { output: bigPayload2, isError: false };
        if (tag === "small3") {
          return {
            output: `中等-${tag} ${"follow_pad_item ".repeat(30)}`,
            isError: false,
          };
        }
        return {
          output: `中等-${tag} ${"follow_pad_item ".repeat(110)}`,
          isError: false,
        };
      },
    };

    let mainStep = 0;
    const mainModel = new MockLanguageModelV4({
      doStream: async () => {
        mainStep += 1;
        if (mainStep === 1 || mainStep === 3) {
          return {
            stream: toolCallStream([
              {
                id: `m-spawn-${mainStep}`,
                name: "spawn_subagent",
                input: { task: `跟随主模型调研-${mainStep}` },
              },
            ]),
          };
        }
        return { stream: textStream(`主任务完成-${mainStep}`) };
      },
    });

    let subStep = 0;
    const subModel = new MockLanguageModelV4({
      doStream: async () => {
        subStep += 1;
        const roundInRun = ((subStep - 1) % 5) + 1;
        if (roundInRun === 1) {
          return {
            stream: toolCallStream([
              {
                id: `f-${subStep}-c1`,
                name: "fetch_blob",
                input: { tag: "big1" },
              },
            ]),
          };
        }
        if (roundInRun === 2) {
          return {
            stream: toolCallStream([
              {
                id: `f-${subStep}-c2`,
                name: "fetch_blob",
                input: { tag: "big2" },
              },
            ]),
          };
        }
        if (roundInRun === 3) {
          return {
            stream: toolCallStream([
              {
                id: `f-${subStep}-c3`,
                name: "fetch_blob",
                input: { tag: "small3" },
              },
            ]),
          };
        }
        if (roundInRun === 4) {
          return {
            stream: toolCallStream([
              {
                id: `f-${subStep}-c4`,
                name: "fetch_blob",
                input: { tag: "small4" },
              },
            ]),
          };
        }
        return { stream: textStream(`跟随主模型子代理报告-${subStep}`) };
      },
    });

    const manager = createTaskManager({
      persistence,
      tools: [fetchTool],
      languageModelFor: () => mainModel,
      autoCompactEnabled: () => true,
      autoCompactThresholdPercent: () => 80,
      subagents: {
        tools: [fetchTool],
        languageModelFor: () => subModel,
        settings: () => ({ maxConcurrent: 3 }),
        resolveModel: async () => null,
      },
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/sub-follow" });

    // 1) 主模型小窗口 5.4k：第 4 轮后较早大输出被折叠，最近 3 轮大输出保持原样
    await collect(
      task.sendMessage({
        text: "委派给跟随主模型的子代理",
        profile: mainSmallProfile,
      })
    );

    const fifthSubPrompt = JSON.stringify(subModel.doStreamCalls[4]?.prompt);
    expect(fifthSubPrompt).toContain("[已折叠旧工具输出]");
    expect(fifthSubPrompt).not.toContain("FOLLOW_MAIN_ROUND1");
    expect(fifthSubPrompt).toContain("FOLLOW_MAIN_ROUND2");
    expect(subModel.doGenerateCalls).toHaveLength(0);

    // 2) 主模型未配置窗口（回退默认 128k）：同等规模不触发折叠
    await collect(
      task.sendMessage({
        text: "使用未配置窗口的自定义模型再委派一次",
        profile: defaultWindowProfile,
      })
    );

    const tenthSubPrompt = JSON.stringify(subModel.doStreamCalls[9]?.prompt);
    expect(tenthSubPrompt).not.toContain("[已折叠旧工具输出]");
    expect(tenthSubPrompt).toContain("FOLLOW_MAIN_ROUND1");
    expect(tenthSubPrompt).toContain("FOLLOW_MAIN_ROUND2");
    expect(subModel.doGenerateCalls).toHaveLength(0);
  });

  it("第二级静默结构化交接：保留委派说明、子代理自身完整工作计划与最近配对工具轮次，剔除早期原始输出，记账与记录严格隔离", async () => {
    const mainProfile = profileWithWindow("main-p", "main-big", 128_000);
    const subProfile = profileWithWindow("sub-p", "sub-tight", 5_600);
    const persistence = memoryStore();

    const makeLargeOutput = (tag: string) =>
      `RAW_OUTPUT_${tag}\n${`const payload_${tag} = '0123456789abcdef0123456789abcdef';\n`.repeat(140)}END_${tag}`;

    const fetchTool: ToolDefinition = {
      name: "fetch_blob",
      description: "抓取调研内容",
      permission: "readonly",
      parameters: { type: "object", properties: { tag: { type: "string" } } },
      async execute(args) {
        const tag = (args as { tag?: string }).tag ?? "x";
        return { output: makeLargeOutput(tag), isError: false };
      },
    };

    // 构造超过 1024 字节的子代理工作计划（验证不受 previewToolArguments 截断影响）
    const subPlanSteps = [
      {
        content: "SUB_STEP_1_DONE：扫描认证入口与会话存储实现细节",
        status: "completed",
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        content: `SUB_STEP_MID_${idx + 1}：核对子模块 ${idx + 1} 的边界条件与错误返回格式并记录证据路径`,
        status: "completed",
      })),
      {
        content: "SUB_STEP_ACTIVE：核验权限校验链路与重放保护",
        status: "in_progress",
      },
      {
        content: "SUB_STEP_TAIL_OVER_1KB：输出最终中文审计报告",
        status: "pending",
      },
    ];
    expect(
      Buffer.byteLength(JSON.stringify({ steps: subPlanSteps }), "utf8")
    ).toBeGreaterThan(1024);

    let mainStep = 0;
    const mainModel = new MockLanguageModelV4({
      doStream: async () => {
        mainStep += 1;
        if (mainStep === 1) {
          // 主任务先维护自己的工作计划，验证绝不泄漏进子代理活跃现场快照
          return {
            stream: toolCallStream(
              [
                {
                  id: "main-plan-1",
                  name: "update_plan",
                  input: {
                    steps: [
                      {
                        content: "MAIN_PLAN_DO_NOT_LEAK",
                        status: "in_progress",
                      },
                    ],
                  },
                },
              ],
              1_500,
              40
            ),
          };
        }
        if (mainStep === 2) {
          return {
            stream: toolCallStream(
              [
                {
                  id: "main-spawn-1",
                  name: "spawn_subagent",
                  input: {
                    task: "DELEGATION_PROMPT_UNIQUE: 审计支付与权限核心模块并给出结论",
                  },
                },
              ],
              1_600,
              30
            ),
          };
        }
        return { stream: textStream("主任务汇总子代理报告完成", 1_700, 35) };
      },
    });

    let subStep = 0;
    const subModel = new MockLanguageModelV4({
      doStream: async () => {
        subStep += 1;
        if (subStep === 1) {
          return {
            stream: reasoningAndToolStream(
              "SUB_REASONING_R1",
              "SUB_TEXT_R1",
              [
                {
                  id: "s-plan-1",
                  name: "update_plan",
                  input: { steps: subPlanSteps },
                },
                {
                  id: "s-blob-1",
                  name: "fetch_blob",
                  input: { tag: "R1" },
                },
              ],
              1_000,
              20
            ),
          };
        }
        if (subStep === 2) {
          return {
            stream: reasoningAndToolStream(
              "SUB_REASONING_R2",
              "SUB_TEXT_R2",
              [{ id: "s-blob-2", name: "fetch_blob", input: { tag: "R2" } }],
              2_000,
              20
            ),
          };
        }
        if (subStep === 3) {
          return {
            stream: reasoningAndToolStream(
              "SUB_REASONING_R3",
              "SUB_TEXT_R3",
              [{ id: "s-blob-3", name: "fetch_blob", input: { tag: "R3" } }],
              3_800,
              20
            ),
          };
        }
        return { stream: textStream("SUB_FINAL_REPORT_OK", 900, 25) };
      },
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: [
              "## 目标与用户约束",
              "- 完成支付与权限核心模块审计",
              "## 已完成工作与关键产物",
              "- 已完成 R1/R2 阶段证据扫描",
              "## 关键决策与已排除路径",
              "- SUB_HANDOFF_DECISION_KEY：保留核心审计结论",
              "## 未决事项与下一步",
              "- 基于最近工具结果输出最终报告",
            ].join("\n"),
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: usageObj(600, 150),
        warnings: [],
      }),
    });

    const manager = createTaskManager({
      persistence,
      tools: [fetchTool],
      languageModelFor: () => mainModel,
      subagents: {
        tools: [fetchTool],
        languageModelFor: () => subModel,
        settings: () => ({ maxConcurrent: 3 }),
        resolveModel: async () => ({ profile: subProfile, model: "sub-tight" }),
        autoCompactEnabled: () => true,
        autoCompactThresholdPercent: () => 75,
      },
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/sub-tier2" });

    const events = await collect(
      task.sendMessage({
        text: "请委派子代理审计核心模块",
        profile: mainProfile,
      })
    );

    // 1) 触发了第二级子代理内部摘要，且完全静默（不写主检查点、不发主压缩事件）
    expect(subModel.doGenerateCalls).toHaveLength(1);
    expect(mainModel.doGenerateCalls).toHaveLength(0);
    expect(persistence.listCompactCheckpoints(task.id)).toHaveLength(0);
    expect(events.some((e) => e.type === "compact-checkpoint")).toBe(false);
    expect(events.some((e) => e.type === "auto-compact-start")).toBe(false);
    expect(events.some((e) => e.type === "auto-compact-end")).toBe(false);

    // 2) 第二级压缩后的下一轮请求体：携带结构化摘要、委派说明、子代理完整工作计划与配对工具轮次，剔除早期原始输出，不混入主任务计划
    const postTier2Prompt = subModel.doStreamCalls[3]?.prompt;
    const postTier2Text = JSON.stringify(postTier2Prompt);
    expect(postTier2Text).toContain("<compact-summary>");
    expect(postTier2Text).toContain("SUB_HANDOFF_DECISION_KEY");
    expect(postTier2Text).toContain("DELEGATION_PROMPT_UNIQUE");
    expect(postTier2Text).toContain("<active-context-snapshot>");
    expect(postTier2Text).toContain("### 当前工作计划");
    expect(postTier2Text).toContain("[completed] SUB_STEP_1_DONE");
    expect(postTier2Text).toContain("[in_progress] SUB_STEP_ACTIVE");
    expect(postTier2Text).toContain("[pending] SUB_STEP_TAIL_OVER_1KB");
    expect(postTier2Text).not.toContain("MAIN_PLAN_DO_NOT_LEAK");
    expect(postTier2Text).not.toContain("RAW_OUTPUT_R1");

    const pairs = extractToolPairs(postTier2Prompt);
    expect(pairs.callIds.length).toBeGreaterThanOrEqual(1);
    expect(pairs.callIds).toEqual(pairs.resultIds);

    // 3) 账目隔离：子代理内部摘要消耗计入 subagentInputTokens / subagentOutputTokens，主任务账目与上下文锚点不受污染
    const storedTask = persistence.listTasks().find((t) => t.id === task.id)!;
    expect(storedTask.subagentInputTokens).toBe(
      1_000 + 2_000 + 3_800 + 900 + 600
    );
    expect(storedTask.subagentOutputTokens).toBe(20 + 20 + 20 + 25 + 150);
    expect(storedTask.mainInputTokens).toBe(1_500 + 1_600 + 1_700);
    expect(storedTask.mainOutputTokens).toBe(40 + 30 + 35);
    expect(task.contextUsage().anchorInputTokens).toBe(1_700);

    // 4) 子代理记录（ADR 0021）全程完整保留零删减
    const subSnapshots = manager.subagents(task.id);
    expect(subSnapshots).toHaveLength(1);
    const snapshot = subSnapshots[0]!;
    expect(snapshot.record.status).toBe("completed");
    expect(snapshot.messages.map((m) => m.content)).toEqual([
      "SUB_TEXT_R1",
      "SUB_TEXT_R2",
      "SUB_TEXT_R3",
      "SUB_FINAL_REPORT_OK",
    ]);
    expect(snapshot.messages.map((m) => m.reasoning)).toEqual([
      "SUB_REASONING_R1",
      "SUB_REASONING_R2",
      "SUB_REASONING_R3",
      undefined,
    ]);
    expect(snapshot.toolCalls.map((c) => c.toolName)).toEqual([
      "update_plan",
      "fetch_blob",
      "fetch_blob",
      "fetch_blob",
    ]);
    expect(snapshot.toolCalls[1]?.output).toContain("RAW_OUTPUT_R1");
  });

  it("子代理第二级压缩后若因高基线仍处水位附近，推进冷却保护避免每轮重复调用摘要模型", async () => {
    const mainProfile = profileWithWindow("main-p", "main-big", 128_000);
    const subProfile = profileWithWindow("sub-p", "sub-cool", 3_000);
    const persistence = memoryStore();

    const heavyDelegation = `COOLDOWN_DELEGATION ${"委派约束详情与背景说明。".repeat(120)}`;
    const tool: ToolDefinition = {
      name: "fetch_step",
      description: "返回数据",
      permission: "readonly",
      parameters: { type: "object", properties: { size: { type: "string" } } },
      async execute(args) {
        const size = (args as { size?: string }).size;
        if (size === "big") {
          return {
            output: `BIG_${"x".repeat(3200)}`,
            isError: false,
          };
        }
        return { output: "ok-small", isError: false };
      },
    };

    let mainStep = 0;
    const mainModel = new MockLanguageModelV4({
      doStream: async () => {
        mainStep += 1;
        if (mainStep === 1) {
          return {
            stream: toolCallStream([
              {
                id: "mc-1",
                name: "spawn_subagent",
                input: { task: heavyDelegation },
              },
            ]),
          };
        }
        return { stream: textStream("主任务结束") };
      },
    });

    let subStep = 0;
    const subModel = new MockLanguageModelV4({
      doStream: async () => {
        subStep += 1;
        if (subStep === 1) {
          return {
            stream: toolCallStream(
              [{ id: "cd-1", name: "fetch_step", input: { size: "big" } }],
              2_100
            ),
          };
        }
        if (subStep === 2) {
          return {
            stream: toolCallStream(
              [{ id: "cd-2", name: "fetch_step", input: { size: "big" } }],
              2_500
            ),
          };
        }
        // 第 3、4 轮仅产出极小输出，但仍维持高基线（触发冷却，不应连续再调 doGenerate）
        if (subStep === 3) {
          return {
            stream: toolCallStream(
              [{ id: "cd-3", name: "fetch_step", input: { size: "small" } }],
              2_350
            ),
          };
        }
        if (subStep === 4) {
          return {
            stream: toolCallStream(
              [{ id: "cd-4", name: "fetch_step", input: { size: "small" } }],
              2_400
            ),
          };
        }
        return { stream: textStream("冷却期未空转，正常完成") };
      },
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: "## 目标与用户约束\n- 约束\n## 已完成工作与关键产物\n- 完成首阶段\n## 关键决策与已排除路径\n- 无\n## 未决事项与下一步\n- 继续",
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: usageObj(500, 60),
        warnings: [],
      }),
    });

    const manager = createTaskManager({
      persistence,
      tools: [tool],
      languageModelFor: () => mainModel,
      subagents: {
        tools: [tool],
        languageModelFor: () => subModel,
        settings: () => ({ maxConcurrent: 3 }),
        resolveModel: async () => ({ profile: subProfile, model: "sub-cool" }),
        autoCompactEnabled: () => true,
        autoCompactThresholdPercent: () => 75,
      },
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/sub-cooldown" });

    await collect(
      task.sendMessage({ text: "测试子代理冷却", profile: mainProfile })
    );

    expect(subModel.doGenerateCalls).toHaveLength(1);
    expect(subModel.doStreamCalls).toHaveLength(5);
  });

  it("子代理内部摘要请求遇非中断故障时回退确定性紧急瘦身，保留委派说明与子代理计划并顺利产出最终报告", async () => {
    const mainProfile = profileWithWindow("main-p", "main-big", 128_000);
    const subProfile = profileWithWindow("sub-p", "sub-fallback", 5_600);
    const persistence = memoryStore();

    const makeLargeOutput = (tag: string) =>
      `FALLBACK_RAW_${tag}\n${`const item_${tag} = 'abcdef0123456789abcdef0123456789';\n`.repeat(140)}FALLBACK_END_${tag}`;

    const fetchTool: ToolDefinition = {
      name: "fetch_blob",
      description: "读取大结果",
      permission: "readonly",
      parameters: { type: "object", properties: { tag: { type: "string" } } },
      async execute(args) {
        const tag = (args as { tag?: string }).tag ?? "x";
        return { output: makeLargeOutput(tag), isError: false };
      },
    };

    let mainStep = 0;
    const mainModel = new MockLanguageModelV4({
      doStream: async () => {
        mainStep += 1;
        if (mainStep === 1) {
          return {
            stream: toolCallStream([
              {
                id: "fb-spawn",
                name: "spawn_subagent",
                input: { task: "FALLBACK_DELEGATION: 收集故障日志并汇总" },
              },
            ]),
          };
        }
        return { stream: textStream("主任务成功接收子代理降级报告") };
      },
    });

    let subStep = 0;
    const subModel = new MockLanguageModelV4({
      doStream: async () => {
        subStep += 1;
        if (subStep === 1) {
          return {
            stream: toolCallStream(
              [
                {
                  id: "fb-plan",
                  name: "update_plan",
                  input: {
                    steps: [
                      { content: "FALLBACK_PLAN_STEP_1", status: "completed" },
                      {
                        content: "FALLBACK_PLAN_STEP_2",
                        status: "in_progress",
                      },
                    ],
                  },
                },
                { id: "fb-1", name: "fetch_blob", input: { tag: "R1" } },
              ],
              1_200
            ),
          };
        }
        if (subStep === 2) {
          return {
            stream: toolCallStream(
              [{ id: "fb-2", name: "fetch_blob", input: { tag: "R2" } }],
              2_200
            ),
          };
        }
        if (subStep === 3) {
          return {
            stream: toolCallStream(
              [{ id: "fb-3", name: "fetch_blob", input: { tag: "R3" } }],
              3_900
            ),
          };
        }
        return { stream: textStream("EMERGENCY_SLIM_FINAL_REPORT") };
      },
      doGenerate: async () => {
        throw new APICallError({
          message: "上游摘要服务暂时不可用",
          url: "https://example.test/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 503,
          isRetryable: false,
        });
      },
    });

    const manager = createTaskManager({
      persistence,
      tools: [fetchTool],
      languageModelFor: () => mainModel,
      modelMaxRetries: () => 0,
      subagents: {
        tools: [fetchTool],
        languageModelFor: () => subModel,
        settings: () => ({ maxConcurrent: 3 }),
        modelMaxRetries: () => 0,
        resolveModel: async () => ({
          profile: subProfile,
          model: "sub-fallback",
        }),
        autoCompactEnabled: () => true,
        autoCompactThresholdPercent: () => 75,
      },
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/sub-fallback" });

    const events = await collect(
      task.sendMessage({ text: "委派并测试摘要故障降级", profile: mainProfile })
    );

    expect(subModel.doGenerateCalls).toHaveLength(1);
    expect(subModel.doStreamCalls).toHaveLength(4);

    // 紧急瘦身后的请求：带 <emergency-context-trim>、子代理工作计划快照、原始委派说明，且已折叠全部旧大输出
    const afterFallbackPrompt = JSON.stringify(
      subModel.doStreamCalls[3]?.prompt
    );
    expect(afterFallbackPrompt).toContain("<emergency-context-trim>");
    expect(afterFallbackPrompt).toContain("FALLBACK_DELEGATION");
    expect(afterFallbackPrompt).toContain("FALLBACK_PLAN_STEP_1");
    expect(afterFallbackPrompt).toContain("FALLBACK_PLAN_STEP_2");
    expect(afterFallbackPrompt).toContain("[已折叠旧工具输出]");
    expect(afterFallbackPrompt).not.toContain("FALLBACK_RAW_R1");

    // 委派任务继续顺利产出最终报告，不报错崩溃
    const reportEvent = events.find((e) => e.type === "subagent-report");
    expect(reportEvent).toBeDefined();
    if (reportEvent?.type === "subagent-report") {
      expect(reportEvent.ok).toBe(true);
      expect(reportEvent.report).toContain("EMERGENCY_SLIM_FINAL_REPORT");
    }
    expect(persistence.listCompactCheckpoints(task.id)).toHaveLength(0);
    expect(manager.subagents(task.id)[0]?.record.status).toBe("completed");
    expect(manager.subagents(task.id)[0]?.toolCalls).toHaveLength(4);
  });

  it("父任务触发 AbortSignal 时，子代理正在进行的内部摘要压缩随委派立即中止且不回退继续生成", async () => {
    const mainProfile = profileWithWindow("main-p", "main-big", 128_000);
    const subProfile = profileWithWindow("sub-p", "sub-abort", 5_600);
    const persistence = memoryStore();

    const makeLargeOutput = (tag: string) =>
      `ABORT_RAW_${tag}\n${`const abortRow_${tag} = '1234567890abcdef1234567890abcdef';\n`.repeat(140)}ABORT_END_${tag}`;

    const fetchTool: ToolDefinition = {
      name: "fetch_blob",
      description: "读取大结果",
      permission: "readonly",
      parameters: { type: "object", properties: { tag: { type: "string" } } },
      async execute(args) {
        const tag = (args as { tag?: string }).tag ?? "x";
        return { output: makeLargeOutput(tag), isError: false };
      },
    };

    const controller = new AbortController();
    let resolveSummaryStarted!: () => void;
    const summaryStarted = new Promise<void>((resolve) => {
      resolveSummaryStarted = resolve;
    });
    let summarySignalAborted = false;

    let mainStep = 0;
    const mainModel = new MockLanguageModelV4({
      doStream: async () => {
        mainStep += 1;
        if (mainStep === 1) {
          return {
            stream: toolCallStream([
              {
                id: "ab-spawn",
                name: "spawn_subagent",
                input: { task: "执行可中断的长循环调研" },
              },
            ]),
          };
        }
        return { stream: textStream("不应在中断后继续主回复") };
      },
    });

    let subStep = 0;
    const subModel = new MockLanguageModelV4({
      doStream: async () => {
        subStep += 1;
        if (subStep === 1) {
          return {
            stream: reasoningAndToolStream(
              "ABORT_KEEP_REASONING_R1",
              "ABORT_KEEP_TEXT_R1",
              [{ id: "ab-1", name: "fetch_blob", input: { tag: "R1" } }],
              1_200
            ),
          };
        }
        if (subStep === 2) {
          return {
            stream: toolCallStream(
              [{ id: "ab-2", name: "fetch_blob", input: { tag: "R2" } }],
              2_200
            ),
          };
        }
        if (subStep === 3) {
          return {
            stream: toolCallStream(
              [{ id: "ab-3", name: "fetch_blob", input: { tag: "R3" } }],
              3_900
            ),
          };
        }
        throw new Error("中断后绝不应发起第 4 轮子代理 streamText");
      },
      doGenerate: async ({ abortSignal }) => {
        resolveSummaryStarted();
        return await new Promise((_resolve, reject) => {
          const onAbort = () => {
            summarySignalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          };
          if (abortSignal?.aborted) {
            onAbort();
            return;
          }
          abortSignal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    });

    const manager = createTaskManager({
      persistence,
      tools: [fetchTool],
      languageModelFor: () => mainModel,
      subagents: {
        tools: [fetchTool],
        languageModelFor: () => subModel,
        settings: () => ({ maxConcurrent: 3 }),
        modelMaxRetries: () => 0,
        resolveModel: async () => ({
          profile: subProfile,
          model: "sub-abort",
        }),
        autoCompactEnabled: () => true,
        autoCompactThresholdPercent: () => 75,
      },
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/sub-abort" });

    const runPromise = collect(
      task.sendMessage({
        text: "启动子代理并在内部压缩期间中断",
        profile: mainProfile,
        signal: controller.signal,
      })
    );

    await summaryStarted;
    controller.abort();
    await runPromise;

    expect(summarySignalAborted).toBe(true);
    expect(subModel.doGenerateCalls).toHaveLength(1);
    expect(subModel.doStreamCalls).toHaveLength(3);
    expect(persistence.listCompactCheckpoints(task.id)).toHaveLength(0);

    // 已落库的子代理轮次正文、思考与工具调用完整保留
    const subSnapshot = manager.subagents(task.id)[0]!;
    expect(subSnapshot.messages[0]?.content).toBe("ABORT_KEEP_TEXT_R1");
    expect(subSnapshot.messages[0]?.reasoning).toBe("ABORT_KEEP_REASONING_R1");
    expect(subSnapshot.toolCalls).toHaveLength(3);
  });
});
