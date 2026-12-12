import { crc32, deflateSync } from "node:zlib";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import type { ProviderProfile } from "../../src/provider/provider-profile";
import { createSqliteTaskStore } from "../../src/task/persistence";
import { createAgentTask } from "../../src/task/agent-task";
import type { TaskEvent, TaskRecord } from "../../src/task/types";

/** 测试用 Provider Profile（apiKey 不会被真实使用：模型工厂注入 mock） */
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
    createdAt: "2026-11-10T08:00:00.000Z",
    updatedAt: "2026-11-10T08:00:00.000Z",
  };
}

/** ai v7 起流式文本必须包裹 text-start / text-end part（最小合法形状） */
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

/** 脚本化响应：每次 doStream 调用依次取一项；超出脚本后重复最后一项 */
type ScriptedResponse = { deltas: string[] } | { error: Error };

function scriptedModel(responses: ScriptedResponse[]) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const response = responses[Math.min(call++, responses.length - 1)]!;
      if ("error" in response) {
        throw response.error;
      }
      return { stream: textStream(response.deltas) };
    },
  });
}

/** 固定时钟 + 递增秒，让断言不依赖真实时间 */
function fakeClock() {
  let tick = 0;
  return () => `2026-11-10T08:00:${String(++tick).padStart(2, "0")}.000Z`;
}

