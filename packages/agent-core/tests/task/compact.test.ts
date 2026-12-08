import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import type { ProviderProfile } from "../../src/provider/provider-profile";
import {
  assembleCheckpointModelContext,
  createLanguageModelFromProfile,
  latestProposedPlan,
} from "../../src/index";
import {
  formatPriorHistoryForCompactor,
  prepareCompactHistory,
} from "../../src/task/compact";
import { createSqliteTaskStore } from "../../src/task/persistence";
import { createAgentTask } from "../../src/task/agent-task";
import type { TaskEvent, TaskRecord } from "../../src/task/types";
import { createTaskManager } from "../../src/task/manager";
import { captureToolResult } from "../../src/tools/result-snapshot";
import { fakeResourceSnapshot } from "./resource-fixture";

/**
 * 工单 08：/compact 手动压缩（GLOSSARY「Compact」）。
 * Seam：AgentTask.compact 公共接口 + TaskPersistence（库行为经 listMessages/listCompacts 观察）
 * + MockLanguageModelV4 的调用记录（注入模型的请求内容）。
 */
const profile: ProviderProfile = {
  id: "profile-1",
  name: "GLM",
  baseURL: "https://open.bigmodel.cn/api/paas/v4",
  apiKey: "sk-test",
  models: [{ id: "glm-4.7" }],
};

function taskRecord(): TaskRecord {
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
  };
}

/** ai v7 起流式文本必须包裹 text-start / text-end part */
function textStream(
  deltas: string[]
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "text-start", id: "text-1" });
      for (const delta of deltas) {
        controller.enqueue({ type: "text-delta", id: "text-1", delta });
      }
      controller.enqueue({ type: "text-end", id: "text-1" });
      controller.enqueue({
        type: "finish",
        usage: {
          inputTokens: {
            total: 1,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: 2,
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

/**
 * 提取 prompt 消息的纯文本：ai v7 传给 provider 层时 string content 会转为 parts 数组。
 */
function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part: { text?: string }) => part.text ?? "").join("");
  }
  return String(content);
}

/**
 * 脚本化双通道模型：doStream 服务对话轮次（每次调用回显轮号），
 * doGenerate 服务压缩请求（返回固定摘要）。调用记录供断言注入的 prompt。
 */
function compactableModel(summaryText: string) {
  let streamCall = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      streamCall += 1;
      return { stream: textStream([`第${streamCall}轮回复`]) };
    },
    doGenerate: async () => ({
      content: [{ type: "text", text: summaryText }],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: {
        inputTokens: {
          total: 1,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: {
          total: 2,
          text: undefined,
          reasoning: undefined,
        },
      },
      warnings: [],
    }),
  });
}

/** 固定时钟 + 递增秒 */
function fakeClock() {
  let tick = 0;
  return () => `2026-11-11T08:00:${String(++tick).padStart(2, "0")}.000Z`;
}

const tempStores: ReturnType<typeof createSqliteTaskStore>[] = [];

function memoryStore() {
  const store = createSqliteTaskStore(":memory:");
  tempStores.push(store);
  return store;
}

afterEach(() => {
  for (const store of tempStores.splice(0)) {
    store.close();
  }
});

/** 驱动 N 轮对话（user「第k轮问题」→ assistant「第k轮回复」） */
const firstRoundDetail =
  "。请排查登录失败。复现步骤是先清除登录状态，再打开个人信息页。记录失败请求的状态码和报错原文。";

function roundQuestion(round: number): string {
  return `第${round}轮问题${round === 1 ? firstRoundDetail : ""}`;
}

async function talkRounds(
  task: ReturnType<typeof createAgentTask>,
  rounds: number
): Promise<void> {
  for (let i = 1; i <= rounds; i += 1) {
    const events: TaskEvent[] = [];
    for await (const event of task.sendMessage({
      text: roundQuestion(i),
      profile,
    })) {
      events.push(event);
    }
    expect(events.at(-1)?.type).toBe("assistant-done");
  }
}

