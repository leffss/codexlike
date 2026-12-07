import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import type { ProviderProfile } from "../../src/provider/provider-profile";
import { createSqliteTaskStore } from "../../src/task/persistence";
import { createAgentTask } from "../../src/task/agent-task";
import type { TaskEvent, TaskRecord } from "../../src/task/types";
import { createBuiltinTools } from "../../src/tools/builtin";

/**
 * 工具轮次 id 贯通（ADR 0041，票 01）：agent 循环为每个工具轮次生成一个稳定 id，
 * 同一轮的所有调用共享、相邻轮不同；id 随 tool-call / tool-result 事件到达，
 * 并随工具调用记录落库。行为级断言只看外部可见结果（事件载荷与 listToolCalls）。
 */

const profile: ProviderProfile = {
  id: "profile-1",
  name: "GLM",
  baseURL: "https://open.bigmodel.cn/api/paas/v4",
  apiKey: "sk-test",
  models: [{ id: "glm-4.7" }],
};

const subProfile: ProviderProfile = {
  id: "sub-profile",
  name: "GLM 子代理",
  baseURL: "https://open.bigmodel.cn/api/paas/v4",
  apiKey: "sk-sub",
  models: [{ id: "glm-4.7-air" }],
};

function taskRecord(workspacePath: string): TaskRecord {
  return {
    id: "task-1",
    title: "demo",
    workspacePath,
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

function usage() {
  return {
    inputTokens: {
      total: 1,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: 2, text: undefined, reasoning: undefined },
  };
}

/** 工具调用轮流式：input 原样入流（传非法 JSON 串可制造参数无效调用） */
function rawToolCallRound(
  calls: { toolCallId: string; toolName: string; input: string }[]
) {
  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      for (const call of calls) {
        controller.enqueue({
          type: "tool-call",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: call.input,
        });
      }
      controller.enqueue({
        type: "finish",
        usage: usage(),
        finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
      });
      controller.close();
    },
  });
  return { stream };
}

function toolCallRound(
  calls: { toolCallId: string; toolName: string; input: unknown }[]
) {
  return rawToolCallRound(
    calls.map((call) => ({ ...call, input: JSON.stringify(call.input) }))
  );
}

function textRound(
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
        usage: usage(),
        finishReason: { unified: "stop" as const, raw: "stop" },
      });
      controller.close();
    },
  });
}

function scriptedModel(
  steps: (
    | { kind: "text"; deltas: string[] }
    | {
        kind: "tool";
        calls: { toolCallId: string; toolName: string; input: unknown }[];
      }
    | {
        kind: "raw-tool";
        calls: { toolCallId: string; toolName: string; input: string }[];
      }
  )[]
) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const step = steps[Math.min(call++, steps.length - 1)]!;
      if (step.kind === "tool") return toolCallRound(step.calls);
      if (step.kind === "raw-tool") return rawToolCallRound(step.calls);
      return { stream: textRound(step.deltas) };
    },
  });
}