async function collect(
  iterable: AsyncIterable<TaskEvent>
): Promise<TaskEvent[]> {
  const events: TaskEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

/** 装配一个挂在首个 delta 之后的流：等 gate 打开后继续输出（测试 abort 时序用） */
function gatedFirstDeltaStream(
  gate: Promise<void>
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    async start(controller) {
      controller.enqueue({ type: "text-start", id: "text-1" });
      controller.enqueue({
        type: "text-delta",
        id: "text-1",
        delta: "部分回复",
      });
      await gate;
      controller.enqueue({
        type: "text-delta",
        id: "text-1",
        delta: "（不应出现）",
      });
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

describe("AgentTask.sendMessage（任务流式循环）", () => {
  it("单轮问答：事件序列为 user-message → assistant-start → delta×2 → assistant-done，消息与状态落库", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord();
    persistence.insertTask(record);
    const model = scriptedModel([{ deltas: ["你好，", "世界"] }]);

    const task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
    });

    const events = await collect(
      task.sendMessage({ text: "打个招呼", profile })
    );

    // 事件序列（正常路径）
    expect(events.map((e) => e.type)).toEqual([
      "user-message",
      "assistant-start",
      "assistant-delta",
      "assistant-delta",
      "assistant-done",
    ]);
    const deltas = events
      .filter(
        (e): e is Extract<TaskEvent, { type: "assistant-delta" }> =>
          e.type === "assistant-delta"
      )
      .map((e) => e.delta);
    expect(deltas).toEqual(["你好，", "世界"]);
    const last = events.at(-1);
    expect(last?.type).toBe("assistant-done");
    if (last?.type === "assistant-done") {
      expect(last.message.content).toBe("你好，世界");
    }

    // 消息落库：user + assistant
    expect(
      persistence.listMessages("task-1").map((m) => [m.role, m.content])
    ).toEqual([
      ["user", "打个招呼"],
      ["assistant", "你好，世界"],
    ]);

    // 任务记录：模型选择已持久化，状态回到 idle
    const stored = persistence.listTasks().at(0);
    expect(stored?.providerProfileId).toBe("profile-1");
    expect(stored?.model).toBe("glm-4.7");
    expect(stored?.status).toBe("idle");
  });

  it("多轮上下文保持：第二轮请求携带第一轮的 user 与 assistant 消息", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord();
    persistence.insertTask(record);
    const model = scriptedModel([
      { deltas: ["第一轮回答"] },
      { deltas: ["第二轮回答"] },
    ]);

    const task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
    });

    await collect(task.sendMessage({ text: "第一问", profile }));
    await collect(task.sendMessage({ text: "第二问", profile }));

    // 第二次调用的 prompt 序列化后包含第一轮完整往返
    expect(model.doStreamCalls).toHaveLength(2);
    const secondPrompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
    expect(secondPrompt).toContain("第一问");
    expect(secondPrompt).toContain("第一轮回答");
    expect(secondPrompt).toContain("第二问");

    // 恢复场景：用同库重建任务（等价应用重启后续聊），历史仍然续上
    const restored = createAgentTask({
      record: persistence.listTasks().at(0)!,
      persistence,
      history: persistence.listMessages("task-1"),
      languageModelFor: () => model,
      now: fakeClock(),
    });
    await collect(restored.sendMessage({ text: "重启后的第三问", profile }));
    const thirdPrompt = JSON.stringify(model.doStreamCalls[2]?.prompt);
    expect(thirdPrompt).toContain("第二问");
    expect(thirdPrompt).toContain("第二轮回答");
    expect(thirdPrompt).toContain("重启后的第三问");
  });

  it("流式中断（abort）：部分文本保留为助手消息，任务可继续发消息", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord();
    persistence.insertTask(record);
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let call = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        if (call++ === 0) {
          return { stream: gatedFirstDeltaStream(gate) };
        }
        return { stream: textStream(["中断后的新回答"]) };
      },
    });

    const task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
    });

    const controller = new AbortController();
    const events: TaskEvent[] = [];
    for await (const event of task.sendMessage({
      text: "慢慢说",
      profile,
      signal: controller.signal,
    })) {
      events.push(event);
      if (event.type === "assistant-delta") {
        controller.abort();
      }
    }
    openGate();

    expect(events.at(-1)?.type).toBe("assistant-aborted");
    const lastEvent = events.at(-1);
    if (lastEvent?.type === "assistant-aborted") {
      expect(lastEvent.message.content).toBe("部分回复");
    }

    // 中断后落库的是部分文本（带中断标记）；状态回 idle
    const messages = persistence.listMessages("task-1");
    expect(messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "慢慢说"],
      ["assistant", "部分回复"],
    ]);
    expect(messages[1]?.aborted).toBe(true);
    expect(persistence.listTasks().at(0)?.status).toBe("idle");

    // 任务可继续：下一轮正常完成
    const second = await collect(
      task.sendMessage({ text: "再来一次", profile })
    );
    const secondLast = second.at(-1);
    expect(secondLast?.type).toBe("assistant-done");
    if (secondLast?.type === "assistant-done") {
      expect(secondLast.message.content).toBe("中断后的新回答");
    }
  });

  it("任务用量（ADR 0029）：中断轮尽力而为——未报 usage 的调用记 0，不阻塞已完成的入账", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord();
    persistence.insertTask(record);
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let call = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        if (call++ === 0) {
          return { stream: gatedFirstDeltaStream(gate) };
        }
        return { stream: textStream(["中断后的新回答"]) };
      },
    });

    const task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
    });

    const controller = new AbortController();
    for await (const event of task.sendMessage({
      text: "慢慢说",
      profile,
      signal: controller.signal,
    })) {
      if (event.type === "assistant-delta") {
        controller.abort();
      }
    }
    openGate();
    // 中断的调用未报 usage：不入账（记 0）
    expect(persistence.listTasks().at(0)?.mainInputTokens ?? 0).toBe(0);

    await collect(task.sendMessage({ text: "再来一次", profile }));
    // 只有第二轮完整调用入账 (1,2)
    const stored = persistence.listTasks().at(0);
    expect(stored?.mainInputTokens).toBe(1);
    expect(stored?.mainOutputTokens).toBe(2);
  });

  it("模型 API 出错：error 事件带中文提示并落库，error 不进上下文，任务可继续使用", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord();
    persistence.insertTask(record);
    const model = scriptedModel([
      {
        error: new APICallError({
          url: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
          requestBodyValues: {},
          statusCode: 401,
          message: "Unauthorized",
        }),
      },
      { deltas: ["恢复后的回答"] },
    ]);

    const task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
    });

    const events = await collect(task.sendMessage({ text: "第一问", profile }));

    const errorEvent = events.find((e) => e.type === "error");
    expect(errorEvent).toBeDefined();
    if (errorEvent?.type === "error") {
      expect(errorEvent.message.role).toBe("error");
      expect(errorEvent.message.content).toContain("模型请求失败");
      expect(errorEvent.message.content).toContain("401");
    }

    // 落库：user + error（无 assistant）
    expect(
      persistence.listMessages("task-1").map((m) => [m.role, m.content])
    ).toEqual([
      ["user", "第一问"],
      ["error", expect.stringContaining("模型请求失败")],
    ]);
    expect(persistence.listTasks().at(0)?.status).toBe("idle");

    // 任务可继续使用，且 error 提示不进入第二轮上下文
    const second = await collect(task.sendMessage({ text: "第二问", profile }));
    expect(second.at(-1)?.type).toBe("assistant-done");
    expect(persistence.listMessages("task-1").map((m) => m.role)).toEqual([
      "user",
      "error",
      "user",
      "assistant",
    ]);
    const secondPrompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
    expect(secondPrompt).toContain("第二问");
    expect(secondPrompt).not.toContain("模型请求失败");
  });

  it("同一任务流式进行中拒绝并发发送", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord();
    persistence.insertTask(record);
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let call = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        if (call++ === 0) {
          return { stream: gatedFirstDeltaStream(gate) };
        }
        return { stream: textStream(["ok"]) };
      },
    });

    const task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
    });

    const first = task.sendMessage({ text: "慢消息", profile });
    const firstIterator = first[Symbol.asyncIterator]();
    await firstIterator.next(); // user-message 事件已产出，任务进入 streaming

    await expect(
      collect(task.sendMessage({ text: "并发消息", profile }))
    ).rejects.toThrow("仍在回复中");

    openGate();
    // 消费完第一个流，任务回到可用状态
    let last: TaskEvent | undefined;
    for (
      let head = await firstIterator.next();
      !head.done;
      head = await firstIterator.next()
    ) {
      last = head.value;
    }
    expect(last?.type).toBe("assistant-done");
  });
});