describe("AgentTask.compact（手动压缩）", () => {
  it("摘要未缩小上下文时保留当前历史，原文和压缩记录没有新增", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const model = compactableModel("冗长摘要".repeat(90));
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      languageModelFor: () => model,
    });
    await talkRounds(task, 4);
    const before = persistence.listMessages("task-1");
    await expect(task.compact({ profile })).rejects.toThrow("未释放上下文空间");
    expect(persistence.listMessages("task-1")).toEqual(before);
    expect(persistence.compactedMessages("task-1", 0).messages).toEqual([]);
    expect(persistence.listCompactCheckpoints("task-1")).toEqual([]);
  });

  it("跨多次受限请求压缩超长原文，后批接续前批摘要，且原消息表零归档改动", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const model = compactableModel("保留关键决定");
    const smallProfile = {
      ...profile,
      models: [{ id: "glm-4.7", contextWindowTokens: 2048 }],
    };
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      languageModelFor: () => model,
      compactKeepRounds: () => 1,
    });
    const longText = `START ${"旧说明".repeat(2300)} END`;
    for (const text of [longText, "继续处理"]) {
      for await (const _event of task.sendMessage({ text, profile })) {
        // 消费事件流，等待回合落库。
      }
    }
    const result = await task.compact({ profile: smallProfile });
    const inputs = model.doGenerateCalls.map(({ prompt }) =>
      textOf(prompt.at(-1)?.content)
    );
    expect(inputs.length).toBeGreaterThan(1);
    expect(inputs[0]).toContain("START");
    expect(inputs.at(-1)).toContain("END");
    expect(inputs.at(-1)).toContain("保留关键决定");
    expect(inputs.every((input) => input.length < 1600)).toBe(true);
    expect(result.historyTokensAfter).toBeLessThan(result.historyTokensBefore);
    // 非破坏性检查点：长消息仍在 messages 表，不写入旧归档列 compacted=1
    expect(persistence.listMessages("task-1")[0]?.content).toBe(longText);
    expect(persistence.compactedMessages("task-1", 0).messages).toEqual([]);
    expect(persistence.listCompactCheckpoints("task-1")).toHaveLength(1);
  });

  it("同一 Profile 下不同模型配置不同上下文窗口时，compact 按所选模型窗口分批", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const mixedProfile: ProviderProfile = {
      ...profile,
      models: [
        { id: "large-model", contextWindowTokens: 1_000_000 },
        { id: "small-model", contextWindowTokens: 2048 },
      ],
    };
    const longText = `START ${"旧说明".repeat(2300)} END`;

    const modelLarge = compactableModel("大窗摘要");
    const taskLarge = createAgentTask({
      record: taskRecord(),
      persistence,
      languageModelFor: () => modelLarge,
      compactKeepRounds: () => 1,
    });
    for (const text of [longText, "继续"]) {
      for await (const _event of taskLarge.sendMessage({
        text,
        profile: mixedProfile,
        model: "large-model",
      })) {
        // wait
      }
    }
    await taskLarge.compact({ profile: mixedProfile, model: "large-model" });
    expect(modelLarge.doGenerateCalls.length).toBe(1);
    expect(modelLarge.doGenerateCalls[0]?.maxOutputTokens).toBe(8192);

    const persistence2 = memoryStore();
    persistence2.insertTask(taskRecord());
    const modelSmall = compactableModel("小窗摘要");
    const taskSmall = createAgentTask({
      record: taskRecord(),
      persistence: persistence2,
      languageModelFor: () => modelSmall,
      compactKeepRounds: () => 1,
    });
    for (const text of [longText, "继续"]) {
      for await (const _event of taskSmall.sendMessage({
        text,
        profile: mixedProfile,
        model: "small-model",
      })) {
        // wait
      }
    }
    await taskSmall.compact({ profile: mixedProfile, model: "small-model" });
    expect(modelSmall.doGenerateCalls.length).toBeGreaterThan(1);
  });

  it("重复压缩融合先前检查点摘要，全部历史消息原样保留不重复不丢失", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const model = compactableModel("阶段融合摘要：保留旧进展与新结论");
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      languageModelFor: () => model,
      compactKeepRounds: () => 1,
      now: fakeClock(),
    });
    await talkRounds(task, 6);
    const first = await task.compact({ profile });
    expect(first.compactedMessages).toBe(10);
    await talkRounds(task, 2);
    const second = await task.compact({ profile });
    expect(second.compactedMessages).toBe(4);
    // 第二次压缩输入融合了第一次检查点的摘要，且只归纳新增退出保留窗口的第 6、7 轮
    const secondPrompt = JSON.stringify(model.doGenerateCalls.at(-1)?.prompt);
    expect(secondPrompt).toContain("阶段融合摘要：保留旧进展与新结论");
    expect(secondPrompt).toContain("第6轮回复");

    const allStored = persistence.listMessages("task-1");
    expect(allStored).toHaveLength(16);
    expect(new Set(allStored.map(({ id }) => id)).size).toBe(16);
    expect(persistence.compactedMessages("task-1", 0).messages).toEqual([]);
    expect(persistence.listCompactCheckpoints("task-1")).toHaveLength(2);
  });

  it("兼容工厂的 compact HTTP 请求不附加思考控制字段", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    let body: Record<string, unknown> = {};
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: Array.from({ length: 8 }, (_, index) => ({
        id: `history-${index}`,
        taskId: "task-1",
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `历史 ${index}${firstRoundDetail}`,
        createdAt: `2026-11-11T08:00:0${index}.000Z`,
      })),
      languageModelFor: (selected) =>
        createLanguageModelFromProfile(selected, {
          fetch: async (_input, init) => {
            body = JSON.parse(String(init?.body));
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: { role: "assistant", content: "旧历史摘要" },
                    finish_reason: "stop",
                  },
                ],
              }),
              { headers: { "content-type": "application/json" } }
            );
          },
        }),
    });
    await task.compact({ profile });
    expect(body.model).toBe(profile.models[0]!.id);
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("tools");
  });

  it("任务用量（ADR 0029）：压缩的 generateText usage 入主任务用量列", async () => {
    const persistence = memoryStore();
    const model = compactableModel("旧历史摘要");
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });
    for (const text of [roundQuestion(1), "第二轮", "第三轮", "第四轮"]) {
      for await (const _event of task.sendMessage({ text, profile })) {
      }
    }
    // 4 轮对话 streamText ×(1,2)
    expect(persistence.listTasks()[0]?.mainInputTokens).toBe(4);
    expect(persistence.listTasks()[0]?.mainOutputTokens).toBe(8);
    await task.compact({ profile });
    // 压缩 generateText 再 +(1,2)；子代理列不动
    const stored = persistence.listTasks()[0];
    expect(stored?.mainInputTokens).toBe(5);
    expect(stored?.mainOutputTokens).toBe(10);
    expect(stored?.subagentInputTokens ?? 0).toBe(0);
  });

  it("恢复及 compact 不解析历史技能引用，压缩输入与后续请求均无已加载正文", async () => {
    const persistence = memoryStore();
    const model = compactableModel("摘要保留文字引用 $alpha，但不激活技能");
    let available = true;
    const resourcesFor = () =>
      fakeResourceSnapshot(
        "当前规范",
        available ? { alpha: "ALPHA_PRIVATE_BODY" } : {}
      );
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      resourcesFor,
      now: fakeClock(),
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });
    for (const text of [
      `${roundQuestion(1)} $alpha`,
      "第二轮",
      "第三轮",
      "第四轮 $alpha",
    ]) {
      for await (const _event of task.sendMessage({ text, profile })) {
      }
    }
    expect(task.resourceState.last?.loaded).toHaveLength(1);
    available = false;
    await task.compact({ profile });
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain(
      "$alpha"
    );
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).not.toContain(
      "ALPHA_PRIVATE_BODY"
    );
    expect(task.resourceState.active).toBeNull();
    expect(task.resourceState.last?.loaded).toHaveLength(1);
    for await (const _event of task.sendMessage({
      text: "压缩后继续",
      profile,
    })) {
    }
    expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).not.toContain(
      "ALPHA_PRIVATE_BODY"
    );
    expect(task.resourceState.last?.loaded).toEqual([]);
    const restored = createTaskManager({
      persistence,
      languageModelFor: () => model,
      resourcesFor,
    }).get(task.id)!;
    expect(restored.resourceState).toEqual({ active: null, last: null });
    for await (const _event of restored.sendMessage({
      text: "重启后继续",
      profile,
    })) {
    }
    expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).toContain(
      "$alpha"
    );
    expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).not.toContain(
      "ALPHA_PRIVATE_BODY"
    );
    expect(restored.resourceState.last?.loaded).toEqual([]);
  });

  it("非破坏性检查点落盘：原 5 轮消息零改动保留，检查点锚定最近 3 轮保留起点", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const model = compactableModel("此前对话的压缩摘要：修复了登录 bug。");
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: [],
      languageModelFor: () => model,
      now: fakeClock(),
      generateId: (() => {
        let n = 0;
        return () => `id-${String(++n).padStart(3, "0")}`;
      })(),
    });

    await talkRounds(task, 5);
    const allBefore = persistence.listMessages("task-1");

    const result = await task.compact({ profile });

    // 压缩请求确实带上了被压缩的旧历史（前 2 轮），且不含将被保留的后 3 轮
    const generateCall = model.doGenerateCalls.at(-1)!;
    expect(JSON.stringify(generateCall.prompt)).toContain("第1轮问题");
    expect(JSON.stringify(generateCall.prompt)).toContain("第2轮问题");
    expect(JSON.stringify(generateCall.prompt)).toContain("第2轮回复");
    expect(JSON.stringify(generateCall.prompt)).not.toContain("第4轮问题");

    // 库中消息历史原样保留全部 10 条消息，不插入 compact-summary 消息、不改标归档
    const stored = persistence.listMessages("task-1");
    expect(stored).toEqual(allBefore);
    expect(persistence.compactedMessages("task-1", 0).messages).toEqual([]);

    // 双坐标检查点入库
    const checkpoints = persistence.listCompactCheckpoints("task-1");
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({
      taskId: "task-1",
      trigger: "manual",
      summary: "此前对话的压缩摘要：修复了登录 bug。",
      retainedFrom: {
        boundary: "turn",
        messageId: allBefore[4]!.id,
      },
      afterMessageId: allBefore[9]!.id,
      messagesCompacted: 4,
      keptRounds: 3,
      contextTokensBefore: result.historyTokensBefore,
      contextTokensAfter: result.historyTokensAfter,
    });
    expect(checkpoints[0]!.contextTokensBefore).toBeGreaterThan(
      checkpoints[0]!.contextTokensAfter
    );
    expect(checkpoints[0]!.contextTokensAfter).toBeGreaterThan(0);

    // 返回值：被压缩条数与保留轮次
    expect(result.compactedMessages).toBe(4);
    expect(result.keptMessages).toHaveLength(6);
    expect(result.checkpoint).toEqual(checkpoints[0]);
  });

  it("压缩后继续对话：注入模型的消息序列 = 摘要（包装 user）+ 最近 3 轮 + 新消息", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const model = compactableModel("压缩摘要：调通了安装流程。");
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: [],
      languageModelFor: () => model,
      now: fakeClock(),
      generateId: (() => {
        let n = 0;
        return () => `id-${++n}`;
      })(),
    });

    await talkRounds(task, 4);
    const streamCallsBefore = model.doStreamCalls.length;
    await task.compact({ profile });

    for await (const event of task.sendMessage({ text: "继续", profile })) {
      expect(event.type).not.toBe("error");
    }

    const lastCall = model.doStreamCalls.at(-1)!;
    expect(model.doStreamCalls.length).toBe(streamCallsBefore + 1);
    // 结构断言（避免 JSON.stringify 转义问题）：
    // [system(内置策略), 摘要 user, 第2轮 u/a, 第3轮 u/a, 第4轮 u/a, 新消息 user]
    expect(lastCall.prompt).toHaveLength(9);
    expect(lastCall.prompt.map((m) => m.role)).toEqual([
      "system",
      "user",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    expect(textOf(lastCall.prompt[1]!.content)).toContain("<compact-summary>");
    expect(textOf(lastCall.prompt[1]!.content)).toContain(
      "压缩摘要：调通了安装流程。"
    );
    expect(lastCall.prompt.slice(2, 8).map((m) => textOf(m.content))).toEqual([
      "第2轮问题",
      "第2轮回复",
      "第3轮问题",
      "第3轮回复",
      "第4轮问题",
      "第4轮回复",
    ]);
    expect(textOf(lastCall.prompt[8]!.content)).toBe("继续");
  });

  it("压缩请求失败：原历史与上下文不受损，可重试且成功", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    let failFirst = true;
    let streamCall = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        streamCall += 1;
        return { stream: textStream([`第${streamCall}轮回复`]) };
      },
      doGenerate: async () => {
        if (failFirst) {
          failFirst = false;
          // 401（不可自动重试类）：SDK 对 5xx 会先自动重试，测试要观察「失败→可重试」
          throw new APICallError({
            message: "boom",
            url: "https://example.com",
            requestBodyValues: {},
            statusCode: 401,
            responseBody: "",
          });
        }
        return {
          content: [{ type: "text", text: "重试后的摘要" }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: {
              total: 1,
              noCache: undefined,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 2, text: undefined, reasoning: undefined },
          },
          warnings: [],
        };
      },
    });
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: [],
      languageModelFor: () => model,
      now: fakeClock(),
      generateId: (() => {
        let n = 0;
        return () => `id-${++n}`;
      })(),
    });

    await talkRounds(task, 5);
    const before = persistence.listMessages("task-1");

    await expect(task.compact({ profile })).rejects.toThrow(
      "模型请求失败（HTTP 401）"
    );

    // 原历史不受损：库与检查点记录原样
    expect(persistence.listMessages("task-1")).toEqual(before);
    expect(persistence.listCompactCheckpoints("task-1")).toEqual([]);

    // 可重试：第二次成功，追加检查点且原消息不变
    await task.compact({ profile });
    expect(persistence.listMessages("task-1")).toEqual(before);
    expect(persistence.listCompactCheckpoints("task-1")[0]).toMatchObject({
      trigger: "manual",
      summary: "重试后的摘要",
    });
  });

  it("互斥：压缩进行中不可发送/重复压缩；回复中不可压缩", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    let releaseGenerate: (() => void) | null = null;
    const model = new MockLanguageModelV4({
      doStream: async () => ({ stream: textStream(["回复"]) }),
      doGenerate: async () => {
        await new Promise<void>((resolve) => {
          releaseGenerate = resolve;
        });
        return {
          content: [{ type: "text", text: "摘要" }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: {
              total: 1,
              noCache: undefined,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 2, text: undefined, reasoning: undefined },
          },
          warnings: [],
        };
      },
    });
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: [],
      languageModelFor: () => model,
      now: fakeClock(),
      generateId: (() => {
        let n = 0;
        return () => `id-${++n}`;
      })(),
    });

    await talkRounds(task, 4);
    const compacting = task.compact({ profile });
    // 压缩挂起（doGenerate 未返回）时：发送与再次压缩都被拒绝
    await expect(task.compact({ profile })).rejects.toThrow("正在回复或压缩中");
    const sending = task.sendMessage({ text: "插队", profile });
    const sendDone = (async () => {
      for await (const event of sending) {
        void event;
      }
    })();
    // 等 sendMessage 启动抛错（busy 拒绝是同步 throw，出现于迭代启动时）
    await expect(sendDone).rejects.toThrow("仍在回复中");
    // 等压缩请求真正挂起在 doGenerate 上再放行（闭包内赋值，as 绕过 TS 收窄）
    while (releaseGenerate === null) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const release = releaseGenerate as () => void;
    release();
    await compacting;

    // 压缩完成后可正常发送
    for await (const event of task.sendMessage({ text: "继续", profile })) {
      expect(event.type).not.toBe("error");
    }
  });

  it("短小历史无可缩减空间时：中文提示拒绝且不调模型、不写检查点", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const model = compactableModel("摘要");
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: [],
      languageModelFor: () => model,
      now: fakeClock(),
      generateId: (() => {
        let n = 0;
        return () => `id-${++n}`;
      })(),
    });

    await talkRounds(task, 3);
    await expect(task.compact({ profile })).rejects.toThrow(/可压缩|可缩减/);
    expect(persistence.listMessages("task-1")).toHaveLength(6);
    expect(persistence.listCompactCheckpoints("task-1")).toEqual([]);
    expect(model.doGenerateCalls).toHaveLength(0);
  });

  it("重启等价：压缩后经持久层恢复的上下文与压缩后立即发送一致（含 @引用 保留轮次）", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const summary = "修复了打包脚本";
    let streamCall = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        streamCall += 1;
        return { stream: textStream([`第${streamCall}轮回复`]) };
      },
      doGenerate: async () => ({
        content: [{ type: "text", text: summary }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
          inputTokens: {
            total: 1,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 2, text: undefined, reasoning: undefined },
        },
        warnings: [],
      }),
    });
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: [],
      languageModelFor: () => model,
      now: fakeClock(),
      generateId: (() => {
        let n = 0;
        return () => `id-${++n}`;
      })(),
    });

    // 4 轮对话；第 4 轮带 @引用（将落入保留的最近 3 轮内）
    for (let i = 1; i <= 3; i += 1) {
      for await (const event of task.sendMessage({
        text: roundQuestion(i),
        profile,
      })) {
        expect(event.type).not.toBe("error");
      }
    }
    for await (const event of task.sendMessage({
      text: "第4轮问题",
      profile,
      mentions: [{ path: "docs/说明.md", content: "被引用的文件内容" }],
    })) {
      expect(event.type).not.toBe("error");
    }

    await task.compact({ profile });

    // 压缩后立即发送：保留轮次的 @引用 附加内容仍在内存上下文中
    for await (const event of task.sendMessage({
      text: "压缩后立即",
      profile,
    })) {
      expect(event.type).not.toBe("error");
    }
    const immediateCall = model.doStreamCalls.at(-1)!;
    expect(textOf(immediateCall.prompt[6]!.content)).toContain(
      "被引用的文件内容"
    );

    // 等价重启：同一持久层重建任务（manager.get 的恢复路径）
    const restored = createAgentTask({
      record: taskRecord(),
      persistence,
      history: persistence.listMessages("task-1"),
      languageModelFor: () => model,
      now: fakeClock(),
      generateId: (() => {
        let n = 100;
        return () => `id-${++n}`;
      })(),
    });

    for await (const event of restored.sendMessage({
      text: "重启后继续",
      profile,
    })) {
      expect(event.type).not.toBe("error");
    }
    const lastCall = model.doStreamCalls.at(-1)!;
    // 恢复后的上下文 = 摘要 + 3 轮原文 + 新消息（首条为 system 内置策略层）。
    // 工单 06 起 @引用 随消息持久化：
    // 保留轮次里的第 4 轮恢复后重组附加内容（与压缩后立即发送的内存上下文一致，快照等价）
    expect(textOf(lastCall.prompt[1]!.content)).toContain("<compact-summary>");
    expect(textOf(lastCall.prompt[1]!.content)).toContain(summary);
    expect(lastCall.prompt.slice(2, 8).map((m) => textOf(m.content))).toEqual([
      "第2轮问题",
      "第2轮回复",
      "第3轮问题",
      "第3轮回复",
      '第4轮问题\n\n以下为该消息 @引用 的工作区文件内容：\n\n<attached-file path="docs/说明.md">\n被引用的文件内容\n</attached-file>',
      "第4轮回复",
    ]);
    expect(textOf(lastCall.prompt[10]!.content)).toBe("重启后继续");
  });
});