function fakeClock() {
  let tick = 0;
  return () => `2026-11-11T08:00:${String(++tick).padStart(2, "0")}.000Z`;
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

function tempWorkspace() {
  const directory = mkdtempSync(join(tmpdir(), "tool-round-id-"));
  writeFileSync(join(directory, "a.txt"), "内容");
  return directory;
}

function makeTask(
  model: MockLanguageModelV4,
  options: {
    workspacePath?: string;
    approvalMode?: TaskRecord["approvalMode"];
    subModel?: MockLanguageModelV4;
  } = {}
) {
  const persistence = createSqliteTaskStore(":memory:");
  const record = taskRecord(options.workspacePath ?? "C:/work/demo");
  record.approvalMode = options.approvalMode ?? "assist";
  persistence.insertTask(record);
  const task = createAgentTask({
    record,
    persistence,
    history: persistence.listMessages(record.id),
    languageModelFor: () => model,
    tools: createBuiltinTools(),
    now: fakeClock(),
    subagents: options.subModel
      ? {
          tools: createBuiltinTools(),
          languageModelFor: () => options.subModel!,
          settings: () => ({ maxConcurrent: 1 }),
          resolveModel: async () => ({
            profile: subProfile,
            model: subProfile.models[0]!.id,
          }),
        }
      : undefined,
  });
  return { task, persistence };
}

function toolCallEvents(events: TaskEvent[]) {
  return events.flatMap((event) =>
    event.type === "tool-call" ? [event.call] : []
  );
}

function toolResultEvents(events: TaskEvent[]) {
  return events.flatMap((event) =>
    event.type === "tool-result" ? [event.call] : []
  );
}

describe("AgentTask 工具轮次 id（ADR 0041）", () => {
  it("同一轮多调用共享 id、相邻轮不同：tool-call / tool-result 事件与落库记录三处一致", async () => {
    const workspace = tempWorkspace();
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "r1-a",
            toolName: "read_file",
            input: { path: "a.txt" },
          },
          {
            toolCallId: "r1-b",
            toolName: "read_file",
            input: { path: "a.txt" },
          },
        ],
      },
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "r2-a",
            toolName: "read_file",
            input: { path: "a.txt" },
          },
        ],
      },
      { kind: "text", deltas: ["完成"] },
    ]);
    const { task, persistence } = makeTask(model, { workspacePath: workspace });

    const events = await collect(task.sendMessage({ text: "读两次", profile }));

    const calls = toolCallEvents(events);
    const results = toolResultEvents(events);
    expect(calls).toHaveLength(3);
    expect(results).toHaveLength(3);
    // 同一轮的全部调用共享一个非空 id
    expect(calls[0]?.toolRoundId).toBeTruthy();
    expect(calls[1]?.toolRoundId).toBe(calls[0]?.toolRoundId);
    // 相邻轮次不同
    expect(calls[2]?.toolRoundId).toBeTruthy();
    expect(calls[2]?.toolRoundId).not.toBe(calls[0]?.toolRoundId);
    // tool-result 事件携带同一轮 id
    expect(results.map((call) => call.toolRoundId)).toEqual(
      calls.map((call) => call.toolRoundId)
    );
    // 落库记录保留 id
    const stored = persistence.listToolCalls("task-1");
    expect(stored.map((call) => call.toolRoundId)).toEqual(
      calls.map((call) => call.toolRoundId)
    );
    persistence.close();
  });

  it("审批拒绝与中断短路：结果沿用本工具轮次 id", async () => {
    // 拒绝路径（ask 档写文件）
    const rejectModel = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "reject-1",
            toolName: "write_file",
            input: { path: "blocked.txt", content: "x" },
          },
        ],
      },
      { kind: "text", deltas: ["好的"] },
    ]);
    const rejected = makeTask(rejectModel, {
      workspacePath: tempWorkspace(),
      approvalMode: "ask",
    });
    const rejectEvents: TaskEvent[] = [];
    for await (const event of rejected.task.sendMessage({
      text: "写文件",
      profile,
    })) {
      rejectEvents.push(event);
      if (event.type === "interaction-request")
        rejected.task.respondApproval(event.interaction.request.id, "reject");
    }
    const [rejectCall] = toolCallEvents(rejectEvents);
    const [rejectResult] = toolResultEvents(rejectEvents);
    expect(rejectCall?.toolRoundId).toBeTruthy();
    expect(rejectResult?.toolRoundId).toBe(rejectCall?.toolRoundId);
    expect(rejectResult?.isError).toBe(true);
    expect(rejected.persistence.listToolCalls("task-1")[0]?.toolRoundId).toBe(
      rejectCall?.toolRoundId
    );
    rejected.persistence.close();

    // 中断短路（tool-call 事件与执行之间点停止）
    const controller = new AbortController();
    const interruptModel = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "interrupt-1",
            toolName: "run_terminal_command",
            input: { command: "echo leaked > interrupted-marker.txt" },
          },
        ],
      },
      { kind: "text", deltas: ["（不应被请求）"] },
    ]);
    const interrupted = makeTask(interruptModel, {
      workspacePath: tempWorkspace(),
    });
    const interruptEvents: TaskEvent[] = [];
    for await (const event of interrupted.task.sendMessage({
      text: "跑命令",
      profile,
      signal: controller.signal,
    })) {
      interruptEvents.push(event);
      if (event.type === "tool-call") controller.abort();
    }
    const [interruptCall] = toolCallEvents(interruptEvents);
    const [interruptResult] = toolResultEvents(interruptEvents);
    expect(interruptResult?.output).toContain("已被用户中断");
    expect(interruptCall?.toolRoundId).toBeTruthy();
    expect(interruptResult?.toolRoundId).toBe(interruptCall?.toolRoundId);
    expect(
      interrupted.persistence.listToolCalls("task-1")[0]?.toolRoundId
    ).toBe(interruptCall?.toolRoundId);
    interrupted.persistence.close();
  });

  it("未注册工具与参数无效：同一轮的错误结果仍共享该轮 id", async () => {
    const model = scriptedModel([
      {
        kind: "raw-tool",
        calls: [
          { toolCallId: "unknown-1", toolName: "no_such_tool", input: "{}" },
          {
            toolCallId: "invalid-1",
            toolName: "read_file",
            input: '{"broken":',
          },
        ],
      },
      { kind: "text", deltas: ["收尾"] },
    ]);
    const { task, persistence } = makeTask(model);

    const events = await collect(task.sendMessage({ text: "试试", profile }));

    const calls = toolCallEvents(events);
    const results = toolResultEvents(events);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.toolRoundId).toBeTruthy();
    expect(calls[1]?.toolRoundId).toBe(calls[0]?.toolRoundId);
    expect(results.map((call) => call.isError)).toEqual([true, true]);
    expect(results[0]?.output).toContain("未注册");
    expect(results[1]?.output).toContain("参数无效");
    expect(results.map((call) => call.toolRoundId)).toEqual([
      calls[0]?.toolRoundId,
      calls[1]?.toolRoundId,
    ]);
    expect(
      persistence.listToolCalls("task-1").map((call) => call.toolRoundId)
    ).toEqual([calls[0]?.toolRoundId, calls[1]?.toolRoundId]);
    persistence.close();
  });

  it("spawn_subagent 延迟回填：轮末 tool-result 与先前 tool-call 共享 id，落库保留", async () => {
    const subModel = new MockLanguageModelV4({
      doStream: async () => ({ stream: textRound(["子代理报告"]) }),
    });
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "spawn-1",
            toolName: "spawn_subagent",
            input: { task: "调研依赖" },
          },
        ],
      },
      { kind: "text", deltas: ["完成"] },
    ]);
    const { task, persistence } = makeTask(model, { subModel });

    const events = await collect(task.sendMessage({ text: "委派", profile }));

    const calls = toolCallEvents(events);
    const results = toolResultEvents(events);
    expect(calls).toHaveLength(1);
    expect(results).toHaveLength(1);
    expect(calls[0]?.toolName).toBe("spawn_subagent");
    expect(calls[0]?.toolRoundId).toBeTruthy();
    // 子代理段事件链携带同一轮次 id（ADR 0041 修复：只含 spawn 的轮次也占号）
    const queued = events.find((event) => event.type === "subagent-queued");
    expect(queued?.toolRoundId).toBe(calls[0]?.toolRoundId);
    const started = events.find((event) => event.type === "subagent-start");
    expect(started?.toolRoundId).toBe(calls[0]?.toolRoundId);
    expect(results[0]?.toolRoundId).toBe(calls[0]?.toolRoundId);
    expect(results[0]?.output).toContain("子代理报告");
    const stored = persistence.listToolCalls("task-1");
    expect(stored).toHaveLength(1);
    expect(stored[0]?.toolRoundId).toBe(calls[0]?.toolRoundId);
    persistence.close();
  });
});