function pngFixture(width: number, height: number, compressed = false) {
  const chunk = (name: string, data: Buffer) => {
    const type = Buffer.from(name),
      length = Buffer.alloc(4),
      checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(Buffer.concat([type, data])));
    return Buffer.concat([length, type, data, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk(
      "IDAT",
      deflateSync(Buffer.alloc((width * 3 + 1) * height), {
        level: compressed ? 9 : 0,
      })
    ),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

it("MCP binary input follows the selected model capability and budget, including restored history", async () => {
  const store = createSqliteTaskStore(":memory:");
  const record = taskRecord();
  store.insertTask(record);
  const model = scriptedModel([{ deltas: ["ok"] }]);
  let task = createAgentTask({
    record,
    persistence: store,
    languageModelFor: () => model,
  });
  const resource = {
    ref: "binary",
    serverId: "s",
    serverName: "images",
    source: "global" as const,
    workspacePath: record.workspacePath,
    uri: "fixture://image",
    content: "",
    originalBytes: 69,
    completeness: "complete" as const,
    createdAt: record.createdAt,
    binaries: [
      {
        mimeType: "image/png",
        base64:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
        bytes: 69,
        imageTokens: 5120,
      },
    ],
  };
  const capable = {
    ...profile,
    models: [{ id: "vision", imageInput: true }, { id: "text" }],
  };
  try {
    await collect(
      task.sendMessage({
        text: "look",
        profile: capable,
        model: "vision",
        mcpResources: [resource],
      })
    );
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).toContain(
      '"mediaType":"image/png"'
    );
    task = createAgentTask({
      record,
      persistence: store,
      languageModelFor: () => model,
    });
    await collect(
      task.sendMessage({ text: "continue", profile: capable, model: "text" })
    );
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).not.toContain(
      '"mediaType":"image/png"'
    );
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain(
      "模型未声明图片输入支持"
    );
    const normalPng = pngFixture(320, 320);
    const large = {
      ...resource,
      ref: "large",
      originalBytes: normalPng.length,
      binaries: [
        {
          mimeType: "image/png",
          base64: normalPng.toString("base64"),
          bytes: normalPng.length,
          imageTokens: 8192,
        },
      ],
    };
    await collect(
      task.sendMessage({
        text: "large",
        profile: capable,
        model: "vision",
        mcpResources: [large],
      })
    );
    const supportedImage = model.doStreamCalls[2]!.prompt.filter(
      (message) => message.role === "user"
    ).at(-1);
    expect(JSON.stringify(supportedImage)).toContain('"mediaType":"image/png"');
    expect(JSON.stringify(supportedImage)).not.toContain("图片输入预算不足");
    await collect(
      task.sendMessage({
        text: "many images",
        profile: {
          ...capable,
          models: [
            { id: "vision", imageInput: true, contextWindowTokens: 1_000_000 },
            { id: "text" },
          ],
        },
        model: "vision",
        mcpResources: Array.from({ length: 8 }, (_, index) => ({
          ...large,
          ref: `large-${index}`,
        })),
      })
    );
    const boundedImages = model.doStreamCalls[3]!.prompt.filter(
      (message) => message.role === "user"
    ).at(-1);
    expect(JSON.stringify(boundedImages)).toContain("图片输入预算不足");
    const highPng = pngFixture(2000, 2000, true);
    const highResolution = {
      ...resource,
      ref: "high-resolution",
      originalBytes: highPng.length,
      binaries: [
        {
          mimeType: "image/png",
          base64: highPng.toString("base64"),
          bytes: highPng.length,
          imageTokens: 69632,
        },
      ],
    };
    await collect(
      task.sendMessage({
        text: "high resolution",
        profile: capable,
        model: "vision",
        mcpResources: [highResolution],
      })
    );
    const lastUser = model.doStreamCalls[4]!.prompt.filter(
      (message) => message.role === "user"
    ).at(-1);
    expect(JSON.stringify(lastUser)).toContain("图片输入预算不足");
    expect(JSON.stringify(lastUser)).not.toContain('"mediaType":"image/png"');
  } finally {
    store.close();
  }
});
