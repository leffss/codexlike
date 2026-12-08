import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import type { ProviderProfile } from "../../src/provider/provider-profile";
import { createSqliteTaskStore } from "../../src/task/persistence";
import { createTaskManager } from "../../src/task/manager";
import type { TaskEvent } from "../../src/task/types";
import type { ToolDefinition } from "../../src/tools/types";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function profileWithWindow(contextWindowTokens: number): ProviderProfile {
  return {
    id: "profile-auto",
    name: "AutoCompactTest",
    baseURL: "https://example.test/v1",
    apiKey: "sk-test",
    models: [{ id: "test-model", contextWindowTokens }],
  };
}

function fakeClock() {
  let tick = 0;
  return () => `2026-12-08T08:00:${String(++tick).padStart(2, "0")}.000Z`;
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
  inputTokens?: number
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "text-start", id: "t1" });
      controller.enqueue({ type: "text-delta", id: "t1", delta: text });
      controller.enqueue({ type: "text-end", id: "t1" });
      controller.enqueue({
        type: "finish",
        usage: usageObj(inputTokens, 24),
        finishReason: { unified: "stop", raw: "stop" },
      });
      controller.close();
    },
  });
}

function toolCallStream(
  calls: { id: string; name: string; input: Record<string, unknown> }[],
  inputTokens?: number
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
        usage: usageObj(inputTokens, 30),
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

describe("AgentTask 主任务跨轮与单回合两级自动上下文压缩（ADR 0047）", () => {
  it("跨轮边界自动触发：自动压缩开启且达水位时在新回合首请求前自动生成检查点；关闭时不触发", async () => {
    const profile = profileWithWindow(6000);
    const persistence = memoryStore();
    let enabled = false;
    let streamCount = 0;

    const model = new MockLanguageModelV4({
      doStream: async () => {
        streamCount += 1;
        return { stream: textStream(`回复-${streamCount}`) };
      },
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: "## 目标与用户约束\n- 保留早期关键约束 KEY_CONSTRAINT\n## 已完成工作与关键产物\n- 完成前两轮调研\n## 关键决策与已排除路径\n- 无\n## 未决事项与下一步\n- 继续第三轮",
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: usageObj(400, 80),
        warnings: [],
      }),
    });

    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      autoCompactEnabled: () => enabled,
      autoCompactThresholdPercent: () => 80,
      compactKeepRounds: () => 1,
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });

    // 先在关闭自动压缩时积累超过 80% 窗口（> 4800 tokens）的历史（单批即可完成摘要）
    const largeTurn1 = `EARLY_RAW_TURN1 ${"详细背景资料。".repeat(310)}`;
    const largeTurn2 = `EARLY_RAW_TURN2 ${"第二轮详细资料。".repeat(310)}`;
    await collect(task.sendMessage({ text: largeTurn1, profile }));
    const turn2Events = await collect(
      task.sendMessage({ text: largeTurn2, profile })
    );
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(turn2Events.some((e) => e.type === "compact-checkpoint")).toBe(
      false
    );

    // 开启自动压缩后发第 3 轮：首轮主模型请求前自动生成跨轮检查点
    enabled = true;
    const turn3Events = await collect(
      task.sendMessage({
        text: `第三轮新问题 ${"补充要求。".repeat(260)}`,
        profile,
      })
    );
    expect(model.doGenerateCalls).toHaveLength(1);
    const eventTypes = turn3Events.map((e) => e.type);
    expect(eventTypes).toContain("auto-compact-start");
    expect(eventTypes).toContain("compact-checkpoint");
    expect(eventTypes).toContain("auto-compact-end");
    expect(eventTypes.at(-1)).toBe("assistant-done");

    const checkpoints = persistence.listCompactCheckpoints(task.id);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]?.trigger).toBe("auto");
    expect(checkpoints[0]?.retainedFrom.boundary).toBe("turn");
    expect(checkpoints[0]?.turnId).toBeUndefined();

    // 发往第 3 轮主模型的请求已包含检查点摘要，不含已归纳的第 1 轮原文
    const thirdPromptText = JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
    expect(thirdPromptText).toContain("KEY_CONSTRAINT");
    expect(thirdPromptText).toContain("第三轮新问题");
    expect(thirdPromptText).not.toContain("EARLY_RAW_TURN1");

    // 非破坏性：原始消息全部留在 messages 表，时间线中检查点位于第 2 轮与第 3 轮之间
    expect(persistence.listMessages(task.id)).toHaveLength(6);
    const transcript = manager.transcript(task.id);
    const cpIdx = transcript.findIndex(
      (item) => item.kind === "compact-checkpoint"
    );
    const turn3UserIdx = transcript.findIndex(
      (item) =>
        item.kind === "message" &&
        item.message.role === "user" &&
        item.message.content.startsWith("第三轮新问题")
    );
    expect(cpIdx).toBeGreaterThan(-1);
    expect(turn3UserIdx).toBeGreaterThan(cpIdx);
  });

  it("单回合第一级零成本存根折叠：折叠旧大输出与旧截图二进制、零摘要调用，且模型可用 read_tool_result 补读原快照", async () => {
    const profile = profileWithWindow(6000);
    const persistence = memoryStore();
    const bigPayload1 = `SECRET_LINE_ONE\n${"const dataRow = 'abcdefghij1234567890';\n".repeat(150)}SECRET_TAIL_ONE`;
    const bigPayload2 = `ROUND2_START\n${"const otherRow = '0987654321zyxwvutsrq';\n".repeat(100)}ROUND2_END`;

    const tools: ToolDefinition[] = [
      {
        name: "fetch_blob",
        description: "返回大文本",
        permission: "readonly",
        parameters: {
          type: "object",
          properties: { tag: { type: "string" } },
        },
        async execute(args) {
          const tag = (args as { tag?: string }).tag;
          if (tag === "big1") return { output: bigPayload1, isError: false };
          if (tag === "big2") return { output: bigPayload2, isError: false };
          return {
            output: `中等输出-${tag} ${"context_pad_item ".repeat(75)}`,
            isError: false,
          };
        },
      },
      {
        name: "take_shot",
        description: "返回截图",
        permission: "readonly",
        parameters: { type: "object", properties: {} },
        async execute() {
          return {
            output: "截图已保存：C:\\shots\\r3.png（PNG，20 KB）",
            isError: false,
            images: [{ mediaType: "image/png", data: PNG_BASE64 }],
          };
        },
      },
    ];

    let step = 0;
    let extractedRef = "";
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        step += 1;
        if (step === 1) {
          return {
            stream: toolCallStream([
              { id: "c1", name: "fetch_blob", input: { tag: "big1" } },
            ]),
          };
        }
        if (step === 2) {
          return {
            stream: toolCallStream([
              { id: "c2", name: "fetch_blob", input: { tag: "big2" } },
            ]),
          };
        }
        if (step === 3) {
          return {
            stream: toolCallStream([
              { id: "c3", name: "take_shot", input: {} },
            ]),
          };
        }
        if (step === 4) {
          return {
            stream: toolCallStream([
              { id: "c4", name: "fetch_blob", input: { tag: "s4" } },
            ]),
          };
        }
        if (step === 5) {
          return {
            stream: toolCallStream([
              { id: "c5", name: "fetch_blob", input: { tag: "s5" } },
            ]),
          };
        }
        if (step === 6) {
          // 此时已有 5 轮工具结果（超过 4200 * 80% = 3360 tokens），第一级应已折叠 c1 / c2（保留最近 3 轮 c3..c5）
          const serialized = JSON.stringify(prompt);
          const match = /ref=([a-zA-Z0-9-]+)/.exec(serialized);
          extractedRef = match?.[1] ?? "";
          return {
            stream: toolCallStream([
              {
                id: "c6",
                name: "read_tool_result",
                input: { ref: extractedRef, offset: 0 },
              },
            ]),
          };
        }
        return { stream: textStream("全部排查并补读完毕") };
      },
      doGenerate: async () => {
        throw new Error("第一级已回落至安全恢复线以下，不应触发第二级摘要模型");
      },
    });

    const manager = createTaskManager({
      persistence,
      tools,
      languageModelFor: () => model,
      autoCompactEnabled: () => true,
      autoCompactThresholdPercent: () => 80,
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });

    const events = await collect(
      task.sendMessage({ text: "连续抓取并分析", profile })
    );
    expect(events.at(-1)?.type).toBe("assistant-done");
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(persistence.listCompactCheckpoints(task.id)).toHaveLength(0);

    // 第 6 次请求体积显著小于第 5 次（或未折叠前），且 c1 被折叠为带 ref 存根
    const prompt6Text = JSON.stringify(model.doStreamCalls[5]?.prompt);
    expect(prompt6Text).toContain("已折叠旧工具输出");
    expect(prompt6Text).toContain("read_tool_result");
    expect(prompt6Text).not.toContain("SECRET_TAIL_ONE");
    expect(extractedRef).not.toBe("");

    // 第 7 次请求中模型通过 read_tool_result 成功读回了原快照内容
    const prompt7Text = JSON.stringify(model.doStreamCalls[6]?.prompt);
    expect(prompt7Text).toContain("SECRET_LINE_ONE");
    // 进一步折叠后，旧截图 c3 的图片二进制也已被剥离仅留路径（JSON 序列化中反斜杠双写）
    expect(prompt7Text).not.toContain(PNG_BASE64);
    expect(prompt7Text).toContain("r3.png");

    // 持久层原始 tool_calls 与 snapshots 毫发无损
    const storedCalls = persistence.listToolCalls(task.id);
    expect(storedCalls[0]?.output).toContain("SECRET_LINE_ONE");
    expect(
      persistence.toolResultSnapshot(task.id, extractedRef)?.output
    ).toContain("SECRET_TAIL_ONE");
  });

  it("单回合第二级模型检查点：第一级不足时自动生成回合内检查点、工具配对完整、内联落位且无缝继续循环", async () => {
    const profile = profileWithWindow(3200);
    const persistence = memoryStore();
    // 单次输出低于存根折叠门槛（< 512 字节）但多轮累积 + 触发输入会跨过 75%（2400 tokens），
    // 使第一级存根折叠不足以降至安全恢复线，从而触发第二级模型检查点。
    const compactText = "工具阶段核查结论：模块依赖与接口契约校验通过。".repeat(
      6
    );

    const tools: ToolDefinition[] = [
      {
        name: "step_tool",
        description: "阶段工具",
        permission: "readonly",
        parameters: {
          type: "object",
          properties: { n: { type: "number" } },
        },
        async execute(args) {
          const n = (args as { n: number }).n;
          return { output: `STEP_${n}_RESULT ${compactText}`, isError: false };
        },
      },
    ];

    let streamStep = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        streamStep += 1;
        if (streamStep <= 7) {
          return {
            stream: toolCallStream([
              {
                id: `call-${streamStep}`,
                name: "step_tool",
                input: { n: streamStep },
              },
            ]),
          };
        }
        return { stream: textStream("回合内压缩后无缝完成") };
      },
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: "## 目标与用户约束\n- 完成四步调查\n## 已完成工作与关键产物\n- 已完成早期工具轮次\n## 关键决策与已排除路径\n- 无\n## 未决事项与下一步\n- 汇总输出最终结论",
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: usageObj(500, 90),
        warnings: [],
      }),
    });

    const manager = createTaskManager({
      persistence,
      tools,
      languageModelFor: () => model,
      autoCompactEnabled: () => true,
      autoCompactThresholdPercent: () => 75,
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });

    const events = await collect(
      task.sendMessage({
        text: `执行多轮工具调查 ${"背景上下文要求。".repeat(120)}`,
        profile,
      })
    );
    expect(events.at(-1)?.type).toBe("assistant-done");
    expect(model.doGenerateCalls.length).toBeGreaterThanOrEqual(1);

    const startIdx = events.findIndex((e) => e.type === "auto-compact-start");
    const cpEventIdx = events.findIndex((e) => e.type === "compact-checkpoint");
    const endIdx = events.findIndex((e) => e.type === "auto-compact-end");
    expect(startIdx).toBeGreaterThan(-1);
    expect(cpEventIdx).toBeGreaterThan(startIdx);
    expect(endIdx).toBeGreaterThan(cpEventIdx);

    const checkpoints = persistence.listCompactCheckpoints(task.id);
    expect(checkpoints.length).toBeGreaterThanOrEqual(1);
    const intra = checkpoints[0]!;
    expect(intra.trigger).toBe("auto");
    expect(intra.turnId).toBeTruthy();
    expect(intra.afterToolRoundId).toBeTruthy();
    expect(intra.retainedFrom.boundary).toBe("intra-turn");

    // 第二级之后的 streamText 请求必须包含摘要 + 触发指令，且所有 tool-call / tool-result 严格配对
    const finalPrompt = model.doStreamCalls.at(-1)?.prompt;
    const finalText = JSON.stringify(finalPrompt);
    expect(finalText).toContain("完成四步调查");
    expect(finalText).toContain("执行多轮工具调查");
    const pairs = extractToolPairs(finalPrompt);
    expect(pairs.callIds).toEqual(pairs.resultIds);
    expect(pairs.callIds.length).toBeGreaterThanOrEqual(1);

    // transcript 内联位置：检查点紧跟在触发它的 afterToolRoundId 之后、最终助手正文之前
    const transcript = manager.transcript(task.id);
    const cpTranscriptIdx = transcript.findIndex(
      (item) =>
        item.kind === "compact-checkpoint" && item.checkpoint.id === intra.id
    );
    const triggerCallIdx = transcript.findIndex(
      (item) =>
        item.kind === "tool-call" &&
        item.call.toolRoundId === intra.afterToolRoundId
    );
    const finalAssistantIdx = transcript.findIndex(
      (item) =>
        item.kind === "message" &&
        item.message.role === "assistant" &&
        item.message.content === "回合内压缩后无缝完成"
    );
    expect(cpTranscriptIdx).toBeGreaterThan(triggerCallIdx);
    expect(finalAssistantIdx).toBeGreaterThan(cpTranscriptIdx);
  });

  it("单回合防死循环冷却保护：系统提示占满高水位时，第二级后推进少量轮次不连续重复调摘要", async () => {
    const profile = profileWithWindow(6000);
    const persistence = memoryStore();
    // 系统提示 + 内置工具定义约占 ~4650 tokens（> 75% 触发水位 4500，但远低于 6000 窗口硬上限）
    const hugeSystemPrompt = "固定系统规范要求。".repeat(600);

    const tools: ToolDefinition[] = [
      {
        name: "tiny_tool",
        description: "小工具",
        permission: "readonly",
        parameters: { type: "object", properties: { n: { type: "number" } } },
        async execute(args) {
          const n = (args as { n: number }).n;
          return { output: `ok-${n}`, isError: false };
        },
      },
    ];

    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return { stream: textStream("首轮基础回复") };
        }
        if (step <= 3) {
          return {
            stream: toolCallStream([
              { id: `t-${step}`, name: "tiny_tool", input: { n: step } },
            ]),
          };
        }
        return { stream: textStream("完成") };
      },
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: "## 目标与用户约束\n- 精简摘要\n## 已完成工作与关键产物\n- 无\n## 关键决策与已排除路径\n- 无\n## 未决事项与下一步\n- 继续",
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: usageObj(400, 60),
        warnings: [],
      }),
    });

    const manager = createTaskManager({
      persistence,
      tools,
      systemPromptFor: () => hugeSystemPrompt,
      languageModelFor: () => model,
      autoCompactEnabled: () => true,
      autoCompactThresholdPercent: () => 75, // 4500 tokens
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });

    // 先产生一轮可压缩的历史
    await collect(
      task.sendMessage({
        text: `前置背景 ${"历史说明。".repeat(100)}`,
        profile,
      })
    );
    const events = await collect(
      task.sendMessage({
        text: "开始多轮工具执行",
        profile,
      })
    );
    expect(events.at(-1)?.type).toBe("assistant-done");
    // 跨轮压缩后虽因大系统提示仍高于 75%，后续 3 个工具轮次被冷却保护拦截，全程只触发 1 次摘要
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("自动压缩摘要模型非中断异常时回退确定性紧急瘦身，不终止回合且不写坏检查点", async () => {
    const profile = profileWithWindow(3200);
    const persistence = memoryStore();
    const big = "历史分析输出数据。".repeat(160);

    const tools: ToolDefinition[] = [
      {
        name: "work_tool",
        description: "工作工具",
        permission: "readonly",
        parameters: { type: "object", properties: { k: { type: "string" } } },
        async execute(args) {
          return {
            output: `TOOL_OUT_${(args as { k: string }).k} ${big}`,
            isError: false,
          };
        },
      },
    ];

    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        if (step === 1) return { stream: textStream(`第一轮答：${big}`) };
        if (step === 2) {
          return {
            stream: toolCallStream([
              { id: "w1", name: "work_tool", input: { k: "1" } },
            ]),
          };
        }
        return { stream: textStream("降级后仍成功收尾") };
      },
      doGenerate: async () => {
        throw new APICallError({
          message: "upstream 429",
          url: "https://example.test/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 429,
          isRetryable: false,
        });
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

    await collect(task.sendMessage({ text: `第一轮问：${big}`, profile }));
    const events = await collect(
      task.sendMessage({ text: "第二轮继续干活", profile })
    );

    expect(events.at(-1)?.type).toBe("assistant-done");
    expect(
      events.some(
        (e) => e.type === "auto-compact-end" && e.outcome === "fallback"
      )
    ).toBe(true);
    expect(persistence.listCompactCheckpoints(task.id)).toHaveLength(0);
    // 确定性瘦身后请求体包含紧急裁剪说明且继续发往模型
    const lastPromptText = JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
    expect(lastPromptText).toContain("emergency-context-trim");
    expect(lastPromptText).toContain("第二轮继续干活");
  });

  it("自动压缩进行中被用户停止（Abort）：立即中断回合、丢弃未落盘检查点、不写入伪造助手消息", async () => {
    const profile = profileWithWindow(3000);
    const persistence = memoryStore();
    const controller = new AbortController();
    let enabled = false;

    const model = new MockLanguageModelV4({
      doStream: async () => ({ stream: textStream("前期回复") }),
      doGenerate: async ({ abortSignal }) =>
        new Promise((_resolve, reject) => {
          controller.abort();
          if (abortSignal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          abortSignal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        }),
    });

    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      autoCompactEnabled: () => enabled,
      autoCompactThresholdPercent: () => 80,
      modelMaxRetries: () => 0,
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });

    const big = "超长前期上下文内容。".repeat(300);
    await collect(task.sendMessage({ text: big, profile }));
    await collect(task.sendMessage({ text: big, profile }));

    enabled = true;
    const events = await collect(
      task.sendMessage({
        text: "触发自动压缩后立刻停止",
        profile,
        signal: controller.signal,
      })
    );

    expect(
      events.some(
        (e) => e.type === "auto-compact-end" && e.outcome === "aborted"
      )
    ).toBe(true);
    expect(events.at(-1)?.type).toBe("assistant-aborted");
    expect(persistence.listCompactCheckpoints(task.id)).toHaveLength(0);
    // 绝不写入「压缩已中断，原有历史已保留。」之类伪造助手消息
    const messages = persistence.listMessages(task.id);
    expect(messages.some((m) => m.content.includes("压缩已中断"))).toBe(false);
    expect(messages.at(-1)?.aborted).toBe(true);
    expect(messages.at(-1)?.content).toBe("");
    expect(task.record.status).toBe("idle");
  });

  it("回合内第二级自动压缩被中断：丢弃未落盘检查点、不写假消息，已执行的工具调用完好保留", async () => {
    const profile = profileWithWindow(3200);
    const persistence = memoryStore();
    const controller = new AbortController();
    const compactText = "工具阶段核查结论：模块依赖与接口契约校验通过。".repeat(
      6
    );

    const tools: ToolDefinition[] = [
      {
        name: "step_tool",
        description: "阶段工具",
        permission: "readonly",
        parameters: { type: "object", properties: { n: { type: "number" } } },
        async execute(args) {
          return {
            output: `STEP_${(args as { n: number }).n} ${compactText}`,
            isError: false,
          };
        },
      },
    ];

    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        return {
          stream: toolCallStream([
            { id: `ab-${step}`, name: "step_tool", input: { n: step } },
          ]),
        };
      },
      doGenerate: async ({ abortSignal }) =>
        new Promise((_resolve, reject) => {
          controller.abort();
          if (abortSignal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          abortSignal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        }),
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

    const events = await collect(
      task.sendMessage({
        text: `多轮工具任务 ${"背景约束条件。".repeat(120)}`,
        profile,
        signal: controller.signal,
      })
    );

    expect(
      events.some(
        (e) =>
          e.type === "auto-compact-end" &&
          e.phase === "intra-turn" &&
          e.outcome === "aborted"
      )
    ).toBe(true);
    expect(events.at(-1)?.type).toBe("assistant-aborted");
    expect(persistence.listCompactCheckpoints(task.id)).toHaveLength(0);
    expect(persistence.listToolCalls(task.id).length).toBeGreaterThanOrEqual(2);
    expect(
      persistence
        .listMessages(task.id)
        .some((m) => m.content.includes("压缩已中断"))
    ).toBe(false);
  });

  it("目标模式续跑指令（goalContinuation）跨轮达水位时自动压缩，且保留续跑指令与活跃目标现场", async () => {
    const profile = profileWithWindow(5000);
    const persistence = memoryStore();
    let streamCount = 0;

    const model = new MockLanguageModelV4({
      doStream: async () => {
        streamCount += 1;
        return { stream: textStream(`目标轮回复-${streamCount}`) };
      },
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: "## 目标与用户约束\n- 达成核心目标\n## 已完成工作与关键产物\n- 完成首轮实现\n## 关键决策与已排除路径\n- 无\n## 未决事项与下一步\n- 按判定反馈修补测试",
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: usageObj(300, 70),
        warnings: [],
      }),
    });

    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      autoCompactEnabled: () => true,
      autoCompactThresholdPercent: () => 80,
      compactKeepRounds: () => 1,
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });
    manager.setGoal(task.id, "重构全部模块并通过全套测试");

    const hugeRound = `GOAL_ROUND1_RAW ${"详细过程与实现分析。".repeat(480)}`;
    await collect(task.sendMessage({ text: hugeRound, profile }));
    const contEvents = await collect(
      task.sendMessage({
        text: "上轮判定未过：请继续补齐剩余测试",
        profile,
        goalContinuation: true,
      })
    );

    expect(contEvents.some((e) => e.type === "compact-checkpoint")).toBe(true);
    expect(contEvents.at(-1)?.type).toBe("assistant-done");
    const lastPromptText = JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
    expect(lastPromptText).toContain("重构全部模块并通过全套测试");
    expect(lastPromptText).toContain("上轮判定未过：请继续补齐剩余测试");
    expect(lastPromptText).not.toContain("GOAL_ROUND1_RAW");
  });

  it("跨轮自动压缩前/后用量同口径统计：均不包含尚未归纳的本轮新用户消息，真实反映历史缩减差值", async () => {
    const profile = profileWithWindow(5000);
    const persistence = memoryStore();
    let enabled = false;
    let streamCount = 0;

    const model = new MockLanguageModelV4({
      doStream: async () => {
        streamCount += 1;
        return { stream: textStream(`答复-${streamCount}`) };
      },
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: "## 目标与用户约束\n- 精简交接\n## 已完成工作与关键产物\n- 完成首轮\n## 关键决策与已排除路径\n- 无\n## 未决事项与下一步\n- 继续",
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: usageObj(200, 40),
        warnings: [],
      }),
    });

    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      autoCompactEnabled: () => enabled,
      autoCompactThresholdPercent: () => 80, // 4000 tokens
      compactKeepRounds: () => 0,
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });

    // 先积累一轮约 ~1400 tokens 的历史（低于 4000）
    await collect(
      task.sendMessage({
        text: `PRIOR_HISTORY_CONTENT ${"历史背景内容记录。".repeat(160)}`,
        profile,
      })
    );
    const usageBeforeNewTurn = task.contextUsage().tokens;
    expect(usageBeforeNewTurn).toBeLessThan(4000);

    // 再发一条较大的新用户消息（约 ~2600 tokens），叠加后触发跨轮自动压缩
    enabled = true;
    await collect(
      task.sendMessage({
        text: `LARGE_PENDING_TURN ${"本轮新需求详细输入。".repeat(400)}`,
        profile,
      })
    );

    const checkpoints = persistence.listCompactCheckpoints(task.id);
    expect(checkpoints).toHaveLength(1);
    const cp = checkpoints[0]!;
    // contextTokensBefore 与 contextTokensAfter 均排除本轮新用户消息，口径严格一致
    expect(cp.contextTokensBefore).toBe(usageBeforeNewTurn);
    expect(cp.contextTokensAfter).toBeLessThan(cp.contextTokensBefore);
    // 压缩前记录值绝不被本轮大新消息拉高超过 4000 触发线
    expect(cp.contextTokensBefore).toBeLessThan(4000);
  });
});