/**
 * 执行设置票 03（ADR 0017，GLOSSARY「执行设置」）：/compact 保留轮数为逐次
 * 解析的取值函数（resolver 范式）。compact 无「进行中」状态，每次执行读取一次
 * （无回合快照语义）；未注入用默认 3——既有「保留最近 3 轮」测试即默认值回归
 * 守护，此处只测注入值行为。
 */
describe("AgentTask.compact 保留轮数注入（执行设置票 03）", () => {
  it("时钟回拨后仍按消息进入任务的顺序保留最近轮次", async () => {
    const persistence = memoryStore();
    const record = taskRecord();
    persistence.insertTask(record);
    const model = compactableModel("第一轮的摘要");
    let timestamp = "2026-11-11T08:00:00.000Z";
    const task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      now: () => timestamp,
    });
    await talkRounds(task, 3);
    timestamp = "2026-11-10T08:00:00.000Z";
    for await (const event of task.sendMessage({
      text: "回拨后的第四轮",
      profile,
    })) {
      expect(event.type).not.toBe("error");
    }
    const result = await task.compact({ profile });
    expect(result.keptMessages.map((message) => message.content)).toEqual([
      "第2轮问题",
      "第2轮回复",
      "第3轮问题",
      "第3轮回复",
      "回拨后的第四轮",
      "第4轮回复",
    ]);
    const prompt = JSON.stringify(model.doGenerateCalls[0]!.prompt);
    expect(prompt).toContain("第1轮问题");
    expect(prompt).not.toContain("回拨后的第四轮");
    expect(result.checkpoint.summary).toBe("第一轮的摘要");
    expect(persistence.listCompactCheckpoints(record.id)).toEqual([
      result.checkpoint,
    ]);
  });

  it("保留轮次用完可压缩的用户消息且体量较小时，再次压缩不会仅重写旧摘要", async () => {
    const persistence = memoryStore();
    const record = taskRecord();
    persistence.insertTask(record);
    const model = compactableModel("第一轮的摘要");
    const options = {
      record,
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
    };
    const task = createAgentTask(options);
    await talkRounds(task, 4);
    await task.compact({ profile });
    const history = persistence.listMessages(record.id);

    await expect(task.compact({ profile })).rejects.toThrow(/可压缩|可缩减/);
    const restoredTask = createAgentTask({ ...options, history });
    await expect(restoredTask.compact({ profile })).rejects.toThrow(
      /可压缩|可缩减/
    );

    expect(model.doGenerateCalls).toHaveLength(1);
    expect(persistence.listMessages(record.id)).toEqual(history);
    expect(persistence.listCompactCheckpoints(record.id)).toHaveLength(1);
  });

  it("注入低值保留轮数：后续模型上下文只保留指定轮数的原始对话，原消息表不删", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const model = compactableModel("压缩摘要。");
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: [],
      languageModelFor: () => model,
      now: fakeClock(),
      compactKeepRounds: () => 1,
    });

    await talkRounds(task, 5);
    const result = await task.compact({ profile });

    // 原消息表完整保留 10 条；检查点保留最近 1 轮（第 5 轮 2 条），归纳前 4 轮（8 条）
    const stored = persistence.listMessages("task-1");
    expect(stored).toHaveLength(10);
    expect(result.compactedMessages).toBe(8);
    expect(result.keptMessages.map((m) => m.content)).toEqual([
      "第5轮问题",
      "第5轮回复",
    ]);
    // 压缩请求包含被压缩的前 4 轮、不含保留的第 5 轮
    const generateCall = model.doGenerateCalls.at(-1)!;
    expect(JSON.stringify(generateCall.prompt)).toContain("第4轮回复");
    expect(JSON.stringify(generateCall.prompt)).not.toContain("第5轮问题");
  });

  it("逐次读取：同一任务两次 compact 各自读取当时值（无任务创建时快照）", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const model = compactableModel("压缩摘要。");
    let reads = 0;
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: [],
      languageModelFor: () => model,
      now: fakeClock(),
      compactKeepRounds: () => {
        reads += 1;
        return reads === 1 ? 1 : 3;
      },
    });

    // 第一次 compact：读到 1，仅保留 1 轮
    await talkRounds(task, 5);
    const first = await task.compact({ profile });
    expect(first.keptMessages).toHaveLength(2);

    // 第二次 compact：读到 3（若任务创建时快照，仍会是 1）——补足对话后保留 3 轮
    await talkRounds(task, 3);
    const second = await task.compact({ profile });
    expect(second.keptMessages).toHaveLength(6);
    expect(reads).toBe(2);
  });

  it("自适应保留轮数降级：仅有 1–2 个超大轮次或最近 N 轮超出安全预算时自动缩减保留轮数完成压缩", async () => {
    // 场景 A：总轮数仅 2 轮（< 默认保留 3 轮），但第 1 轮含大体积内容 → 自动降级为保留 1 轮完成压缩
    const persistenceA = memoryStore();
    persistenceA.insertTask(taskRecord());
    const modelA = compactableModel("大体积首轮摘要");
    const taskA = createAgentTask({
      record: taskRecord(),
      persistence: persistenceA,
      languageModelFor: () => modelA,
      now: fakeClock(),
      compactKeepRounds: () => 3,
    });
    for await (const _event of taskA.sendMessage({
      text: `首轮大日志排查：\n${"报错堆栈与文件上下文 ".repeat(220)}`,
      profile,
    })) {
      // wait
    }
    for await (const _event of taskA.sendMessage({
      text: "第二轮短追问",
      profile,
    })) {
      // wait
    }
    const resA = await taskA.compact({ profile });
    expect(resA.keptRounds).toBe(1);
    expect(resA.compactedMessages).toBe(2);
    expect(resA.keptMessages.map((m) => m.content)).toEqual([
      "第二轮短追问",
      "第2轮回复",
    ]);

    // 场景 B：仅 1 个超大轮次 → 自动降级为保留 0 个历史轮次（retainedFrom.messageId = null）
    const persistenceSingle = memoryStore();
    persistenceSingle.insertTask(taskRecord());
    const modelSingle = compactableModel("单轮超大历史摘要");
    const taskSingle = createAgentTask({
      record: taskRecord(),
      persistence: persistenceSingle,
      languageModelFor: () => modelSingle,
      now: fakeClock(),
      compactKeepRounds: () => 3,
    });
    for await (const _event of taskSingle.sendMessage({
      text: `单轮超大排查：\n${"大型构建输出与诊断记录 ".repeat(220)}`,
      profile,
    })) {
      // wait
    }
    const resSingle = await taskSingle.compact({ profile });
    expect(resSingle.keptRounds).toBe(0);
    expect(resSingle.checkpoint.retainedFrom).toEqual({
      boundary: "turn",
      messageId: null,
    });
    // 保留 0 轮后继续发新消息：模型只收到检查点摘要 + 新消息，不含已压缩的超长首轮原文
    for await (const _event of taskSingle.sendMessage({
      text: "单轮压缩后继续",
      profile,
    })) {
      // wait
    }
    const postSinglePrompt = modelSingle.doStreamCalls.at(-1)!.prompt;
    expect(postSinglePrompt.map((m) => m.role)).toEqual([
      "system",
      "user",
      "user",
    ]);
    expect(textOf(postSinglePrompt[1]!.content)).toContain("单轮超大历史摘要");
    expect(textOf(postSinglePrompt[2]!.content)).toBe("单轮压缩后继续");

    // 场景 C：4 轮对话但最近 3 轮超出小窗口压缩后安全预算 → 自动缩减实际保留轮数
    const persistenceC = memoryStore();
    persistenceC.insertTask(taskRecord());
    const constrainedProfile: ProviderProfile = {
      ...profile,
      models: [{ id: "glm-4.7", contextWindowTokens: 4096 }],
    };
    const modelC = compactableModel("小窗预算降级摘要");
    const taskC = createAgentTask({
      record: taskRecord(),
      persistence: persistenceC,
      languageModelFor: () => modelC,
      now: fakeClock(),
      compactKeepRounds: () => 3,
    });
    for (const text of [
      "第1轮短消息",
      `第2轮超大消息：${"超长配置与分析结果 ".repeat(350)}`,
      "第3轮短消息",
      "第4轮短消息",
    ]) {
      for await (const _event of taskC.sendMessage({
        text,
        profile: constrainedProfile,
      })) {
        // wait
      }
    }
    const resC = await taskC.compact({ profile: constrainedProfile });
    expect(resC.keptRounds).toBeLessThan(3);
    expect(
      resC.keptMessages.some((m) => m.content.includes("第2轮超大消息"))
    ).toBe(false);

    // 场景 D：总轮数 3 轮（≤ 默认保留 3 轮），第 1/3 轮极短、第 2 轮极大 → 自动降级为保留第 3 轮（归纳前 2 轮）
    const persistenceD = memoryStore();
    persistenceD.insertTask(taskRecord());
    const modelD = compactableModel("中段超大轮次摘要");
    const taskD = createAgentTask({
      record: taskRecord(),
      persistence: persistenceD,
      languageModelFor: () => modelD,
      now: fakeClock(),
      compactKeepRounds: () => 3,
    });
    for (const text of [
      "短第1轮",
      `中段超大第2轮：${"大体积日志与分析 ".repeat(220)}`,
      "短第3轮",
    ]) {
      for await (const _event of taskD.sendMessage({ text, profile })) {
        // wait
      }
    }
    const resD = await taskD.compact({ profile });
    expect(resD.keptRounds).toBe(1);
    expect(resD.keptMessages.map((m) => m.content)).toEqual([
      "短第3轮",
      "第3轮回复",
    ]);
    expect(resD.checkpoint.contextTokensBefore).toBe(resD.historyTokensBefore);
    expect(resD.checkpoint.contextTokensAfter).toBe(resD.historyTokensAfter);
    expect(resD.checkpoint.contextTokensBefore).toBeGreaterThan(
      resD.checkpoint.contextTokensAfter
    );
  });
});

