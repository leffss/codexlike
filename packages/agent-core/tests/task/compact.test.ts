import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import type { ProviderProfile } from "../../src/provider/provider-profile";
import { createLanguageModelFromProfile } from "../../src/index";
import { createSqliteTaskStore } from "../../src/task/persistence";
import { createAgentTask } from "../../src/task/agent-task";
import type { TaskEvent, TaskRecord } from "../../src/task/types";
import { createTaskManager } from "../../src/task/manager";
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
    expect(persistence.listCompacts("task-1")).toEqual([]);
  });

  it("跨多次受限请求压缩超长原文，后批接续前批摘要", async () => {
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
    expect(
      persistence.compactedMessages("task-1", 0).messages[0]?.content
    ).toBe(longText);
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

  it("重复压缩后分页返回原文，每条消息只出现一次", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const model = compactableModel("旧进展");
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

    const page = persistence.compactedMessages("task-1", 0);
    expect(page.nextOffset).toBe(10);
    expect(page.messages.at(-1)?.content).toBe("第5轮回复");
    const tail = persistence.compactedMessages("task-1", 10);
    expect(tail.nextOffset).toBeNull();
    expect(tail.messages.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(
      new Set([...page.messages, ...tail.messages].map(({ id }) => id)).size
    ).toBe(14);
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

  it("压缩后当前历史是摘要和最近 3 轮，前 2 轮原文可回查", async () => {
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

    const result = await task.compact({ profile });

    // 压缩请求确实带上了被压缩的旧历史（前 2 轮），且不含将被保留的后 3 轮
    const generateCall = model.doGenerateCalls.at(-1)!;
    expect(JSON.stringify(generateCall.prompt)).toContain("第1轮问题");
    expect(JSON.stringify(generateCall.prompt)).toContain("第2轮问题");
    expect(JSON.stringify(generateCall.prompt)).toContain("第2轮回复");
    expect(JSON.stringify(generateCall.prompt)).not.toContain("第4轮问题");

    // 库中消息历史 = 1 条摘要 + 最近 3 轮（6 条原文，顺序在前的是更早轮次）
    const stored = persistence.listMessages("task-1");
    expect(stored).toHaveLength(7);
    expect(stored[0]).toMatchObject({
      role: "compact-summary",
      content: "此前对话的压缩摘要：修复了登录 bug。",
    });
    expect(stored.slice(1).map((m) => m.content)).toEqual([
      "第3轮问题",
      "第3轮回复",
      "第4轮问题",
      "第4轮回复",
      "第5轮问题",
      "第5轮回复",
    ]);

    // compact 记录入库
    const compacts = persistence.listCompacts("task-1");
    expect(compacts).toHaveLength(1);
    expect(compacts[0]).toMatchObject({
      taskId: "task-1",
      summary: "此前对话的压缩摘要：修复了登录 bug。",
      messagesCompacted: 4,
    });

    // 返回值：被压缩条数与保留轮次
    expect(result.compactedMessages).toBe(4);
    expect(result.keptMessages).toHaveLength(6);
    expect(result.summaryMessage.role).toBe("compact-summary");
    expect(persistence.compactedMessages("task-1", 0)).toMatchObject({
      messages: [
        { content: roundQuestion(1) },
        { content: "第1轮回复" },
        { content: "第2轮问题" },
        { content: "第2轮回复" },
      ],
      nextOffset: null,
    });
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

    // 原历史不受损：库与 compact 记录原样
    expect(persistence.listMessages("task-1")).toEqual(before);
    expect(persistence.listCompacts("task-1")).toEqual([]);

    // 可重试：第二次成功，替换生效
    await task.compact({ profile });
    expect(persistence.listMessages("task-1")[0]).toMatchObject({
      role: "compact-summary",
      content: "重试后的摘要",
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

  it("历史过短（≤3 轮）：中文提示且不动库", async () => {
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
    await expect(task.compact({ profile })).rejects.toThrow("没有可压缩的内容");
    expect(persistence.listMessages("task-1")).toHaveLength(6);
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
    expect(persistence.listMessages(record.id)[0]).toEqual(
      result.summaryMessage
    );
  });

  it("保留轮次用完可压缩的用户消息后，再次压缩不会仅重写旧摘要", async () => {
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

    await expect(task.compact({ profile })).rejects.toThrow(
      "当前历史不超过最近 3 轮"
    );
    const restoredTask = createAgentTask({ ...options, history });
    await expect(restoredTask.compact({ profile })).rejects.toThrow(
      "当前历史不超过最近 3 轮"
    );

    expect(model.doGenerateCalls).toHaveLength(1);
    expect(persistence.listMessages(record.id)).toEqual(history);
  });

  it("注入低值保留轮数：当前历史只带指定轮数的原始对话", async () => {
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

    // 保留轮数 = 1：库中 = 摘要 + 第 5 轮（2 条原文）；被压缩的是前 4 轮
    const stored = persistence.listMessages("task-1");
    expect(stored).toHaveLength(3);
    expect(stored[0]).toMatchObject({ role: "compact-summary" });
    expect(stored.slice(1).map((m) => m.content)).toEqual([
      "第5轮问题",
      "第5轮回复",
    ]);
    expect(result.compactedMessages).toBe(8);
    expect(result.keptMessages).toHaveLength(2);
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

  it("历史不超过注入轮数：错误提示携带注入值（文案结构不变，数字动态化）", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const model = compactableModel("摘要");
    const task = createAgentTask({
      record: taskRecord(),
      persistence,
      history: [],
      languageModelFor: () => model,
      now: fakeClock(),
      compactKeepRounds: () => 5,
    });

    await talkRounds(task, 5);
    await expect(task.compact({ profile })).rejects.toThrow(
      "当前历史不超过最近 5 轮"
    );
    expect(model.doGenerateCalls).toHaveLength(0);
  });
});

describe("compact 与工具调用记录的合并融合（工单 03+08）", () => {
  it("压缩落地时同步清理被压缩轮次的工具调用记录（保留轮次的不动）", async () => {
    const persistence = memoryStore();
    persistence.insertTask(taskRecord());
    const summary = "含工具调用的压缩摘要";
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

    // 5 轮对话，第 1、2 轮带工具调用记录（模拟 03 的 insertToolCall）
    for (let i = 1; i <= 5; i += 1) {
      for await (const event of task.sendMessage({
        text: roundQuestion(i),
        profile,
      })) {
        expect(event.type).not.toBe("error");
      }
    }
    const stored = persistence.listMessages("task-1");
    const secondRoundEndAt = stored.filter((m) => m.role === "assistant")[1]!
      .createdAt;
    persistence.insertToolCall({
      id: "tc-1",
      taskId: "task-1",
      toolName: "read_file",
      arguments: "{}",
      output: "第1轮的读取结果",
      isError: false,
      createdAt: secondRoundEndAt,
    });
    persistence.insertToolCall({
      id: "tc-2",
      taskId: "task-1",
      toolName: "read_file",
      arguments: "{}",
      output: "第2轮的读取结果",
      isError: false,
      createdAt: secondRoundEndAt,
    });
    // 保留轮次（第 3 轮内）的工具调用：晚于第 3 轮 user 消息
    persistence.insertToolCall({
      id: "tc-3",
      taskId: "task-1",
      toolName: "grep",
      arguments: "{}",
      output: "第3轮的搜索结果",
      isError: false,
      createdAt: stored.filter((m) => m.role === "user")[3]!.createdAt,
    });
    expect(persistence.listToolCalls("task-1")).toHaveLength(3);

    await task.compact({ profile });

    // 被压缩轮次（1、2）的工具调用清理；保留轮次（3）的不动
    const remaining = persistence.listToolCalls("task-1");
    expect(remaining.map((call) => call.id)).toEqual(["tc-3"]);
  });
});