describe("非破坏性检查点：工具轨迹、/compact <要求>、中断零污染与活跃现场快照（ADR 0047，票 01）", () => {
  it("压缩落地不删除任何历史工具调用，压缩器输入纳入旧轮工具轨迹与文件引用摘要及四栏规范，且保留轮附带轻量确定性工具轨迹简表", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const summary = [
      "## 目标与用户约束",
      "- 修复 auth.ts 登录 401",
      "",
      "## 已完成工作与关键产物",
      "- 读取 src/auth.ts 并运行测试",
      "",
      "## 关键决策与已排除路径",
      "- 排除 session cookie 过期假说",
      "",
      "## 未决事项与下一步",
      "- 补充 token 刷新单测",
    ].join("\n");
    const model = new MockLanguageModelV4({
      doStream: async () => ({ stream: textStream(["回复"]) }),
      doGenerate: async () => ({
        content: [{ type: "text", text: summary }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
          inputTokens: {
            total: 1,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 2, text: undefined, reasoning: undefined },
        },
        warnings: [],
      }),
    });
    const clock = fakeClock();
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: [],
      languageModelFor: () => model,
      now: clock,
      compactKeepRounds: () => 2,
    });

    for await (const _e of task.sendMessage({
      text: roundQuestion(1),
      profile,
      mentions: [
        {
          path: "src/auth.ts",
          content: "export function verifyToken() { return false; }\n".repeat(
            40
          ),
        },
      ],
    })) {
      // round 1
    }
    const afterRound1 = persistence.listMessages("task-1");
    persistence.insertToolCall({
      id: "tc-old-1",
      taskId: "task-1",
      toolName: "run_terminal_command",
      arguments: '{"command":"pnpm test auth"}',
      output: "FAIL src/auth.test.ts: Expected 200, received 401",
      toolRoundId: "tr-old-1",
      isError: true,
      createdAt: afterRound1[0]!.createdAt,
    });

    for await (const _e of task.sendMessage({ text: "第2轮问题", profile })) {
      // round 2 (kept)
    }
    const afterRound2 = persistence.listMessages("task-1");
    const bigToolSaved = captureToolResult(
      persistence,
      {
        id: "tc-kept-2",
        taskId: "task-1",
        toolName: "read_file",
        arguments: '{"path":"src/token-refresh.ts"}',
        output: "",
        toolRoundId: "tr-kept-2",
        isError: false,
        createdAt: afterRound2[2]!.createdAt,
      },
      {
        output: "大体积投影输出\n".repeat(300),
        isError: false,
        captured: {
          output: "完整文件内容\n".repeat(1000),
          completeness: "complete",
        },
      }
    );
    persistence.insertToolCall(bigToolSaved);

    for await (const _e of task.sendMessage({ text: "第3轮问题", profile })) {
      // round 3 (kept)
    }

    const compacted = await task.compact({
      profile,
      focus: "重点保留 auth.test.ts 的 401 报错结论",
    });

    // 1) 所有历史工具调用记录零删除
    expect(persistence.listToolCalls("task-1").map((c) => c.id)).toEqual([
      "tc-old-1",
      "tc-kept-2",
    ]);
    expect(compacted.checkpoint.focus).toBe(
      "重点保留 auth.test.ts 的 401 报错结论"
    );
    expect(compacted.checkpoint.toolRoundsCompacted).toBe(1);

    // 2) 压缩请求携带四栏结构规范、用户重点保留要求、文件引用路径规模摘要与旧轮工具轨迹
    const compactCall = model.doGenerateCalls[0]!;
    const compactPromptJson = JSON.stringify(compactCall.prompt);
    expect(compactPromptJson).toContain("目标与用户约束");
    expect(compactPromptJson).toContain("已完成工作与关键产物");
    expect(compactPromptJson).toContain("关键决策与已排除路径");
    expect(compactPromptJson).toContain("未决事项与下一步");
    expect(compactPromptJson).toContain(
      "重点保留 auth.test.ts 的 401 报错结论"
    );
    expect(compactPromptJson).toContain("src/auth.ts");
    expect(compactPromptJson).toContain("pnpm test auth");
    expect(compactPromptJson).toContain("Expected 200, received 401");

    // 3) 压缩后继续对话：保留的第 2 轮附带受预算封顶的 <turn-tool-trajectory>（含工具名、路径与快照 ref，不重放大体积输出）
    for await (const _e of task.sendMessage({ text: "压缩后发问", profile })) {
      // round 4
    }
    const postStreamPrompt = model.doStreamCalls.at(-1)!.prompt;
    const round2AssistantMsg = postStreamPrompt.find(
      (m) =>
        m.role === "assistant" &&
        textOf(m.content).includes("<turn-tool-trajectory>")
    );
    expect(round2AssistantMsg).toBeDefined();
    const trajectoryText = textOf(round2AssistantMsg!.content);
    expect(trajectoryText).toContain("src/token-refresh.ts");
    expect(trajectoryText).toContain(bigToolSaved.snapshot!.ref);
    expect(trajectoryText).not.toContain("大体积投影输出\n大体积投影输出");
    expect(Buffer.byteLength(trajectoryText, "utf8")).toBeLessThan(2500);
  });

  it("点击停止中断手动 /compact 时立即恢复空闲，零检查点、零伪造助手消息写入历史或后续模型上下文", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const controller = new AbortController();
    let streamCall = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        streamCall += 1;
        return { stream: textStream([`第${streamCall}轮回复`]) };
      },
      doGenerate: async ({ abortSignal }) => {
        await new Promise<never>((_, reject) => {
          abortSignal?.addEventListener(
            "abort",
            () => reject(abortSignal.reason ?? new Error("Aborted")),
            { once: true }
          );
        });
        throw new Error("unreachable");
      },
    });
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
    });
    await talkRounds(task, 4);
    const messagesBefore = persistence.listMessages("task-1");

    const compactPromise = task.compact({
      profile,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();

    await expect(compactPromise).rejects.toThrow();
    // 绝不向 messages 表插入任何伪造的 assistant aborted 消息，也不写检查点
    expect(persistence.listMessages("task-1")).toEqual(messagesBefore);
    expect(persistence.listCompactCheckpoints("task-1")).toEqual([]);
    expect(task.record.status).toBe("idle");

    // 后续正常发消息时，模型请求中绝无「压缩已中断」伪造文本
    for await (const _e of task.sendMessage({
      text: "继续正常对话",
      profile,
    })) {
      // ok
    }
    expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).not.toContain(
      "压缩已中断"
    );
  });

  it("检查点后续请求确定性携带活跃现场快照（未截断工作计划、存活终端、活跃目标、以及被压入检查点前仍未实施的 <proposed_plan>）", async () => {
    const persistence = memoryStore();
    const model = compactableModel("四栏压缩摘要正文");
    const runningTerminals = [
      {
        sessionId: "term-alive-1",
        taskId: "",
        name: "dev-server",
        shell: "powershell" as const,
        origin: "agent" as const,
        status: "running" as const,
        title: "pnpm dev (port 5173)",
        titleSource: "auto" as const,
        createdAt: "2026-11-11T08:00:01.000Z",
      },
      {
        sessionId: "term-exited-2",
        taskId: "",
        name: "old-build",
        shell: "powershell" as const,
        origin: "user" as const,
        status: "exited" as const,
        exitCode: 0,
        exitedAt: "2026-11-11T08:00:02.000Z",
        createdAt: "2026-11-11T08:00:00.000Z",
      },
    ];
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
      compactKeepRounds: () => 0,
      terminalSessions: {
        sessionsFor: (taskId) =>
          runningTerminals.map((s) => ({ ...s, taskId })),
      },
    });
    const task = manager.create({ workspacePath: "C:/work/demo" });

    // 1) 写入一条超 1024 字节参数的 update_plan（tool_calls.arguments 被截断，完整参数仅在 tool_result_snapshots）
    const manySteps = Array.from({ length: 18 }, (_, index) => ({
      content: `步骤 ${index + 1}：校验超长模块路径 packages/agent-core/src/context/checkpoint-context-step-${index + 1}.ts`,
      status:
        index === 0
          ? ("completed" as const)
          : index === 1
            ? ("in_progress" as const)
            : ("pending" as const),
    }));
    const fullPlanArgs = JSON.stringify({ steps: manySteps });
    expect(Buffer.byteLength(fullPlanArgs, "utf8")).toBeGreaterThan(1200);
    const planCall = captureToolResult(
      persistence,
      {
        id: "plan-call-1",
        taskId: task.id,
        toolName: "update_plan",
        arguments: fullPlanArgs,
        output: "",
        isError: false,
        createdAt: "2026-11-11T08:00:01.000Z",
      },
      { output: "工作计划已更新", isError: false }
    );
    persistence.insertToolCall(planCall);

    // 2) 设定活跃目标（转已暂停以便测试空闲手动压缩与后续携带活跃目标现场）并记一轮完成判定
    const goal = manager.setGoal(
      task.id,
      "实现非破坏性上下文压缩并通过全部测试"
    );
    persistence.insertGoalVerification({
      id: "gv-1",
      taskId: task.id,
      goalId: goal.id,
      round: 1,
      passed: false,
      outcome: "unpassed",
      reason: "E2E 回归尚未执行",
      nextAction: "执行 pnpm build 与 E2E 验证",
      toolActivity: true,
      createdAt: "2026-11-11T08:00:02.000Z",
    });
    manager.transitionGoal(task.id, "pause");

    // 3) 写入一轮计划模式长方案（将被 compactKeepRounds=0 压入检查点之前）
    persistence.insertMessage({
      id: "plan-u1",
      taskId: task.id,
      role: "user",
      collaborationMode: "plan",
      content: `请先给出完整重构方案：${"背景约束说明 ".repeat(150)}`,
      createdAt: "2026-11-11T08:00:03.000Z",
    });
    const verbatimPlanBody = [
      "1. 新增 compact_checkpoints 双坐标表；",
      "2. 组装模型请求时拼接确定性活跃现场快照；",
      "3. 保留上方全部消息流过程段并内联渲染检查点卡片。",
    ].join("\n");
    persistence.insertMessage({
      id: "plan-a1",
      taskId: task.id,
      role: "assistant",
      collaborationMode: "plan",
      content: `调查完毕，方案如下：\n<proposed_plan>\n${verbatimPlanBody}\n</proposed_plan>`,
      createdAt: "2026-11-11T08:00:04.000Z",
    });

    // 重建恢复任务对象以加载持久化消息并执行手动 /compact
    const freshManager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
      compactKeepRounds: () => 0,
      terminalSessions: {
        sessionsFor: (taskId) =>
          runningTerminals.map((s) => ({ ...s, taskId })),
      },
    });
    const restoredTask = freshManager.get(task.id)!;
    const compactRes = await restoredTask.compact({ profile });
    expect(compactRes.keptRounds).toBe(0);

    // 检查点不作废未实施的 <proposed_plan>
    expect(latestProposedPlan(freshManager.messages(task.id))).toEqual({
      messageId: "plan-a1",
      content: verbatimPlanBody,
    });

    // 用户点击「实施计划」发出实施消息：请求必须携带完整四项活跃现场快照（含第 18 项未截断步骤与一字不差的方案原文）
    for await (const _e of restoredTask.sendMessage({
      text: "请实施这个计划",
      profile,
      collaborationMode: "default",
    })) {
      // implement turn
    }
    const implPrompt = model.doStreamCalls.at(-1)!.prompt;
    const checkpointPromptText = textOf(implPrompt[1]!.content);
    expect(checkpointPromptText).toContain("<compact-summary>");
    expect(checkpointPromptText).toContain("四栏压缩摘要正文");
    expect(checkpointPromptText).toContain("<active-context-snapshot>");
    // 未截断的第 18 个步骤（超过 1024 字节截断线）完整出现
    expect(checkpointPromptText).toContain("checkpoint-context-step-18.ts");
    // 存活终端出现，已退出终端不出现
    expect(checkpointPromptText).toContain("term-alive-1");
    expect(checkpointPromptText).toContain("pnpm dev (port 5173)");
    expect(checkpointPromptText).not.toContain("term-exited-2");
    // 活跃目标及最新完成判定反馈出现
    expect(checkpointPromptText).toContain(
      "实现非破坏性上下文压缩并通过全部测试"
    );
    expect(checkpointPromptText).toContain("执行 pnpm build 与 E2E 验证");
    // 未实施的计划模式完整方案一字不差保留
    expect(checkpointPromptText).toContain(verbatimPlanBody);

    // 实施回合完成后再发下一轮普通对话：旧方案已被实施回合覆盖，不再作为「未实施计划」重复注入
    for await (const _e of restoredTask.sendMessage({
      text: "下一步检查",
      profile,
    })) {
      // follow-up turn
    }
    const nextCheckpointText = textOf(
      model.doStreamCalls.at(-1)!.prompt[1]!.content
    );
    expect(nextCheckpointText).not.toContain(verbatimPlanBody);
  });

  it("冷启动恢复后手动 /compact 纳入 resources 快照开销，压缩前用量与冷态 contextUsage 完全一致", async () => {
    const persistence = memoryStore();
    const resourceSnapshot = fakeResourceSnapshot(
      "项目核心架构规范与安全约束说明。".repeat(40)
    );
    const model = compactableModel("冷态手动压缩四栏摘要");

    const manager1 = createTaskManager({
      persistence,
      languageModelFor: () => model,
      resourcesFor: () => resourceSnapshot,
      compactKeepRounds: () => 1,
      now: fakeClock(),
    });
    const task = manager1.create({ workspacePath: "C:\\work\\cold-compact" });
    await talkRounds(task, 4);

    // 等价重启：新 manager 冷态先测 contextUsage，再恢复任务直接执行手动 /compact
    const manager2 = createTaskManager({
      persistence,
      languageModelFor: () => model,
      resourcesFor: () => resourceSnapshot,
      compactKeepRounds: () => 1,
      now: fakeClock(),
    });
    const coldBefore = manager2.contextUsage(task.id, { resourceSnapshot });
    const restored = manager2.get(task.id)!;
    const compactRes = await restored.compact({ profile });
    expect(compactRes.checkpoint.contextTokensBefore).toBe(coldBefore.tokens);
    expect(compactRes.checkpoint.contextTokensAfter).toBeLessThan(
      compactRes.checkpoint.contextTokensBefore
    );
    expect(manager2.contextUsage(task.id, { resourceSnapshot }).tokens).toBe(
      compactRes.checkpoint.contextTokensAfter
    );
  });

  it("回合内检查点（fromToolRoundId）后续再次压缩不重复统计旧工具轮次，且回合崩溃无 assistant 时仍保留检查点后工具轨迹", () => {
    const messages = [
      {
        id: "u1",
        taskId: "task-intra",
        role: "user" as const,
        content: `第一轮多工具排查任务 ${"详细描述背景信息。".repeat(40)}`,
        createdAt: "2026-11-11T08:00:01.000Z",
      },
      {
        id: "a1",
        taskId: "task-intra",
        role: "assistant" as const,
        content: "第一轮最终答复",
        createdAt: "2026-11-11T08:00:10.000Z",
      },
      {
        id: "u2",
        taskId: "task-intra",
        role: "user" as const,
        content: "第二轮问题",
        createdAt: "2026-11-11T08:00:11.000Z",
      },
      {
        id: "a2",
        taskId: "task-intra",
        role: "assistant" as const,
        content: "第二轮答复",
        createdAt: "2026-11-11T08:00:12.000Z",
      },
    ];
    const toolCalls = [
      {
        id: "tc-1",
        taskId: "task-intra",
        toolName: "read_file",
        arguments: '{"path":"src/old-r1.ts"}',
        output: "OLD_ROUND1_CONTENT",
        toolRoundId: "round-1",
        isError: false,
        createdAt: "2026-11-11T08:00:02.000Z",
      },
      {
        id: "tc-2",
        taskId: "task-intra",
        toolName: "read_file",
        arguments: '{"path":"src/old-r2.ts"}',
        output: "OLD_ROUND2_CONTENT",
        toolRoundId: "round-2",
        isError: false,
        createdAt: "2026-11-11T08:00:03.000Z",
      },
      {
        id: "tc-3",
        taskId: "task-intra",
        toolName: "read_file",
        arguments: '{"path":"src/kept-r3.ts"}',
        output: "KEPT_ROUND3_CONTENT",
        toolRoundId: "round-3",
        isError: false,
        createdAt: "2026-11-11T08:00:05.000Z",
      },
      {
        id: "tc-4",
        taskId: "task-intra",
        toolName: "read_file",
        arguments: '{"path":"src/kept-r4.ts"}',
        output: "KEPT_ROUND4_CONTENT",
        toolRoundId: "round-4",
        isError: false,
        createdAt: "2026-11-11T08:00:06.000Z",
      },
    ];
    const intraCheckpoint = {
      id: "cp-intra-1",
      taskId: "task-intra",
      trigger: "auto" as const,
      summary: "## 目标与用户约束\n- 已归纳 r1 与 r2",
      retainedFrom: {
        boundary: "intra-turn" as const,
        turnMessageId: "u1",
        fromToolRoundId: "round-3",
      },
      turnId: "u1",
      afterToolRoundId: "round-2",
      messagesCompacted: 0,
      toolRoundsCompacted: 2,
      keptRounds: 1,
      contextTokensBefore: 3000,
      contextTokensAfter: 1200,
      createdAt: "2026-11-11T08:00:04.000Z",
    };

    // 1) 后续跨轮准备压缩与回合内前序历史格式化：只统计 round-3 / round-4，不重复计入已归纳的 round-1 / round-2
    const prepared = prepareCompactHistory({
      messages,
      checkpoints: [intraCheckpoint],
      toolCalls,
      keepRounds: 1,
    });
    expect(prepared.olderToolCalls.map((c) => c.id)).toEqual(["tc-3", "tc-4"]);
    expect(prepared.toolRoundsCompacted).toBe(2);
    const preparedTimeline = prepared.timelineItems.join("\n");
    expect(preparedTimeline).toContain("src/kept-r3.ts");
    expect(preparedTimeline).toContain("src/kept-r4.ts");
    expect(preparedTimeline).not.toContain("src/old-r1.ts");
    expect(preparedTimeline).not.toContain("src/old-r2.ts");

    const priorFormatted = formatPriorHistoryForCompactor({
      messages,
      checkpoints: [intraCheckpoint],
      toolCalls,
    });
    expect(priorFormatted.olderToolCalls.map((c) => c.id)).toEqual([
      "tc-3",
      "tc-4",
    ]);
    expect(priorFormatted.toolRoundsCompacted).toBe(2);
    expect(priorFormatted.timelineItems.join("\n")).not.toContain(
      "src/old-r1.ts"
    );

    // 2) 回合内崩溃恢复（u1 尚未落盘 assistant 消息）：检查点后的保留工具轨迹简表仍应挂入模型上下文，不得丢失
    const crashedAssembled = assembleCheckpointModelContext({
      messages: [messages[0]!],
      checkpoints: [intraCheckpoint],
      toolCalls,
    });
    const crashedText = JSON.stringify(crashedAssembled.modelMessages);
    expect(crashedText).toContain("<turn-tool-trajectory>");
    expect(crashedText).toContain("src/kept-r3.ts");
    expect(crashedText).toContain("src/kept-r4.ts");
    expect(crashedText).not.toContain("src/old-r1.ts");
    expect(crashedText).not.toContain("src/old-r2.ts");
  });
});
