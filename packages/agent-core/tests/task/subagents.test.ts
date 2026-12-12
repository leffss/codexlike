import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError } from "ai";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import type { ProviderProfile } from "../../src/provider/provider-profile";
import { createTerminalSessionManager } from "../../src/terminal/manager";
import type { PtyPort } from "../../src/terminal/pty-port";
import { createSqliteTaskStore } from "../../src/task/persistence";
import { createAgentTask } from "../../src/task/agent-task";
import { createTaskManager } from "../../src/task/manager";
import type { TaskEvent, TaskRecord } from "../../src/task/types";
import { createBuiltinTools } from "../../src/tools/builtin";
import type { AgentResourceSnapshot } from "../../src/context/resource-types";
import type { ToolDefinition } from "../../src/tools/types";
import { fakeResourceSnapshot } from "./resource-fixture";

it("Compact 裁掉父委派工具行后，重启仍给子代理报告的有界投影和有效详情", () => {
  const directory = mkdtempSync(join(tmpdir(), "compact-subagent-report-"));
  const dbPath = join(directory, "tasks.db");
  const store = createSqliteTaskStore(dbPath);
  const taskId = "task-1";
  const output = `失败原因：构建退出码 7\n${"报告证据📋".repeat(10000)}`;
  const info = {
    ref: "compact-report",
    outputBytes: Buffer.byteLength(output),
    argumentBytes: 16,
    completeness: "complete" as const,
  };
  try {
    store.insertTask(taskRecord(directory));
    store.insertSubagent({
      id: "child-1",
      taskId,
      toolCallId: "parent-call",
      task: "检查构建",
      status: "failed",
      queuedAt: "2026-11-11T08:00:01.000Z",
      startedAt: "2026-11-11T08:00:02.000Z",
      completedAt: "2026-11-11T08:00:04.000Z",
    });
    store.insertToolResultSnapshot({
      ...info,
      taskId,
      executorId: null,
      toolCallId: "parent-call",
      toolName: "spawn_subagent",
      arguments: '{"task":"检查构建"}',
      output,
      isError: true,
      createdAt: "2026-11-11T08:00:04.000Z",
    });
    store.insertToolCall({
      id: "parent-call",
      taskId,
      toolName: "spawn_subagent",
      arguments: '{"task":"检查构建"}',
      output: "失败原因：构建退出码 7",
      isError: true,
      snapshot: info,
      createdAt: "2026-11-11T08:00:04.000Z",
    });
    store.replaceHistory(
      taskId,
      [],
      {
        id: "compact-1",
        taskId,
        summary: "早期轮次已压缩",
        messagesCompacted: 1,
        createdAt: "2026-11-11T08:00:05.000Z",
      },
      "2026-11-11T08:00:05.000Z"
    );
    expect(store.listToolCalls(taskId)).toEqual([]);
  } finally {
    store.close();
  }
  const reopened = createSqliteTaskStore(dbPath);
  try {
    const manager = createTaskManager({ persistence: reopened });
    const child = manager.subagents(taskId)[0]!;
    expect(child.record.toolCallId).toBe("parent-call");
    expect(child.parentResult?.snapshot?.ref).toBe(info.ref);
    expect(child.parentResult?.output).toContain("失败原因：构建退出码 7");
    expect(Buffer.byteLength(child.parentResult!.output)).toBeLessThan(8193);
    expect(manager.toolResultDetails(taskId, "parent-call").text).toContain(
      "失败原因：构建退出码 7"
    );
  } finally {
    reopened.close();
  }
});

const profile: ProviderProfile = {
  id: "main-profile",
  name: "GLM",
  baseURL: "https://open.bigmodel.cn/api/paas/v4",
  apiKey: "sk-test",
  models: [{ id: "glm-4.7" }, { id: "glm-4.6" }],
};

/** 子代理专用 Profile（设置页「子代理模型」引用；默认 null = 同主模型） */
const subProfile: ProviderProfile = {
  id: "sub-profile",
  name: "GLM 子代理",
  baseURL: "https://open.bigmodel.cn/api/paas/v4",
  apiKey: "sk-sub",
  models: [{ id: "glm-4.7-air" }, { id: "glm-4.7-flash" }],
};

function taskRecord(workspacePath: string): TaskRecord {
  return {
    id: "task-1",
    title: "demo",
    workspacePath,
    providerProfileId: null,
    model: null,
    workspaceMode: "local",
    projectId: null,
    workspaceOriginPath: null,
    status: "idle",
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

function finishPart(reason: "stop" | "tool-calls" = "stop") {
  return {
    usage: usage(),
    finishReason: {
      unified: reason,
      raw: reason === "stop" ? "stop" : "tool_calls",
    },
  };
}

/** 文本轮流式（ai v7：text-start/delta/end 包裹，前人踩坑） */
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
      controller.enqueue({ type: "finish", ...finishPart() });
      controller.close();
    },
  });
}

/** 工具调用轮流式（finishReason 为 tool-calls，工具由循环执行后回填） */
function toolCallRound(
  toolCalls: { toolCallId: string; toolName: string; input: unknown }[]
) {
  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      for (const call of toolCalls) {
        controller.enqueue({
          type: "tool-call",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: JSON.stringify(call.input),
        });
      }
      controller.enqueue({ type: "finish", ...finishPart("tool-calls") });
      controller.close();
    },
  });
  return { stream };
}

/** 思考 + 工具调用轮流式（子代理模型先思考、出正文再调工具） */
function reasoningToolTextRound(
  reasoning: string[],
  text: string[],
  toolCalls: { toolCallId: string; toolName: string; input: unknown }[]
) {
  return new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      controller.enqueue({ type: "reasoning-start", id: "rs-1" });
      for (const delta of reasoning) {
        controller.enqueue({ type: "reasoning-delta", id: "rs-1", delta });
      }
      controller.enqueue({ type: "reasoning-end", id: "rs-1" });
      controller.enqueue({ type: "text-start", id: "text-1" });
      for (const delta of text) {
        controller.enqueue({ type: "text-delta", id: "text-1", delta });
      }
      controller.enqueue({ type: "text-end", id: "text-1" });
      for (const call of toolCalls) {
        controller.enqueue({
          type: "tool-call",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: JSON.stringify(call.input),
        });
      }
      controller.enqueue({ type: "finish", ...finishPart("tool-calls") });
      controller.close();
    },
  });
}

/** 思考 + 文本轮流式 */
function reasoningTextRoundStream(
  reasoning: string[],
  text: string[]
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "reasoning-start", id: "rs-1" });
      for (const delta of reasoning) {
        controller.enqueue({ type: "reasoning-delta", id: "rs-1", delta });
      }
      controller.enqueue({ type: "reasoning-end", id: "rs-1" });
      controller.enqueue({ type: "text-start", id: "text-1" });
      for (const delta of text) {
        controller.enqueue({ type: "text-delta", id: "text-1", delta });
      }
      controller.enqueue({ type: "text-end", id: "text-1" });
      controller.enqueue({ type: "finish", ...finishPart() });
      controller.close();
    },
  });
}

type ScriptedStep =
  | { kind: "text"; deltas: string[] }
  | {
      kind: "tool";
      calls: { toolCallId: string; toolName: string; input: unknown }[];
    }
  | {
      kind: "reasoning-tool-text";
      reasoning: string[];
      text: string[];
      calls: { toolCallId: string; toolName: string; input: unknown }[];
    }
  | { kind: "reasoning-text"; reasoning: string[]; text: string[] };

function scriptedModel(steps: ScriptedStep[]) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const step = steps[Math.min(call++, steps.length - 1)]!;
      if (step.kind === "tool") {
        return toolCallRound(step.calls);
      }
      if (step.kind === "reasoning-tool-text") {
        return {
          stream: reasoningToolTextRound(step.reasoning, step.text, step.calls),
        };
      }
      if (step.kind === "reasoning-text") {
        return {
          stream: reasoningTextRoundStream(step.reasoning, step.text),
        };
      }
      return { stream: textRound(step.deltas) };
    },
  });
}

function fakeClock() {
  let tick = 0;
  return () => `2026-11-11T08:00:${String(++tick).padStart(2, "0")}.000Z`;
}

/** 每轮调用指定工具的循环子模型；脚本协议 ID 与宿主持久 ID 独立。 */
function toolLoopModel(toolCallIds: (seq: number) => string, toolName: string) {
  let seq = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      seq += 1;
      return toolCallRound([
        { toolCallId: toolCallIds(seq), toolName, input: {} },
      ]);
    },
  });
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

interface SubagentHarnessOptions {
  workspacePath: string;
  /** 主模型脚本 */
  main: ScriptedStep[];
  /** 子代理模型脚本（每个子代理共用同一 mock 实例，按调用次序消费） */
  sub?: ScriptedStep[];
  /** 直接注入子代理模型（与 sub 脚本二选一；用于受控挂起等复杂场景） */
  subModel?: MockLanguageModelV4;
  /** 子代理模型解析（缺省固定返回 sub-profile 第一项模型） */
  resolveModel?: () => Promise<{
    profile: ProviderProfile;
    model: string;
  } | null>;
  /** 并发上限（缺省 3） */
  maxConcurrent?: number;
  /**
   * 子代理工具轮次上限 resolver（执行设置 ADR 0017；缺省未注入 = 默认 200）。
   * 直接透传 SubagentsConfig，测试据此注入低值断言提前截断与动态标记。
   */
  toolRoundsLimit?: () => number;
  /** 审批模式 */
  approvalMode?: TaskRecord["approvalMode"];
  resources?: () => AgentResourceSnapshot;
  systemPrompt?: string;
  subTools?: ToolDefinition[];
  /** 文件库路径（缺省 :memory:；文件库支持关-重开等价重启场景） */
  dbPath?: string;
}

/** 终端会话策略注入测试用的最小端口：子代理脚本不触终端工具，进程能力不生效 */
function stubPtyPort(): PtyPort {
  return {
    spawn: () => {
      throw new Error("策略注入测试不应触发 spawn");
    },
  };
}

/**
 * 装配带子代理的任务：主/子模型用不同 mock（profile.id 区分），
 * 工具集为内置六件（不含 spawn_subagent，由任务按 subagents 配置追加）。
 */
function makeSubagentTask(options: SubagentHarnessOptions) {
  const mainModel = scriptedModel(options.main);
  const subModel =
    options.subModel ??
    scriptedModel(
      options.sub ?? [{ kind: "text", deltas: ["子代理默认报告"] }]
    );
  const persistence = createSqliteTaskStore(options.dbPath ?? ":memory:");
  const record = taskRecord(options.workspacePath);
  record.approvalMode = options.approvalMode ?? "assist";
  persistence.insertTask(record);
  const task = createAgentTask({
    record,
    persistence,
    history: persistence.listMessages(record.id),
    languageModelFor: (p) => (p.id === subProfile.id ? subModel : mainModel),
    tools: createBuiltinTools(),
    resources: options.resources,
    systemPrompt: options.systemPrompt,
    subagents: {
      // 子代理可用工具：内置六件（实现侧必须剔除 spawn_subagent 防递归）
      tools: options.subTools ?? createBuiltinTools(),
      languageModelFor: (p) => (p.id === subProfile.id ? subModel : mainModel),
      settings: () => ({ maxConcurrent: options.maxConcurrent ?? 3 }),
      resolveModel:
        options.resolveModel ??
        (async () => ({
          profile: subProfile,
          model: subProfile.models[0]!.id,
        })),
      toolRoundsLimit: options.toolRoundsLimit,
    },
    now: fakeClock(),
  });
  return { task, persistence, mainModel, subModel };
}

describe("子代理（spawn_subagent，GLOSSARY「子代理」）", () => {
  it("子代理和延迟报告有界回填，分页原次结果并在重启后保留执行者归属", async () => {
    const directory = mkdtempSync(join(tmpdir(), "sub-result-"));
    const dbPath = join(directory, "tasks.db");
    const original = "原次中文🧪证据\n".repeat(7000) + "Error: 真实失败证据";
    const report = "委派报告📋\n".repeat(7000);
    let runs = 0;
    let step = 0;
    const sub = new MockLanguageModelV4({
      doStream: async () => {
        if (step++ === 0)
          return toolCallRound([
            { toolCallId: "repeat", toolName: "long_result", input: {} },
          ]);
        if (step === 2) {
          const saved = persistence.listSubagentToolCalls("task-1")[0]!;
          expect(saved.snapshot).toBeDefined();
          return toolCallRound([
            {
              toolCallId: "repeat",
              toolName: "read_tool_result",
              input: { ref: saved.snapshot!.ref },
            },
          ]);
        }
        return { stream: textRound([report]) };
      },
    });
    const { task, persistence, mainModel } = makeSubagentTask({
      workspacePath: directory,
      dbPath,
      subModel: sub,
      subTools: [
        {
          name: "long_result",
          description: "long",
          permission: "readonly",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            runs++;
            return { output: original, isError: true };
          },
        },
      ],
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "repeat",
              toolName: "spawn_subagent",
              input: { task: "完整委派说明🧭".repeat(400) },
            },
          ],
        },
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "repeat",
              toolName: "read_tool_result",
              input: {
                get ref() {
                  return persistence.listToolCalls("task-1")[0]!.snapshot!.ref;
                },
              },
            },
          ],
        },
        { kind: "text", deltas: ["完成"] },
      ],
    });
    await collect(task.sendMessage({ text: "开始", profile }));
    const results = (model: MockLanguageModelV4, index: number) =>
      model.doStreamCalls[index]!.prompt.flatMap((m) =>
        m.role === "tool" ? m.content : []
      ).filter((p) => p.type === "tool-result");
    expect(
      Buffer.byteLength(JSON.stringify(results(sub, 1)[0]!.output))
    ).toBeLessThan(8192);
    expect(JSON.stringify(results(sub, 1))).toContain("真实失败证据");
    const page = JSON.parse(
      (results(sub, 2).at(-1)!.output as { value: string }).value
    );
    expect(page.text).toContain("原次中文🧪证据");
    expect(
      Buffer.byteLength(JSON.stringify(results(mainModel, 1)[0]!.output))
    ).toBeLessThan(8192);
    expect(runs).toBe(1);
    expect(
      JSON.parse(
        (results(mainModel, 2).at(-1)!.output as { value: string }).value
      ).text
    ).toContain("委派报告📋");
    expect(persistence.listToolCalls("task-1")[1]?.snapshot).toBeUndefined();
    expect(
      persistence.listSubagentToolCalls("task-1")[1]!.snapshot
    ).toBeUndefined();
    persistence.close();
    const restored = createSqliteTaskStore(dbPath);
    try {
      const manager = createTaskManager({ persistence: restored });
      const actor = manager.subagents("task-1")[0]!;
      expect(actor.toolCalls[0]?.snapshot).toBeDefined();
      expect(actor.record.task).not.toContain("完整委派说明🧭".repeat(400));
      const tool = restored.listSubagentToolCalls("task-1")[0]!;
      expect(manager.toolResultDetails("task-1", tool.id).text).toContain(
        "原次中文🧪证据"
      );
      expect(
        restored.toolResultSnapshotForCall("task-1", tool.id)?.output
      ).toBe(original);
      expect(
        restored.toolResultSnapshotForCall("task-1", tool.id)?.executorId
      ).toBe(tool.subagentId);
      const spawn = restored.listToolCalls("task-1")[0]!;
      expect(
        restored.toolResultSnapshotForCall("task-1", spawn.id)?.output
      ).toBe(report);
      expect(restored.listSubagents("task-1")[0]?.toolCallId).toBe(spawn.id);
    } finally {
      restored.close();
    }
  });

  it("子代理快照保存失败保留实际成功或失败，源工具各执行一次且没有可用引用", async () => {
    const directory = mkdtempSync(join(tmpdir(), "sub-save-failure-"));
    const dbPath = join(directory, "tasks.db");
    let runs = 0;
    const { task, persistence, subModel } = makeSubagentTask({
      workspacePath: directory,
      dbPath,
      subTools: [
        {
          name: "source",
          description: "source",
          permission: "readonly",
          parameters: {
            type: "object",
            properties: { fail: { type: "boolean" } },
          },
          execute: async (input) => {
            runs++;
            return {
              output:
                "中文🧪".repeat(20000) +
                ((input as { fail: boolean }).fail
                  ? "\nError: 原操作失败"
                  : "\n原操作成功"),
              isError: (input as { fail: boolean }).fail,
            };
          },
        },
      ],
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "spawn",
              toolName: "spawn_subagent",
              input: { task: "保存失败" },
            },
          ],
        },
        { kind: "text", deltas: ["完成"] },
      ],
      sub: [
        {
          kind: "tool",
          calls: [
            { toolCallId: "one", toolName: "source", input: { fail: false } },
            { toolCallId: "two", toolName: "source", input: { fail: true } },
          ],
        },
        { kind: "text", deltas: ["报告"] },
      ],
    });
    const connection = new DatabaseSync(dbPath);
    connection.exec(
      "CREATE TRIGGER fail_snapshots BEFORE INSERT ON tool_result_snapshots BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END"
    );
    connection.close();
    try {
      const events = await collect(task.sendMessage({ text: "执行", profile }));
      const calls = events.flatMap((event) =>
        event.type === "subagent-tool" && event.phase === "result"
          ? [event.call]
          : []
      );
      expect(calls.map((call) => call.isError)).toEqual([false, true]);
      expect(runs).toBe(2);
      for (const call of calls) {
        expect(call.snapshot).toBeUndefined();
        expect(call.output).toContain("操作已执行但详情保存失败");
        expect(call.output).not.toContain("read_tool_result");
        expect(Buffer.byteLength(call.output)).toBeLessThanOrEqual(8192);
      }
      expect(JSON.stringify(subModel.doStreamCalls[1]?.prompt)).toContain(
        "原操作失败"
      );
    } finally {
      persistence.close();
    }
  });

  it("主任务和子代理的长计划保留轻量状态与当前下一步，原参数只从快照读取", async () => {
    const directory = mkdtempSync(join(tmpdir(), "long-plan-"));
    const steps = Array.from({ length: 40 }, (_, i) => ({
      content: `${i}：核实中文计划🧭${"证据".repeat(65)}`,
      status: i < 10 ? "completed" : i === 10 ? "in_progress" : "pending",
    }));
    const { task, persistence } = makeSubagentTask({
      workspacePath: directory,
      main: [
        {
          kind: "tool",
          calls: [
            { toolCallId: "plan", toolName: "update_plan", input: { steps } },
            {
              toolCallId: "spawn",
              toolName: "spawn_subagent",
              input: { task: "计划" },
            },
          ],
        },
        { kind: "text", deltas: ["完成"] },
      ],
      sub: [
        {
          kind: "tool",
          calls: [
            { toolCallId: "plan", toolName: "update_plan", input: { steps } },
          ],
        },
        { kind: "text", deltas: ["完成"] },
      ],
    });
    try {
      const events = await collect(task.sendMessage({ text: "计划", profile }));
      const calls = events
        .flatMap((e) =>
          e.type === "tool-call" || e.type === "tool-result"
            ? [e.call]
            : e.type === "subagent-tool"
              ? [e.call]
              : []
        )
        .filter((c) => c.toolName === "update_plan");
      expect(calls).toHaveLength(4);
      for (const call of calls) {
        const args = JSON.parse(call.arguments);
        expect(args._preview.plan.statuses).toBe(
          "ccccccccccippppppppppppppppppppppppppppp"
        );
        expect(args._preview.plan.current.content).toContain(
          "10：核实中文计划🧭"
        );
        expect(args._preview.plan.next.content).toContain("11：核实中文计划🧭");
        expect(Buffer.byteLength(call.arguments)).toBeLessThan(1024);
        expect(
          persistence.toolResultSnapshotForCall("task-1", call.id)?.arguments
        ).toBe(JSON.stringify({ steps }));
      }
    } finally {
      persistence.close();
    }
  });

  it("并行子代理重复协议ID时只能分页自身快照，主任务不能读取子代理私有结果", async () => {
    const directory = mkdtempSync(join(tmpdir(), "sub-isolation-"));
    const originals = {
      A: "甲🧪原次内容\n".repeat(6000),
      B: "乙📋原次内容\n".repeat(6000),
    };
    const rounds = new Map<string, number>();
    const restoredPages = new Map<string, string>();
    const sub = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const actor = JSON.stringify(
          prompt.find((m) => m.role === "user")
        ).includes("actor-A")
          ? "A"
          : "B";
        const round = rounds.get(actor) ?? 0;
        rounds.set(actor, round + 1);
        if (round === 0)
          return toolCallRound([
            { toolCallId: "repeat", toolName: "long_result", input: { actor } },
          ]);
        await vi.waitFor(() =>
          expect(
            persistence
              .listSubagentToolCalls("task-1")
              .filter((c) => c.toolName === "long_result")
          ).toHaveLength(2)
        );
        const all = persistence
          .listSubagentToolCalls("task-1")
          .filter((c) => c.toolName === "long_result");
        const own = all.find((c) => c.arguments.includes(actor))!;
        if (round === 1)
          return toolCallRound([
            {
              toolCallId: "repeat",
              toolName: "read_tool_result",
              input: { ref: all.find((c) => c.id !== own.id)!.snapshot!.ref },
            },
          ]);
        const last = prompt
          .flatMap((m) => (m.role === "tool" ? m.content : []))
          .filter((p) => p.type === "tool-result")
          .at(-1)!;
        const output = (last.output as { value: string }).value;
        let offset = 0;
        if (round === 2) expect(output).toContain("无权读取其他执行者");
        else {
          const page = JSON.parse(output);
          restoredPages.set(
            actor,
            (restoredPages.get(actor) ?? "") + page.text
          );
          if (page.nextOffset === null)
            return { stream: textRound([`actor-${actor} 完成`]) };
          offset = page.nextOffset;
        }
        return toolCallRound([
          {
            toolCallId: "repeat",
            toolName: "read_tool_result",
            input: { ref: own.snapshot!.ref, offset },
          },
        ]);
      },
    });
    const { task, persistence, mainModel } = makeSubagentTask({
      workspacePath: directory,
      subModel: sub,
      subTools: [
        {
          name: "long_result",
          description: "long",
          permission: "readonly",
          parameters: {
            type: "object",
            properties: { actor: { type: "string" } },
            required: ["actor"],
          },
          execute: async (input) => ({
            output: originals[(input as { actor: "A" | "B" }).actor],
            isError: false,
          }),
        },
      ],
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "a",
              toolName: "spawn_subagent",
              input: { task: "actor-A" },
            },
            {
              toolCallId: "b",
              toolName: "spawn_subagent",
              input: { task: "actor-B" },
            },
          ],
        },
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "a",
              toolName: "read_tool_result",
              input: {
                get ref() {
                  return persistence
                    .listSubagentToolCalls("task-1")
                    .find((c) => c.snapshot)!.snapshot!.ref;
                },
              },
            },
          ],
        },
        { kind: "text", deltas: ["完成"] },
      ],
    });
    try {
      await collect(task.sendMessage({ text: "并行", profile }));
      expect(restoredPages.get("A")).toBe(originals.A);
      expect(restoredPages.get("B")).toBe(originals.B);
      const calls = persistence.listSubagentToolCalls("task-1");
      expect(calls.filter((c) => c.snapshot)).toHaveLength(2);
      expect(new Set(calls.map((c) => c.id)).size).toBe(calls.length);
      expect(
        JSON.stringify(mainModel.doStreamCalls.at(-1)?.prompt)
      ).not.toContain("原次内容");
      expect(JSON.stringify(mainModel.doStreamCalls.at(-1)?.prompt)).toContain(
        "无权读取其他执行者"
      );
    } finally {
      persistence.close();
    }
  });

  it("任务用量（ADR 0029）：子代理逐轮 usage 入子代理列，与主任务列分账", async () => {
    const directory = mkdtempSync(join(tmpdir(), "codexlike-sub-usage-"));
    const { task, persistence } = makeSubagentTask({
      workspacePath: directory,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "del-1",
              toolName: "spawn_subagent",
              input: { task: "跑两轮计划的调研" },
            },
          ],
        },
        { kind: "text", deltas: ["主任务收尾"] },
      ],
      // 子代理 3 次 streamText（两轮计划 + 报告）：usage 各记 (1,2)
      sub: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "sub-1",
              toolName: "update_plan",
              input: { steps: [{ content: "步骤", status: "in_progress" }] },
            },
          ],
        },
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "sub-2",
              toolName: "update_plan",
              input: { steps: [{ content: "步骤", status: "completed" }] },
            },
          ],
        },
        { kind: "text", deltas: ["子代理报告"] },
      ],
    });

    await collect(task.sendMessage({ text: "委派一个子代理", profile }));

    const stored = persistence.listTasks()[0];
    // 主任务 2 次 streamText（委派轮 + 收尾轮）、子代理 3 次，各记 (1,2)：分账不混
    expect(stored?.mainInputTokens).toBe(2);
    expect(stored?.mainOutputTokens).toBe(4);
    expect(stored?.subagentInputTokens).toBe(3);
    expect(stored?.subagentOutputTokens).toBe(6);
    persistence.close();
  });

  it("C02：跨生成轮复用 provider 委派 ID 仍分别持久化新报告，协议保留原 ID", async () => {
    const directory = mkdtempSync(join(tmpdir(), "codexlike-call-ids-"));
    const dbPath = join(directory, "task.db");
    const { task, persistence, mainModel } = makeSubagentTask({
      workspacePath: directory,
      dbPath,
      main: [
        ...["第一项调研", "第二项调研"].map((task): ScriptedStep => ({
          kind: "tool",
          calls: [
            {
              toolCallId: "reused-provider-id",
              toolName: "spawn_subagent",
              input: { task },
            },
          ],
        })),
        { kind: "text", deltas: ["两份新报告均已收到"] },
      ],
      sub: [
        { kind: "text", deltas: ["report-1"] },
        { kind: "text", deltas: ["report-2"] },
      ],
    });
    let stored: ReturnType<typeof persistence.listToolCalls>;
    try {
      const events = await collect(
        task.sendMessage({ text: "连续委派", profile })
      );
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      expect(events.at(-1)?.type).toBe("assistant-done");
      stored = persistence.listToolCalls(task.id);
      expect(stored.map((call) => call.output)).toEqual([
        "report-1",
        "report-2",
      ]);
      expect(new Set(stored.map((call) => call.id)).size).toBe(2);
      expect(stored.every((call) => call.id !== "reused-provider-id")).toBe(
        true
      );
      expect(
        events.flatMap((event) =>
          event.type === "subagent-start" ? [event.toolCallId] : []
        )
      ).toEqual(stored.map((call) => call.id));
      expect(
        events.flatMap((event) =>
          event.type === "tool-result" ? [event.call] : []
        )
      ).toEqual(stored);
      const protocolResults = mainModel.doStreamCalls[2]!.prompt.flatMap(
        (message) => (message.role === "tool" ? message.content : [])
      );
      expect(protocolResults).toEqual([
        expect.objectContaining({
          toolCallId: "reused-provider-id",
          output: { type: "text", value: "report-1" },
        }),
        expect.objectContaining({
          toolCallId: "reused-provider-id",
          output: { type: "text", value: "report-2" },
        }),
      ]);
    } finally {
      persistence.close();
    }
    const reopened = createSqliteTaskStore(dbPath);
    try {
      expect(reopened.listToolCalls(task.id)).toEqual(stored);
      expect(
        createTaskManager({ persistence: reopened }).subagents(task.id)
      ).toHaveLength(2);
    } finally {
      reopened.close();
    }
  });

  it("C02：并行子代理跨轮复用 provider ID，审批、工具上下文和持久记录按宿主 ID 关联", async () => {
    const executedIds: (string | undefined)[] = [];
    const steps = new Map<string, number>();
    const subModel = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const task = JSON.stringify(
          prompt.find((message) => message.role === "user")
        );
        const step = steps.get(task) ?? 0;
        steps.set(task, step + 1);
        return step < 2
          ? toolCallRound([
              {
                toolCallId: "reused-child-call",
                toolName: "write",
                input: { step },
              },
            ])
          : { stream: textRound(["独立报告"]) };
      },
    });
    const { task, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      approvalMode: "ask",
      main: [
        {
          kind: "tool",
          calls: ["甲", "乙"].map((task) => ({
            toolCallId: `delegate-${task}`,
            toolName: "spawn_subagent",
            input: { task },
          })),
        },
        { kind: "text", deltas: ["汇总完成"] },
      ],
      subModel,
      subTools: [
        {
          name: "write",
          description: "受审批的写入边界",
          permission: "write",
          parameters: { type: "object" },
          async execute(_args, context) {
            executedIds.push(context.toolCallId);
            return { output: "写入完成", isError: false };
          },
        },
      ],
    });
    try {
      const events: TaskEvent[] = [];
      for await (const event of task.sendMessage({
        text: "并行验证",
        profile,
      })) {
        events.push(event);
        if (event.type === "interaction-request")
          task.respondApproval(event.interaction.request.id, "approve");
      }
      const reports = events.filter(
        (event) => event.type === "subagent-report"
      );
      expect(reports.map((event) => event.ok)).toEqual([true, true]);
      const calls = persistence.listSubagentToolCalls(task.id);
      expect(calls).toHaveLength(4);
      expect(new Set(calls.map((call) => call.id)).size).toBe(4);
      expect(calls.every((call) => call.id !== "reused-child-call")).toBe(true);
      expect(new Set(executedIds)).toEqual(
        new Set(calls.map((call) => call.id))
      );
      const interactions = persistence.listInteractions(task.id);
      expect(interactions).toHaveLength(4);
      for (const { request } of interactions) {
        expect(request.source.kind).toBe("subagent");
        expect(
          calls.find((call) => call.id === request.toolCallId)
        ).toMatchObject({
          subagentId:
            request.source.kind === "subagent"
              ? request.source.subagentId
              : "missing",
        });
      }
      const results = events.flatMap((event) =>
        event.type === "subagent-tool" && event.phase === "result"
          ? [event.call.id]
          : []
      );
      expect(new Set(results)).toEqual(new Set(calls.map((call) => call.id)));
      const protocolResults = subModel.doStreamCalls.flatMap(({ prompt }) =>
        prompt.flatMap((message) =>
          message.role === "tool" ? message.content : []
        )
      );
      expect(protocolResults).toHaveLength(6);
      expect(
        protocolResults.every(
          (part) =>
            part.type === "tool-result" &&
            part.toolCallId === "reused-child-call"
        )
      ).toBe(true);
    } finally {
      persistence.close();
    }
  });

  it.each([
    { end: "error-part", text: "" },
    { end: "error-part", text: "已展示正文" },
    { end: "iterator-throw", text: "" },
    { end: "iterator-throw", text: "已展示正文" },
  ])(
    "F20：$end 后逐轮正文与思考恰好保存一次（正文：$text）",
    async ({ end, text }) => {
      const directory = mkdtempSync(join(tmpdir(), "codexlike-partial-round-"));
      const dbPath = join(directory, "task.db");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const subModel = new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              controller.enqueue({ type: "reasoning-start", id: "reasoning" });
              controller.enqueue({
                type: "reasoning-delta",
                id: "reasoning",
                delta: "已展示思考",
              });
              controller.enqueue({ type: "reasoning-end", id: "reasoning" });
              if (text) {
                controller.enqueue({ type: "text-start", id: "text" });
                controller.enqueue({
                  type: "text-delta",
                  id: "text",
                  delta: text,
                });
                controller.enqueue({ type: "text-end", id: "text" });
              }
            },
            async pull(controller) {
              await gate;
              const error = new Error("生成流中途失败");
              if (end === "iterator-throw") controller.error(error);
              else {
                controller.enqueue({ type: "error", error });
                controller.close();
              }
            },
          }),
        }),
      });
      const { task, persistence } = makeSubagentTask({
        workspacePath: directory,
        dbPath,
        main: [
          {
            kind: "tool",
            calls: [
              {
                toolCallId: "delegate",
                toolName: "spawn_subagent",
                input: { task: "保留部分过程" },
              },
            ],
          },
          { kind: "text", deltas: ["失败报告已收到"] },
        ],
        subModel,
      });
      try {
        const events: TaskEvent[] = [];
        for await (const event of task.sendMessage({
          text: "部分输出失败",
          profile,
        })) {
          events.push(event);
          if (
            event.type === (text ? "subagent-text-delta" : "subagent-reasoning")
          )
            release();
        }
        expect(
          events
            .filter((event) => event.type === "subagent-reasoning")
            .map((event) => event.delta)
        ).toEqual(["已展示思考"]);
        const rounds = persistence.listSubagentMessages(task.id);
        expect(rounds).toHaveLength(1);
        expect(rounds[0]).toMatchObject({
          content: text,
          reasoning: "已展示思考",
        });
        expect(
          events.find((event) => event.type === "subagent-report")
        ).toMatchObject({
          ok: false,
          report: expect.stringContaining("生成流中途失败"),
        });
        expect(events.at(-1)?.type).toBe("assistant-done");
      } finally {
        persistence.close();
      }
      const reopened = createSqliteTaskStore(dbPath);
      try {
        const snapshots = createTaskManager({
          persistence: reopened,
        }).subagents(task.id);
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]?.messages).toHaveLength(1);
        expect(snapshots[0]?.messages[0]).toMatchObject({
          content: text,
          reasoning: "已展示思考",
        });
      } finally {
        reopened.close();
      }
    }
  );

  it("R2：中断轮正文思考保存失败必须报告失败，不把旧轮重复写入或伪装完成", async () => {
    const store = createSqliteTaskStore(":memory:");
    const record = taskRecord("C:/work/demo");
    store.insertTask(record);
    const main = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "delegate",
            toolName: "spawn_subagent",
            input: { task: "中断持久化" },
          },
        ],
      },
      { kind: "text", deltas: ["不应请求"] },
    ]);
    let round = 0;
    const sub = new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => {
        if (round++ === 0)
          return {
            stream: reasoningToolTextRound(
              ["旧轮思考"],
              ["旧轮正文"],
              [{ toolCallId: "unknown", toolName: "unknown", input: {} }]
            ),
          };
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              const onAbort = () =>
                controller.error(new DOMException("Aborted", "AbortError"));
              abortSignal?.addEventListener("abort", onAbort, { once: true });
              if (abortSignal?.aborted) {
                onAbort();
                return;
              }
              controller.enqueue({ type: "reasoning-start", id: "reasoning" });
              controller.enqueue({
                type: "reasoning-delta",
                id: "reasoning",
                delta: "中断轮思考",
              });
              controller.enqueue({ type: "reasoning-end", id: "reasoning" });
              controller.enqueue({ type: "text-start", id: "text" });
              controller.enqueue({
                type: "text-delta",
                id: "text",
                delta: "中断轮正文",
              });
            },
          }),
        };
      },
    });
    let failOnce = true;
    const task = createAgentTask({
      record,
      persistence: {
        ...store,
        insertSubagentMessage(message) {
          if (failOnce && message.content === "中断轮正文") {
            failOnce = false;
            throw new Error("中断轮过程保存失败");
          }
          store.insertSubagentMessage(message);
        },
      },
      languageModelFor: () => main,
      subagents: {
        tools: [],
        languageModelFor: () => sub,
        settings: () => ({ maxConcurrent: 1 }),
        resolveModel: async () => ({ profile, model: profile.models[0]!.id }),
      },
    });
    const abort = new AbortController();
    try {
      const events: TaskEvent[] = [];
      for await (const event of task.sendMessage({
        text: "中断后保存",
        profile,
        signal: abort.signal,
      })) {
        events.push(event);
        if (event.type === "subagent-text-delta" && event.roundIndex === 1)
          abort.abort();
      }
      expect(
        events
          .filter((event) => event.type === "subagent-reasoning")
          .map((event) => event.delta)
      ).toEqual(["旧轮思考", "中断轮思考"]);
      expect(
        events.find((event) => event.type === "subagent-report")
      ).toMatchObject({
        ok: false,
        report: expect.stringContaining("中断轮过程保存失败"),
      });
      expect(store.listSubagents(task.id)[0]?.status).toBe("failed");
      expect(store.listToolCalls(task.id)[0]).toMatchObject({
        toolName: "spawn_subagent",
        isError: true,
        output: expect.stringContaining("中断轮过程保存失败"),
      });
      const messages = store.listSubagentMessages(task.id);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        content: "旧轮正文",
        reasoning: "旧轮思考",
      });
      expect(failOnce).toBe(false);
      expect(events.at(-1)?.type).toBe("assistant-aborted");
      expect(main.doStreamCalls).toHaveLength(1);
      expect(sub.doStreamCalls).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("F20：工具阶段落库异常不重复保存已结束生成轮", async () => {
    const store = createSqliteTaskStore(":memory:");
    const record = taskRecord("C:/work/demo");
    store.insertTask(record);
    const main = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "delegate",
            toolName: "spawn_subagent",
            input: { task: "检查工具故障" },
          },
        ],
      },
      { kind: "text", deltas: ["收到失败报告"] },
    ]);
    const sub = scriptedModel([
      {
        kind: "reasoning-tool-text",
        reasoning: ["工具前思考"],
        text: ["工具前正文"],
        calls: [{ toolCallId: "unknown", toolName: "unknown", input: {} }],
      },
    ]);
    const task = createAgentTask({
      record,
      persistence: {
        ...store,
        insertSubagentToolCall() {
          throw new Error("工具记录保存失败");
        },
      },
      languageModelFor: () => main,
      subagents: {
        tools: [],
        languageModelFor: () => sub,
        settings: () => ({ maxConcurrent: 1 }),
        resolveModel: async () => ({ profile, model: profile.models[0]!.id }),
      },
    });
    try {
      const events = await collect(
        task.sendMessage({ text: "工具阶段故障", profile })
      );
      const rounds = store.listSubagentMessages(task.id);
      expect(rounds).toHaveLength(1);
      expect(rounds[0]).toMatchObject({
        content: "工具前正文",
        reasoning: "工具前思考",
      });
      expect(
        events.find((event) => event.type === "subagent-report")
      ).toMatchObject({
        ok: false,
        report: expect.stringContaining("工具记录保存失败"),
      });
      expect(sub.doStreamCalls).toHaveLength(1);
      expect(events.at(-1)?.type).toBe("assistant-done");
    } finally {
      store.close();
    }
  });

  it("内置委派工具启用时主任务逐轮注入策略、子代理静态注入计划与风格策略，保留原提示与资源且多用户轮不累积", async () => {
    const { task, mainModel, subModel, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      systemPrompt: "原宿主系统提示",
      resources: () =>
        fakeResourceSnapshot("AGENTS.md：共享规范；技能目录 alpha/beta"),
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "policy-delegate",
              toolName: "spawn_subagent",
              input: { task: "独立检查测试边界" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
    });
    await collect(task.sendMessage({ text: "$alpha 检查", profile }));
    await collect(task.sendMessage({ text: "继续", profile }));

    expect(mainModel.doStreamCalls).toHaveLength(3);
    for (const request of mainModel.doStreamCalls) {
      const system = request.prompt.filter(
        (message) => message.role === "system"
      );
      const prompt = JSON.stringify(request.prompt);
      expect(JSON.stringify(system)).toContain("## 子代理委派策略");
      expect(prompt.match(/## 子代理委派策略/g)).toHaveLength(1);
      // 工作计划策略（ADR 0016）与委派策略同为逐轮注入层，主任务两者并存且各一次；
      // 通用风格条款殿后统摄两者表达方式
      expect(prompt.match(/## 工作计划策略/g)).toHaveLength(1);
      expect(prompt.match(/## 工具使用风格/g)).toHaveLength(1);
      expect(prompt).toContain("原宿主系统提示");
      expect(prompt).toContain("AGENTS.md：共享规范；技能目录 alpha/beta");
      expect(request.tools?.map((tool) => tool.name)).toContain(
        "spawn_subagent"
      );
    }
    expect(JSON.stringify(mainModel.doStreamCalls[0]?.prompt)).toContain(
      "ALPHA_PRIVATE_BODY"
    );
    expect(JSON.stringify(mainModel.doStreamCalls[1]?.prompt)).toContain(
      "ALPHA_PRIVATE_BODY"
    );
    expect(JSON.stringify(mainModel.doStreamCalls[2]?.prompt)).not.toContain(
      "ALPHA_PRIVATE_BODY"
    );
    expect(subModel.doStreamCalls).toHaveLength(1);
    const child = subModel.doStreamCalls[0]!;
    expect(JSON.stringify(child.prompt)).toContain("你是 CodexLike 的子代理");
    expect(JSON.stringify(child.prompt)).toContain(
      "AGENTS.md：共享规范；技能目录 alpha/beta"
    );
    expect(JSON.stringify(child.prompt)).not.toContain("## 子代理委派策略");
    // 工作计划策略与风格条款静态注入子代理（ADR 0023，复用主任务同一常量；
    // 子代理无每轮注入机制，随 SUBAGENT_SYSTEM_PROMPT 一次性组装）
    expect(JSON.stringify(child.prompt)).toContain("## 工作计划策略");
    expect(JSON.stringify(child.prompt)).toContain("## 工具使用风格");
    // 终端会话策略（ADR 0033）条件注入：本 harness 子代理工具表无终端工具组
    expect(JSON.stringify(child.prompt)).not.toContain("## 终端会话策略");
    expect(JSON.stringify(child.prompt)).not.toContain("原宿主系统提示");
    expect(JSON.stringify(child.prompt)).not.toContain("ALPHA_PRIVATE_BODY");
    expect(child.tools?.map((tool) => tool.name)).not.toContain(
      "spawn_subagent"
    );
    // update_plan 强制并入子代理工具表（ADR 0023 修订 ADR 0016 仅主任务边界）
    expect(child.tools?.map((tool) => tool.name)).toContain("update_plan");
    expect(JSON.stringify(persistence.listMessages("task-1"))).not.toContain(
      "## 子代理委派策略"
    );
    persistence.close();
  });

  it("子代理 spawn 的终端会话记录创建者 executorId（ADR 0033 修订）", async () => {
    const manager = createTerminalSessionManager({
      port: {
        spawn: () => ({
          pid: 1,
          write() {},
          resize() {},
          kill() {},
          onData: () => () => {},
          onExit: () => () => {},
        }),
      },
    });
    const { task, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      approvalMode: "full-access",
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate-terminal",
              toolName: "spawn_subagent",
              input: { task: "开终端跑测试" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
      sub: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "spawn-terminal",
              toolName: "spawn_terminal",
              input: { command: "pnpm test" },
            },
          ],
        },
        { kind: "text", deltas: ["已启动"] },
      ],
      subTools: createBuiltinTools({ terminalSessions: { manager } }),
    });

    await collect(task.sendMessage({ text: "委派开终端", profile }));

    const sessions = manager.sessionsFor("task-1");
    expect(sessions).toHaveLength(1);
    const subagentId = persistence.listSubagents("task-1")[0]?.id;
    expect(subagentId).toEqual(expect.any(String));
    // 创建者必须是子代理 id（不是主任务的 null）——write 归属据此收紧
    expect(sessions[0]!.executorId).toBe(subagentId);
    persistence.close();
  });

  it("终端会话策略（ADR 0033）：子代理工具表含终端工具组时静态注入，主任务无终端工具则不注入", async () => {
    const { task, mainModel, subModel, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "policy-terminal",
              toolName: "spawn_subagent",
              input: { task: "用终端会话盯构建" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
      sub: [{ kind: "text", deltas: ["子代理报告"] }],
      subTools: createBuiltinTools({
        // 策略注入测试只需工具表形状：子代理脚本不触终端工具，端口永不 spawn
        terminalSessions: {
          manager: createTerminalSessionManager({
            port: stubPtyPort(),
          }),
        },
      }),
    });
    await collect(task.sendMessage({ text: "委派盯构建", profile }));

    expect(subModel.doStreamCalls).toHaveLength(1);
    const child = JSON.stringify(subModel.doStreamCalls[0]!.prompt);
    // 终端工具组在子代理工具表 → 策略随 SUBAGENT_SYSTEM_PROMPT 静态注入恰一次
    expect(child).toContain("## 终端会话策略");
    expect(child.match(/## 终端会话策略/g)).toHaveLength(1);
    // 主任务工具表（createBuiltinTools() 缺省无终端工具组）→ 条件注入不出现
    expect(JSON.stringify(mainModel.doStreamCalls[0]!.prompt)).not.toContain(
      "## 终端会话策略"
    );
    persistence.close();
  });

  it.each([false, true])(
    "未配置编排器时不注入策略（宿主同名工具：%s）",
    async (sameNameTool) => {
      const persistence = createSqliteTaskStore(":memory:");
      const record = taskRecord("C:/work/demo");
      persistence.insertTask(record);
      const model = scriptedModel([{ kind: "text", deltas: ["直接回答"] }]);
      const task = createAgentTask({
        record,
        persistence,
        languageModelFor: () => model,
        tools: sameNameTool
          ? [
              {
                name: "spawn_subagent",
                description: "宿主自定义工具，不是内置编排器",
                parameters: { type: "object", properties: {} },
                permission: "readonly",
                async execute() {
                  return { output: "宿主工具结果", isError: false };
                },
              },
            ]
          : [],
      });
      await collect(task.sendMessage({ text: "你好", profile }));
      const request = model.doStreamCalls[0]!;
      // 工作计划策略常驻主任务（ADR 0016），但未配置编排器时 system 层不得出现委派策略
      expect(
        JSON.stringify(
          request.prompt.filter((message) => message.role === "system")
        )
      ).not.toContain("## 子代理委派策略");
      expect(JSON.stringify(request.prompt)).not.toContain("## 子代理委派策略");
      expect(
        request.tools?.some((tool) => tool.name === "spawn_subagent")
      ).toBe(sameNameTool);
      persistence.close();
    }
  );

  it("模型收到的委派工具描述明确适用边界、同轮并行、交付约束和失败回退", async () => {
    const { task, mainModel, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      main: [{ kind: "text", deltas: ["收到"] }],
    });
    await collect(task.sendMessage({ text: "你好", profile }));
    const tool = mainModel.doStreamCalls[0]?.tools?.find(
      (tool) => tool.name === "spawn_subagent"
    );
    const description =
      tool?.type === "function" ? tool.description : undefined;
    expect(description).toContain("复杂多步骤");
    expect(description).toContain("跨多文件探索优先委派");
    expect(description).toContain("单点已知查询和小修改直接做");
    expect(description).toContain("同一响应");
    expect(description).toContain("依赖");
    expect(description).toContain("不重复已委派的调查");
    expect(description).toContain("目标、范围、线索、约束与期望输出");
    expect(description).toContain("独占文件");
    expect(description).toContain("不得越权");
    expect(description).toContain("轮末等待");
    expect(description).toContain("不是真异步");
    expect(description).toContain("失败时诚实");
    persistence.close();
  });

  it("子代理继承本轮规范与目录，正文隔离且任务中的美元引用不自动激活", async () => {
    const { task, mainModel, subModel, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      resources: () =>
        fakeResourceSnapshot("共享规范：使用中文、目录含 alpha/beta"),
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate",
              toolName: "spawn_subagent",
              input: { task: "检查 $beta" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
      sub: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "read-main",
              toolName: "read_skill_resource",
              input: { name: "alpha" },
            },
          ],
        },
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "load-sub",
              toolName: "load_skill",
              input: { name: "beta" },
            },
          ],
        },
        { kind: "text", deltas: ["子代理报告"] },
      ],
    });
    const events = await collect(
      task.sendMessage({ text: "$alpha 委派任务", profile })
    );
    const firstSub = JSON.stringify(subModel.doStreamCalls[0]?.prompt);
    expect(firstSub).toContain("你是 CodexLike 的子代理");
    expect(firstSub).toContain("共享规范：使用中文");
    expect(firstSub).not.toContain("ALPHA_PRIVATE_BODY");
    expect(firstSub).not.toContain("BETA_PRIVATE_BODY");
    expect(
      subModel.doStreamCalls[0]?.tools?.map((tool) => tool.name)
    ).not.toContain("spawn_subagent");
    expect(
      subModel.doStreamCalls[0]?.tools?.map((tool) => tool.name)
    ).toContain("load_skill");
    expect(
      events.find(
        (event) =>
          event.type === "subagent-tool" &&
          event.phase === "result" &&
          event.call.toolName === "read_skill_resource"
      )
    ).toMatchObject({
      call: { isError: true, output: expect.stringContaining("尚未加载") },
    });
    expect(JSON.stringify(subModel.doStreamCalls[2]?.prompt)).toContain(
      "BETA_PRIVATE_BODY"
    );
    const nextMain = JSON.stringify(mainModel.doStreamCalls[1]?.prompt);
    expect(nextMain).toContain("ALPHA_PRIVATE_BODY");
    expect(nextMain).not.toContain("BETA_PRIVATE_BODY");
    const queued = events.find((event) => event.type === "subagent-queued");
    expect(task.resourceState.last?.loaded).toEqual([
      expect.objectContaining({ executorId: "main", name: "alpha" }),
      expect.objectContaining({
        executorId:
          queued?.type === "subagent-queued" ? queued.subagentId : "missing",
        name: "beta",
      }),
    ]);
    expect(task.resourceState.active).toBeNull();
    persistence.close();
  });

  it("子代理工具与资源工具重名时报错回流，不请求子模型", async () => {
    const { task, subModel, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      resources: () => fakeResourceSnapshot(),
      subTools: [
        {
          name: "load_skill",
          description: "重名工具",
          parameters: { type: "object", properties: {} },
          permission: "readonly",
          async execute() {
            throw new Error("不应执行");
          },
        },
      ],
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate",
              toolName: "spawn_subagent",
              input: { task: "任务" },
            },
          ],
        },
        { kind: "text", deltas: ["失败报告已收到"] },
      ],
    });
    const events = await collect(task.sendMessage({ text: "委派", profile }));
    expect(
      events.find((event) => event.type === "subagent-report")
    ).toMatchObject({
      ok: false,
      report: expect.stringContaining("工具名称冲突：load_skill"),
    });
    expect(subModel.doStreamCalls).toHaveLength(0);
    expect(events.at(-1)?.type).toBe("assistant-done");
    expect(task.resourceState.active).toBeNull();
    persistence.close();
  });

  it("update_plan 强制并入撞名拒绝（ADR 0023，同 questionsTool 模式）：宿主子代理工具重名报错回流，不请求子模型", async () => {
    const { task, subModel, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      subTools: [
        {
          name: "update_plan",
          description: "宿主自定义工具，撞内置工作计划工具的名",
          parameters: { type: "object", properties: {} },
          permission: "readonly",
          async execute() {
            throw new Error("不应执行");
          },
        },
      ],
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate-plan",
              toolName: "spawn_subagent",
              input: { task: "任务" },
            },
          ],
        },
        { kind: "text", deltas: ["失败报告已收到"] },
      ],
    });
    const events = await collect(task.sendMessage({ text: "委派", profile }));
    expect(
      events.find((event) => event.type === "subagent-report")
    ).toMatchObject({
      ok: false,
      report: expect.stringContaining("工具名称冲突：update_plan"),
    });
    expect(subModel.doStreamCalls).toHaveLength(0);
    expect(events.at(-1)?.type).toBe("assistant-done");
    persistence.close();
  });

  it("update_plan 强制并入撞名拒绝（ADR 0023）：资源快照 execution tools 重名在发送前拒绝", async () => {
    const { task, subModel, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      resources: () =>
        fakeResourceSnapshot("本轮规范与技能目录", undefined, [
          {
            name: "update_plan",
            description: "资源侧同名工具，撞内置工作计划工具的名",
            parameters: { type: "object", properties: {} },
            permission: "readonly",
            async execute() {
              throw new Error("不应执行");
            },
          },
        ]),
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate-plan",
              toolName: "spawn_subagent",
              input: { task: "任务" },
            },
          ],
        },
        { kind: "text", deltas: ["不应到达"] },
      ],
    });
    // 主任务工具表无条件含 update_plan，共享资源快照的 execution tools 同名
    // 工具先撞主任务侧（子代理用同一快照，拒绝在发送前即达成——不区分拒绝点）
    await expect(
      collect(task.sendMessage({ text: "委派", profile }))
    ).rejects.toThrow("工具名称冲突：update_plan");
    expect(subModel.doStreamCalls).toHaveLength(0);
    persistence.close();
  });

  it("并行子代理共享固定规范快照但不共享已加载正文或资源权限", async () => {
    let revision = "运行快照第一版";
    let releaseAlpha!: () => void;
    const alphaGate = new Promise<void>((resolve) => {
      releaseAlpha = resolve;
    });
    const steps = new Map<string, number>();
    const subModel = new MockLanguageModelV4({
      doStream: async (request) => {
        const isAlpha = JSON.stringify(request.prompt[1]).includes(
          "alpha-worker"
        );
        const worker = isAlpha ? "alpha-worker" : "beta-worker";
        const step = steps.get(worker) ?? 0;
        steps.set(worker, step + 1);
        if (isAlpha && step === 0)
          return toolCallRound([
            {
              toolCallId: "a-load",
              toolName: "load_skill",
              input: { name: "alpha" },
            },
          ]);
        if (isAlpha) {
          await alphaGate;
          return { stream: textRound(["甲报告"]) };
        }
        if (step === 0)
          return toolCallRound([
            {
              toolCallId: "b-read",
              toolName: "read_skill_resource",
              input: { name: "alpha" },
            },
          ]);
        if (step === 1)
          return toolCallRound([
            {
              toolCallId: "b-load",
              toolName: "load_skill",
              input: { name: "beta" },
            },
          ]);
        return { stream: textRound(["乙报告"]) };
      },
    });
    const { task, mainModel, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      maxConcurrent: 2,
      subModel,
      resources: () => fakeResourceSnapshot(revision),
      main: [
        {
          kind: "tool",
          calls: ["alpha-worker", "beta-worker"].map((task) => ({
            toolCallId: task,
            toolName: "spawn_subagent",
            input: { task },
          })),
        },
        { kind: "text", deltas: ["两份报告已收到"] },
      ],
    });
    const events: TaskEvent[] = [];
    for await (const event of task.sendMessage({
      text: "并行委派",
      profile,
    })) {
      events.push(event);
      if (event.type === "user-message") revision = "下轮磁盘第二版";
      if (event.type === "subagent-report" && event.task === "beta-worker") {
        expect(
          events.some(
            (item) =>
              item.type === "subagent-report" && item.task === "alpha-worker"
          )
        ).toBe(false);
        expect(task.resourceState.active?.loaded).toHaveLength(2);
        releaseAlpha();
      }
    }
    expect(
      events.find(
        (event) =>
          event.type === "subagent-tool" &&
          event.phase === "result" &&
          event.call.toolName === "read_skill_resource"
      )
    ).toMatchObject({
      call: { isError: true, output: expect.stringContaining("尚未加载") },
    });
    for (const request of subModel.doStreamCalls) {
      const prompt = JSON.stringify(request.prompt);
      expect(prompt).toContain("运行快照第一版");
      expect(prompt).not.toContain("下轮磁盘第二版");
      if (prompt.includes("alpha-worker"))
        expect(prompt).not.toContain("BETA_PRIVATE_BODY");
      else expect(prompt).not.toContain("ALPHA_PRIVATE_BODY");
    }
    expect(
      JSON.stringify(mainModel.doStreamCalls.at(-1)?.prompt)
    ).not.toContain("PRIVATE_BODY");
    const loaded = task.resourceState.last?.loaded ?? [];
    expect(loaded.map((item) => item.name).sort()).toEqual(["alpha", "beta"]);
    expect(new Set(loaded.map((item) => item.executorId)).size).toBe(2);
    expect(loaded.every((item) => item.executorId !== "main")).toBe(true);
    expect(task.resourceState.active).toBeNull();
    persistence.close();
  });

  it("委派调研任务：子代理独立完成并以文本报告回流主任务上下文", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const { task, persistence, mainModel, subModel } = makeSubagentTask({
      workspacePath: workspace,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate-1",
              toolName: "spawn_subagent",
              input: { task: "调研本仓库的测试框架并总结" },
            },
          ],
        },
        { kind: "text", deltas: ["子代理的调研结论已收到"] },
      ],
      sub: [
        {
          kind: "text",
          deltas: ["调研报告：本项目使用 vitest，共 200 个用例。"],
        },
      ],
    });

    const events = await collect(
      task.sendMessage({ text: "帮我调研一下测试框架", profile })
    );

    // 子代理模型被真实调用（独立上下文，一次 doStream 出报告）
    expect(subModel.doStreamCalls).toHaveLength(1);
    const subPrompt = subModel.doStreamCalls[0]!.prompt;
    // 独立上下文：含任务描述，不含主任务消息原文
    const subPromptJson = JSON.stringify(subPrompt);
    expect(subPromptJson).toContain("调研本仓库的测试框架并总结");
    expect(subPromptJson).not.toContain("帮我调研一下测试框架");

    // 报告作为工具结果回流：spawn_subagent 卡片的 output 是报告文本
    const resultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result" && e.call.toolName === "spawn_subagent"
    );
    expect(resultEvent).toBeDefined();
    expect(resultEvent!.call.isError).toBe(false);
    expect(resultEvent!.call.output).toContain("调研报告：本项目使用 vitest");

    // 主模型第二轮收到报告（作为 spawn_subagent 的工具结果）
    expect(mainModel.doStreamCalls).toHaveLength(2);
    const secondPrompt = JSON.stringify(mainModel.doStreamCalls[1]!.prompt);
    expect(secondPrompt).toContain("调研报告：本项目使用 vitest");

    // 主任务正常收尾，子代理调用记录落库（报告随 output 持久化）
    expect(events.at(-1)?.type).toBe("assistant-done");
    const stored = persistence
      .listToolCalls("task-1")
      .find((c) => c.toolName === "spawn_subagent");
    expect(stored?.output).toContain("调研报告：本项目使用 vitest");
  });

  it("子代理轮次上限（200）：截断报告带标记回流，不伪造成完成", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    // 子模型每轮都调未注册工具：错误结果回填后继续下一轮，直到撞轮次上限
    const { task, persistence, subModel } = makeSubagentTask({
      workspacePath: workspace,
      subModel: toolLoopModel((seq) => `loop-${seq}`, "nope"),
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "cap-spawn",
              toolName: "spawn_subagent",
              input: { task: "循环任务" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
    });

    const events = await collect(
      task.sendMessage({ text: "委派循环任务", profile })
    );

    // 恰好 201 次子模型请求：200 轮执行 + 第 201 轮触发上限被丢弃
    expect(subModel.doStreamCalls).toHaveLength(201);
    const resultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result" && e.call.toolName === "spawn_subagent"
    );
    expect(resultEvent).toBeDefined();
    expect(resultEvent!.call.isError).toBe(false);
    expect(resultEvent!.call.output).toContain("工具轮次上限（200 轮）");
    expect(resultEvent!.call.output).toContain("工作被截断，未全部完成");
    persistence.close();
  });

  it("子代理工具轮次上限注入（ADR 0017 执行设置）：低值提前截断，截断标记携带注入值", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const { task, persistence, subModel } = makeSubagentTask({
      workspacePath: workspace,
      // 子模型每轮都调未注册工具：错误结果回填后继续下一轮，直到撞注入的上限
      subModel: toolLoopModel((seq) => `loop-${seq}`, "nope"),
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "cap-spawn",
              toolName: "spawn_subagent",
              input: { task: "循环任务" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
      // 注入低值 2（执行设置 resolver 范式）：复杂委派上限随用户配置缩放
      toolRoundsLimit: () => 2,
    });

    const events = await collect(
      task.sendMessage({ text: "委派循环任务", profile })
    );

    // 恰好 3 次子模型请求：2 轮执行 + 第 3 轮触发上限被丢弃（默认 200 时应为 201 次）
    expect(subModel.doStreamCalls).toHaveLength(3);
    const resultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result" && e.call.toolName === "spawn_subagent"
    );
    expect(resultEvent).toBeDefined();
    // 截断不是失败：主模型据此知道委派未完成，不伪造成完成（isError=false）
    expect(resultEvent!.call.isError).toBe(false);
    // 标记携带注入的动态上限值（文本结构不变，仅数字动态化）
    expect(resultEvent!.call.output).toContain("工具轮次上限（2 轮）");
    expect(resultEvent!.call.output).toContain("工作被截断，未全部完成");
    persistence.close();
  });

  it("子代理轮次上限运行开始快照（ADR 0017 生效语义）：运行中改值不影响已开始的子代理", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    // resolver 首次读取返回 2（快照），此后返回 999——若循环内逐轮重读，
    // 截断不会发生或标记携带 999；快照语义下两者都不出现
    let reads = 0;
    const { task, persistence, subModel } = makeSubagentTask({
      workspacePath: workspace,
      subModel: toolLoopModel((seq) => `loop-${seq}`, "nope"),
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "cap-spawn",
              toolName: "spawn_subagent",
              input: { task: "循环任务" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
      toolRoundsLimit: () => ((reads += 1) === 1 ? 2 : 999),
    });

    const events = await collect(
      task.sendMessage({ text: "委派循环任务", profile })
    );

    // 按 2 截断：3 次子模型请求（若逐轮重读到 999 则会继续跑到 200 轮）
    expect(subModel.doStreamCalls).toHaveLength(3);
    const resultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result" && e.call.toolName === "spawn_subagent"
    );
    expect(resultEvent).toBeDefined();
    expect(resultEvent!.call.output).toContain("工具轮次上限（2 轮）");
    expect(resultEvent!.call.output).not.toContain("999");
    persistence.close();
  });

  it("防递归：子代理工具集不含 spawn_subagent，子代理尝试再委派返回可读错误", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const { task, subModel } = makeSubagentTask({
      workspacePath: workspace,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "d1",
              toolName: "spawn_subagent",
              input: { task: "再委派一次试试" },
            },
          ],
        },
        { kind: "text", deltas: ["收到"] },
      ],
      // 子代理模型第一轮尝试调 spawn_subagent（应被当作未注册工具回填），第二轮出报告
      sub: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "sub-c1",
              toolName: "spawn_subagent",
              input: { task: "套娃" },
            },
          ],
        },
        { kind: "text", deltas: ["子代理无法再委派，直接报告"] },
      ],
    });

    const events = await collect(task.sendMessage({ text: "去调研", profile }));

    // 子代理模型的工具表不含 spawn_subagent（doStream 调用参数的 tools 里没有该名）
    const subCall = subModel.doStreamCalls[0] as {
      tools?: { name?: string }[];
    };
    const toolNames = (subCall.tools ?? []).map((t) => t.name);
    expect(toolNames).not.toContain("spawn_subagent");
    expect(toolNames).toContain("read_file");

    // 行为断言：子代理尝试调用 → 「未注册」错误回填子代理 → 子代理继续到最终报告
    const subToolEvents = events.filter(
      (e): e is Extract<TaskEvent, { type: "subagent-tool" }> =>
        e.type === "subagent-tool"
    );
    const rejected = subToolEvents.find(
      (e) => e.phase === "result" && e.call.toolName === "spawn_subagent"
    );
    expect(rejected?.call.isError).toBe(true);
    expect(rejected?.call.output).toContain("未注册");

    // 子代理最终报告回流（未被套娃调用破坏），主任务正常收尾
    const reportEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "subagent-report" }> =>
        e.type === "subagent-report"
    );
    expect(reportEvent?.report).toContain("子代理无法再委派");
    expect(events.at(-1)?.type).toBe("assistant-done");
  });

  it("并发上限 3：第 4 个委派排队（FIFO），有空位后开跑；全部完成后报告各自回流", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));

    // 受控子模型：每个子代理的 doStream 挂起直至测试放行（gate），
    // 释放后返回带编号的报告——并发数 = 模型调用数，可精确观察
    const releases: (() => void)[] = [];
    let callSeq = 0;
    const subModel = new MockLanguageModelV4({
      doStream: async () => {
        const index = callSeq++;
        const stream = new ReadableStream<LanguageModelV4StreamPart>({
          async start(controller) {
            await new Promise<void>((resolve) => {
              releases[index] = resolve;
            });
            controller.enqueue({ type: "text-start", id: "text-1" });
            controller.enqueue({
              type: "text-delta",
              id: "text-1",
              delta: `子代理 ${index} 的调研报告`,
            });
            controller.enqueue({ type: "text-end", id: "text-1" });
            controller.enqueue({ type: "finish", ...finishPart() });
            controller.close();
          },
        });
        return { stream };
      },
    });

    const { task, mainModel } = makeSubagentTask({
      workspacePath: workspace,
      main: [
        {
          kind: "tool",
          calls: [1, 2, 3, 4].map((n) => ({
            toolCallId: `delegate-${n}`,
            toolName: "spawn_subagent",
            input: { task: `任务 ${n}` },
          })),
        },
        { kind: "text", deltas: ["四份报告都收到"] },
      ],
      subModel,
    });

    const events: TaskEvent[] = [];
    const iterator = task
      .sendMessage({
        text: "并行调研四件事",
        profile,
      })
      [Symbol.asyncIterator]();

    // 推进到 4 个委派全部派发（第 4 个 queued 事件即证据：前 3 个已 start）
    async function drainUntil(
      predicate: (event: TaskEvent) => boolean
    ): Promise<void> {
      for (
        let head = await iterator.next();
        !head.done;
        head = await iterator.next()
      ) {
        events.push(head.value);
        if (predicate(head.value)) {
          return;
        }
      }
    }

    await drainUntil(
      (event) =>
        event.type === "subagent-queued" &&
        events.filter((e) => e.type === "subagent-queued").length === 4
    );

    // 前 3 个并发运行（模型调用 = 3），第 4 个排队（无第 4 次模型调用）。
    // 模型调用发生在 resolveModel 微任务后，用 waitFor 等其稳定。
    await vi.waitFor(() => expect(subModel.doStreamCalls).toHaveLength(3));
    expect(events.filter((e) => e.type === "subagent-start")).toHaveLength(3);
    expect(events.filter((e) => e.type === "subagent-report")).toHaveLength(0);

    // 释放第 0 个子代理：队列中的第 4 个立即占位开跑
    releases[0]!();
    await vi.waitFor(() => expect(subModel.doStreamCalls).toHaveLength(4));
    await drainUntil(
      (event) =>
        event.type === "subagent-start" &&
        events.filter((e) => e.type === "subagent-start").length === 4
    );

    // 释放剩余全部：4 份报告各自回流为 tool-result，主任务收尾
    for (let i = 1; i < 4; i += 1) {
      releases[i]?.();
    }
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
    }

    expect(events.filter((e) => e.type === "subagent-report")).toHaveLength(4);
    const delegationResults = events.filter(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result" && e.call.toolName === "spawn_subagent"
    );
    expect(delegationResults).toHaveLength(4);
    // 各委派的报告与 toolCallId 一一对应（delegate-1..4 按编号回流）
    for (const result of delegationResults) {
      const index = Number(JSON.parse(result.call.arguments).task.slice(-1));
      expect(result.call.output).toContain(`子代理 ${index - 1} 的调研报告`);
      expect(result.call.isError).toBe(false);
    }
    // 主模型第二轮收到全部 4 份报告
    const secondPrompt = JSON.stringify(mainModel.doStreamCalls[1]?.prompt);
    for (let i = 0; i < 4; i += 1) {
      expect(secondPrompt).toContain(`子代理 ${i} 的调研报告`);
    }
    expect(events.at(-1)?.type).toBe("assistant-done");
  });

  it("ask 传导：子代理的写入弹审批卡，拒绝后不落盘且拒绝原因回流", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const { task } = makeSubagentTask({
      workspacePath: workspace,
      approvalMode: "ask",
      resources: () => fakeResourceSnapshot(),
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "d1",
              toolName: "spawn_subagent",
              input: { task: "写入一个文件" },
            },
          ],
        },
        { kind: "text", deltas: ["ask 档下子代理的写入没被批准"] },
      ],
      // 加载技能不会提升写入权限：只读加载放行，write_file 仍须审批。
      sub: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "sub-load",
              toolName: "load_skill",
              input: { name: "alpha" },
            },
          ],
        },
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "sub-w",
              toolName: "write_file",
              input: { path: "secret.txt", content: "x" },
            },
          ],
        },
        { kind: "text", deltas: ["写入被用户拒绝，改用只读手段完成了调研"] },
      ],
    });

    const events: TaskEvent[] = [];
    const iterator = task
      .sendMessage({ text: "让子代理写文件", profile })
      [Symbol.asyncIterator]();
    let approvalRequest: Extract<
      TaskEvent,
      { type: "interaction-request" }
    > | null = null;
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
      // 委派前修改偏好也不能提升本轮子代理的 ask 权限。
      if (head.value.type === "user-message")
        task.setApprovalMode("full-access");
      if (head.value.type === "interaction-request") {
        approvalRequest = head.value;
        break;
      }
    }
    // 子代理的写入弹卡（request.subagentId 标注来源），拒绝
    expect(approvalRequest).not.toBeNull();
    if (
      approvalRequest!.interaction.request.kind !== "approval" ||
      approvalRequest!.interaction.request.source.kind !== "subagent"
    )
      throw new Error("预期子代理审批");
    expect(approvalRequest!.interaction.request.toolName).toBe("write_file");
    expect(task.resourceState.active?.loaded).toEqual([
      expect.objectContaining({
        executorId: approvalRequest!.interaction.request.source.subagentId,
        name: "alpha",
      }),
    ]);
    expect(
      events.filter((event) => event.type === "interaction-request")
    ).toHaveLength(1);
    expect(
      task.respondApproval(approvalRequest!.interaction.request.id, "reject")
    ).toBe(true);

    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
    }

    // 子代理的 write_file 被真实拦截：subagent-tool 结果为拒绝，文件不落盘
    const writeResult = events.find(
      (e): e is Extract<TaskEvent, { type: "subagent-tool" }> =>
        e.type === "subagent-tool" &&
        e.phase === "result" &&
        e.call.toolName === "write_file"
    );
    expect(writeResult?.call.isError).toBe(true);
    expect(writeResult?.call.output).toContain("拒绝");
    expect(existsSync(join(workspace, "secret.txt"))).toBe(false);

    // 委派本身放行（ask 不禁调研），子代理报告正常回流
    const delegation = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result" && e.call.toolName === "spawn_subagent"
    );
    expect(delegation?.call.isError).toBe(false);
    expect(delegation?.call.output).toContain("写入被用户拒绝");
    expect(events.at(-1)?.type).toBe("assistant-done");
  });

  it.each([false, true])(
    "空白 task 原始错误进入事件、存储和下一模型轮，修正可成功（同轮有效委派：%s）",
    async (mixed) => {
      const { task, mainModel, subModel, persistence } = makeSubagentTask({
        workspacePath: "C:/work/demo",
        main: [
          {
            kind: "tool",
            calls: [
              ...(mixed
                ? [
                    {
                      toolCallId: "valid",
                      toolName: "spawn_subagent",
                      input: { task: "独立有效任务" },
                    },
                  ]
                : []),
              {
                toolCallId: "invalid",
                toolName: "spawn_subagent",
                input: { task: "   " },
              },
            ],
          },
          {
            kind: "tool",
            calls: [
              {
                toolCallId: "corrected",
                toolName: "spawn_subagent",
                input: { task: "补充完整的修正任务" },
              },
            ],
          },
          { kind: "text", deltas: ["已收到修正任务报告"] },
        ],
        sub: [
          ...(mixed
            ? [{ kind: "text" as const, deltas: ["独立有效报告"] }]
            : []),
          { kind: "text", deltas: ["修正任务报告"] },
        ],
      });
      const events = await collect(
        task.sendMessage({ text: "检查任务", profile })
      );
      const error =
        "工具 spawn_subagent 执行失败：task 必须是非空字符串的任务描述";
      const expected = [
        {
          arguments: JSON.stringify({ task: "   " }),
          output: error,
          isError: true,
        },
        {
          arguments: JSON.stringify({ task: "补充完整的修正任务" }),
          output: "修正任务报告",
          isError: false,
        },
        ...(mixed
          ? [
              {
                arguments: JSON.stringify({ task: "独立有效任务" }),
                output: "独立有效报告",
                isError: false,
              },
            ]
          : []),
      ];
      const results = events.flatMap((event) =>
        event.type === "tool-result" ? [event.call] : []
      );
      const stored = persistence.listToolCalls("task-1");
      expect(results).toHaveLength(expected.length);
      expect(stored).toHaveLength(expected.length);
      for (const result of expected) {
        expect(
          results.find((call) => call.arguments === result.arguments)
        ).toMatchObject(result);
        expect(
          stored.find((call) => call.arguments === result.arguments)
        ).toMatchObject(result);
      }
      expect(mainModel.doStreamCalls).toHaveLength(3);
      const nextResults = mainModel.doStreamCalls[1]!.prompt.flatMap(
        (message) => (message.role === "tool" ? message.content : [])
      );
      expect(nextResults).toHaveLength(mixed ? 2 : 1);
      expect(nextResults).toContainEqual(
        expect.objectContaining({
          toolCallId: "invalid",
          toolName: "spawn_subagent",
          output: { type: "text", value: error },
        })
      );
      if (mixed)
        expect(nextResults).toContainEqual(
          expect.objectContaining({
            toolCallId: "valid",
            output: { type: "text", value: "独立有效报告" },
          })
        );
      const finalResults = mainModel.doStreamCalls[2]!.prompt.flatMap(
        (message) => (message.role === "tool" ? message.content : [])
      );
      expect(finalResults).toContainEqual(
        expect.objectContaining({
          toolCallId: "corrected",
          output: { type: "text", value: "修正任务报告" },
        })
      );
      expect(subModel.doStreamCalls).toHaveLength(mixed ? 2 : 1);
      expect(
        events.filter((event) => event.type === "subagent-queued")
      ).toHaveLength(mixed ? 2 : 1);
      expect(
        events.filter((event) => event.type === "subagent-start")
      ).toHaveLength(mixed ? 2 : 1);
      expect(
        events.filter((event) => event.type === "subagent-report")
      ).toHaveLength(mixed ? 2 : 1);
      expect(events.at(-1)?.type).toBe("assistant-done");
      persistence.close();
    }
  );

  it("子代理模型失败：失败原因回流为 isError 结果，主任务不崩并继续到最终回复", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    // 子模型直接抛 401（不可重试类错误）
    const subModel = new MockLanguageModelV4({
      doStream: async () => {
        throw new APICallError({
          message: "Incorrect API key provided",
          url: "https://api.example.com/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 401,
          responseBody: "Unauthorized",
        });
      },
    });
    const { task, persistence } = makeSubagentTask({
      workspacePath: workspace,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "d1",
              toolName: "spawn_subagent",
              input: { task: "查点资料" },
            },
          ],
        },
        { kind: "text", deltas: ["子代理失败了，我自己来"] },
      ],
      subModel,
    });

    const events = await collect(
      task.sendMessage({ text: "委派失败场景", profile })
    );

    // 失败以 isError 工具结果回流（中文原因），subagent-report 标记失败
    const delegation = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result" && e.call.toolName === "spawn_subagent"
    );
    expect(delegation?.call.isError).toBe(true);
    expect(delegation?.call.output).toContain("子代理执行失败");
    const report = events.find(
      (e): e is Extract<TaskEvent, { type: "subagent-report" }> =>
        e.type === "subagent-report"
    );
    expect(report?.ok).toBe(false);

    // 主任务不崩：正常收尾、无 error 事件、任务状态回 idle
    expect(events.at(-1)?.type).toBe("assistant-done");
    expect(events.filter((e) => e.type === "error")).toHaveLength(0);
    const stored = persistence
      .listToolCalls("task-1")
      .find((c) => c.toolName === "spawn_subagent");
    expect(stored?.isError).toBe(true);
  });

  it("assist 传导：子代理的危险命令弹审批卡片，always 仅放行本次不写记忆（ADR 0004）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const { task, persistence } = makeSubagentTask({
      workspacePath: workspace,
      approvalMode: "assist",
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "d1",
              toolName: "spawn_subagent",
              input: { task: "跑一条命令" },
            },
          ],
        },
        { kind: "text", deltas: ["子代理执行完了"] },
      ],
      sub: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "sub-t",
              toolName: "run_terminal_command",
              // rm 首词命中危险黑名单：assist 档弹卡；目标不存在 → 执行报错（无害）
              input: { command: "rm codexlike-subagent-target" },
            },
          ],
        },
        { kind: "text", deltas: ["命令已执行（目标不存在，报错回填）"] },
      ],
    });

    const events: TaskEvent[] = [];
    const iterator = task
      .sendMessage({ text: "委派跑命令", profile })
      [Symbol.asyncIterator]();

    // 推进到子代理的审批请求（interaction-request 带 subagentId）
    let approvalRequest: Extract<
      TaskEvent,
      { type: "interaction-request" }
    > | null = null;
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
      if (head.value.type === "interaction-request") {
        approvalRequest = head.value;
        break;
      }
    }
    expect(approvalRequest).not.toBeNull();
    if (
      approvalRequest!.interaction.request.kind !== "approval" ||
      approvalRequest!.interaction.request.source.kind !== "subagent"
    )
      throw new Error("预期子代理审批");
    expect(approvalRequest!.interaction.request.command).toContain(
      "rm codexlike-subagent-target"
    );

    // id 不匹配的响应返回 false；always 批准生效但不记忆（ADR 0004）
    expect(task.respondApproval("not-the-id", "approve")).toBe(false);
    expect(
      task.respondApproval(approvalRequest!.interaction.request.id, "always")
    ).toBe(true);

    // 消费剩余事件：审批卡片转结果态、命令真实执行、报告回流、主任务收尾
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
    }
    expect(
      events.some(
        (e) =>
          e.type === "interaction-resolved" &&
          e.interaction.request.id === approvalRequest!.interaction.request.id
      )
    ).toBe(true);
    // 真实执行（目标不存在 → rm 报错回填）
    const commandResult = events.find(
      (e): e is Extract<TaskEvent, { type: "subagent-tool" }> =>
        e.type === "subagent-tool" &&
        e.phase === "result" &&
        e.call.toolName === "run_terminal_command"
    );
    expect(commandResult?.call.isError).toBe(true);
    expect(commandResult?.call.output).toContain("codexlike-subagent-target");

    // always 不再写「总是允许」记忆
    expect(persistence.listApprovals("task-1")).toEqual([]);
    expect(events.at(-1)?.type).toBe("assistant-done");
  });

  it("主任务中断：运行中的子代理随 AbortSignal 一并中止，主任务以中断态收尾", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    // 子模型先独立加载技能，再挂起；中断时须释放本轮资源与审批状态。
    // （模拟真实 provider 流对 abortSignal 的响应——MockLanguageModelV4 不会自动做）
    let releaseGate: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let loaded = false;
    const subModel = new MockLanguageModelV4({
      doStream: async (options) => {
        if (!loaded) {
          loaded = true;
          return toolCallRound([
            {
              toolCallId: "before-abort",
              toolName: "load_skill",
              input: { name: "alpha" },
            },
          ]);
        }
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            async start(controller) {
              const onAbort = () =>
                controller.error(new DOMException("Aborted", "AbortError"));
              const signal = options.abortSignal;
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
              await gate;
              signal?.removeEventListener("abort", onAbort);
              controller.enqueue({ type: "text-start", id: "text-1" });
              controller.enqueue({
                type: "text-delta",
                id: "text-1",
                delta: "不应到达",
              });
              controller.enqueue({ type: "text-end", id: "text-1" });
              controller.enqueue({ type: "finish", ...finishPart() });
              controller.close();
            },
          }),
        };
      },
    });
    const { task } = makeSubagentTask({
      resources: () => fakeResourceSnapshot(),
      workspacePath: workspace,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "d1",
              toolName: "spawn_subagent",
              input: { task: "长调研" },
            },
          ],
        },
        { kind: "text", deltas: ["汇总"] },
      ],
      subModel,
    });

    const controller = new AbortController();
    const events: TaskEvent[] = [];
    const iterator = task
      .sendMessage({
        text: "委派后中断",
        profile,
        signal: controller.signal,
      })
      [Symbol.asyncIterator]();

    // 推进到子代理开跑
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
      if (
        head.value.type === "subagent-tool" &&
        head.value.phase === "result" &&
        head.value.call.toolName === "load_skill"
      ) {
        break;
      }
    }
    expect(events.some((e) => e.type === "subagent-start")).toBe(true);
    expect(task.resourceState.active?.loaded).toHaveLength(1);

    // 中断主任务：子代理的模型流随 signal 以 AbortError 终止，事件流收尾不卡死
    controller.abort();
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
    }

    const report = events.find(
      (e): e is Extract<TaskEvent, { type: "subagent-report" }> =>
        e.type === "subagent-report"
    );
    expect(report?.ok).toBe(false);
    const delegation = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result" && e.call.toolName === "spawn_subagent"
    );
    expect(delegation?.call.isError).toBe(true);
    // 主任务以中断态收尾（02 的语义），无 error
    expect(events.at(-1)?.type).toBe("assistant-aborted");
    expect(events.filter((e) => e.type === "error")).toHaveLength(0);
    expect(task.resourceState.active).toBeNull();
    expect(task.resourceState.last?.loaded).toHaveLength(1);
    expect(JSON.stringify(task.resourceState)).not.toContain(
      "ALPHA_PRIVATE_BODY"
    );
  });

  it("委派骨架行 queued 即写并随状态机推进：完成后委派说明与起止时间完整落库（ADR 0021）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const { task, persistence } = makeSubagentTask({
      workspacePath: workspace,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate-1",
              toolName: "spawn_subagent",
              input: { task: "调研骨架行落库并报告" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
      sub: [{ kind: "text", deltas: ["骨架行报告"] }],
    });
    await collect(task.sendMessage({ text: "委派", profile }));

    const rows = persistence.listSubagents("task-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      taskId: "task-1",
      task: "调研骨架行落库并报告",
      status: "completed",
    });
    // 排队 → 启动 → 完成：三个时间戳严格递增（fakeClock 逐次递增）
    expect(rows[0]!.queuedAt < rows[0]!.startedAt!).toBe(true);
    expect(rows[0]!.startedAt! < rows[0]!.completedAt!).toBe(true);
    persistence.close();
  });

  it("失败委派骨架行终态为 failed，完成时间随终态落库", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const subModel = new MockLanguageModelV4({
      doStream: async () => {
        throw new APICallError({
          message: "Incorrect API key provided",
          url: "https://api.example.com/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 401,
          responseBody: "Unauthorized",
        });
      },
    });
    const { task, persistence } = makeSubagentTask({
      workspacePath: workspace,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "d1",
              toolName: "spawn_subagent",
              input: { task: "注定失败的任务" },
            },
          ],
        },
        { kind: "text", deltas: ["子代理失败了"] },
      ],
      subModel,
    });
    await collect(task.sendMessage({ text: "委派失败场景", profile }));

    const rows = persistence.listSubagents("task-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      task: "注定失败的任务",
      status: "failed",
    });
    expect(rows[0]!.completedAt).not.toBeNull();
    persistence.close();
  });

  it("并发满时后到的委派骨架行保持 queued（startedAt 为 null），释放后各自推进到终态", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    // 受控子模型：每个子代理的 doStream 挂起直至测试放行
    const releases: (() => void)[] = [];
    let callSeq = 0;
    const subModel = new MockLanguageModelV4({
      doStream: async () => {
        const index = callSeq++;
        const stream = new ReadableStream<LanguageModelV4StreamPart>({
          async start(controller) {
            await new Promise<void>((resolve) => {
              releases[index] = resolve;
            });
            controller.enqueue({ type: "text-start", id: "text-1" });
            controller.enqueue({
              type: "text-delta",
              id: "text-1",
              delta: `子代理 ${index} 的报告`,
            });
            controller.enqueue({ type: "text-end", id: "text-1" });
            controller.enqueue({ type: "finish", ...finishPart() });
            controller.close();
          },
        });
        return { stream };
      },
    });
    const { task, persistence } = makeSubagentTask({
      workspacePath: workspace,
      maxConcurrent: 1,
      subModel,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "d1",
              toolName: "spawn_subagent",
              input: { task: "第一个任务" },
            },
            {
              toolCallId: "d2",
              toolName: "spawn_subagent",
              input: { task: "第二个任务" },
            },
          ],
        },
        { kind: "text", deltas: ["两份报告都收到"] },
      ],
    });

    const events: TaskEvent[] = [];
    const iterator = task
      .sendMessage({ text: "并行委派", profile })
      [Symbol.asyncIterator]();
    async function drainUntil(
      predicate: (event: TaskEvent) => boolean
    ): Promise<void> {
      for (
        let head = await iterator.next();
        !head.done;
        head = await iterator.next()
      ) {
        events.push(head.value);
        if (predicate(head.value)) {
          return;
        }
      }
    }
    await drainUntil(
      (event) =>
        event.type === "subagent-queued" &&
        events.filter((e) => e.type === "subagent-queued").length === 2
    );
    // 模型调用发生在 resolveModel 微任务后，用 waitFor 等第 1 个真实开跑
    await vi.waitFor(() => expect(subModel.doStreamCalls).toHaveLength(1));

    // 第 1 个开跑（running），第 2 个排队（queued、startedAt 为 null）：
    // 排队期的「曾委派过」事实已落库（ADR 0021：入队瞬间即写）
    const byTaskText = new Map(
      persistence.listSubagents("task-1").map((row) => [row.task, row])
    );
    expect(byTaskText.get("第一个任务")).toMatchObject({
      status: "running",
    });
    expect(byTaskText.get("第一个任务")?.startedAt).not.toBeNull();
    expect(byTaskText.get("第二个任务")).toMatchObject({
      status: "queued",
    });
    expect(byTaskText.get("第二个任务")?.startedAt).toBeNull();

    // 释放第 1 个：第 2 个占位开跑；再释放第 2 个：全部到终态、主任务收尾
    releases[0]!();
    await vi.waitFor(() => expect(subModel.doStreamCalls).toHaveLength(2));
    releases[1]!();
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
    }
    expect(events.at(-1)?.type).toBe("assistant-done");
    const finalRows = persistence
      .listSubagents("task-1")
      .sort((a, b) => (a.queuedAt < b.queuedAt ? -1 : 1));
    expect(finalRows.map((row) => row.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(finalRows.every((row) => row.startedAt && row.completedAt)).toBe(
      true
    );
    persistence.close();
  });

  it("应用运行中被杀：残留 running 骨架行重开库后由 manager 启动收尾标 interrupted（ADR 0021）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const dbDir = mkdtempSync(join(tmpdir(), "codexlike-kill-"));
    const dbPath = join(dbDir, "codexlike.db");
    // gate 子模型挂起直至放行：本用例永不放行，等价应用在委派运行中被杀
    const gate = new Promise<void>(() => {});
    const subModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          async start(controller) {
            await gate;
            controller.close();
          },
        }),
      }),
    });
    const { task, persistence } = makeSubagentTask({
      workspacePath: workspace,
      dbPath,
      subModel,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "d1",
              toolName: "spawn_subagent",
              input: { task: "长调研" },
            },
          ],
        },
        { kind: "text", deltas: ["汇总"] },
      ],
    });

    const iterator = task
      .sendMessage({ text: "委派后应用被杀", profile })
      [Symbol.asyncIterator]();
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      if (head.value.type === "subagent-start") {
        break;
      }
    }
    // 被杀前：骨架行已随状态机推进到 running（queued 即写 → running）
    expect(persistence.listSubagents("task-1")).toHaveLength(1);
    expect(persistence.listSubagents("task-1")[0]).toMatchObject({
      task: "长调研",
      status: "running",
    });

    // 等价进程被杀：直接关库（gate 永不放行，委派悬停在 running）
    persistence.close();

    // 重开库 + 新 manager：启动收尾把残留 running 行标 interrupted
    const reopened = createSqliteTaskStore(dbPath);
    createTaskManager({ persistence: reopened });
    expect(reopened.listSubagents("task-1")).toHaveLength(1);
    expect(reopened.listSubagents("task-1")[0]).toMatchObject({
      task: "长调研",
      status: "interrupted",
    });
    expect(reopened.listSubagents("task-1")[0]?.completedAt).not.toBeNull();
    reopened.close();
  });

  it("子代理工具调用完成即写 subagent_tool_calls：名称/参数/结果/成败与双归属齐备，不混入主表（ADR 0021 票 02）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    writeFileSync(join(workspace, "note.txt"), "子代理要读的文件内容");
    const { task, persistence } = makeSubagentTask({
      workspacePath: workspace,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate-1",
              toolName: "spawn_subagent",
              input: { task: "读 note.txt 并报告" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
      sub: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "sub-read",
              toolName: "read_file",
              input: { path: "note.txt" },
            },
          ],
        },
        { kind: "text", deltas: ["读到了文件内容"] },
      ],
    });

    const events = await collect(
      task.sendMessage({ text: "委派读文件", profile })
    );

    // 归属锚点：subagent-start 事件的 subagentId 是过程行的归属键
    const started = events.find(
      (event): event is Extract<TaskEvent, { type: "subagent-start" }> =>
        event.type === "subagent-start"
    );
    expect(started).toBeDefined();

    const rows = persistence.listSubagentToolCalls("task-1");
    expect(rows).toHaveLength(1);
    // 完成即写：一次 read_file 一行，结果为工具自身截断后的输出（与主代理同口径）
    expect(rows[0]).toMatchObject({
      id: events.find(
        (event): event is Extract<TaskEvent, { type: "subagent-tool" }> =>
          event.type === "subagent-tool" && event.phase === "call"
      )?.call.id,
      taskId: "task-1",
      subagentId: started?.subagentId,
      toolName: "read_file",
      arguments: '{"path":"note.txt"}',
      output: expect.stringContaining("子代理要读的文件内容"),
      isError: false,
    });
    expect(typeof rows[0]?.createdAt).toBe("string");
    // 子代理过程行不混入主任务 tool_calls（主表只有 spawn_subagent 一行）
    const mainCalls = persistence.listToolCalls("task-1");
    expect(mainCalls.map((call) => call.toolName)).toEqual(["spawn_subagent"]);
    persistence.close();
  });

  it("子代理 update_plan 免审批执行并逐条落库：中文统计输出、恢复快照含计划行、报告纯文本、策略不随轮次重复（ADR 0023）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const planCreated = {
      steps: [
        { content: "定位挂载点", status: "completed" },
        { content: "核对策略注入", status: "in_progress" },
        { content: "整理报告", status: "pending" },
      ],
    };
    const planDone = {
      steps: planCreated.steps.map((step) => ({
        ...step,
        status: "completed" as const,
      })),
    };
    const { task, subModel, persistence } = makeSubagentTask({
      workspacePath: workspace,
      // ask 档最严：readonly 的 update_plan 仍须免审批直行
      approvalMode: "ask",
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate-plan",
              toolName: "spawn_subagent",
              input: { task: "多步调研并维护工作计划" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
      sub: [
        // 第 1 轮：建计划（1 完成、1 进行中、1 待办）
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "sub-plan-1",
              toolName: "update_plan",
              input: planCreated,
            },
          ],
        },
        // 第 2 轮：更新计划（全量替换，全部完成）
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "sub-plan-2",
              toolName: "update_plan",
              input: planDone,
            },
          ],
        },
        { kind: "text", deltas: ["三步全部完成，结论如计划所示。"] },
      ],
    });

    const events = await collect(task.sendMessage({ text: "去调研", profile }));

    // 免审批：ask 档下 readonly 工具不产生任何审批请求
    expect(events.some((event) => event.type === "approval-request")).toBe(
      false
    );

    // 中文统计摘要随 subagent-tool result 事件流出（与工具执行输出同口径）
    const planResults = events.filter(
      (event): event is Extract<TaskEvent, { type: "subagent-tool" }> =>
        event.type === "subagent-tool" &&
        event.phase === "result" &&
        event.call.toolName === "update_plan"
    );
    expect(planResults).toHaveLength(2);
    expect(planResults[0]?.call.output).toBe(
      "工作计划已更新（共 3 项：1 已完成、1 进行中、1 待办）"
    );
    expect(planResults[0]?.call.isError).toBe(false);
    expect(planResults[1]?.call.output).toBe(
      "工作计划已更新（共 3 项：3 已完成、0 进行中、0 待办）"
    );

    // 逐条落 subagent_tool_calls：全量清单参数 + 统计输出 + 双归属
    const rows = persistence
      .listSubagentToolCalls("task-1")
      .filter((row) => row.toolName === "update_plan");
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0]!.arguments)).toEqual(planCreated);
    expect(rows[0]).toMatchObject({
      id: planResults[0]?.call.id,
      taskId: "task-1",
      output: "工作计划已更新（共 3 项：1 已完成、1 进行中、1 待办）",
      isError: false,
    });
    expect(rows[1]).toMatchObject({
      id: planResults[1]?.call.id,
      isError: false,
    });

    // 恢复快照（manager → UI 的初始 history 通道）包含计划行
    const manager = createTaskManager({ persistence });
    const snapshots = manager.subagents("task-1");
    expect(snapshots).toHaveLength(1);
    const snapshotPlanCalls = snapshots[0]!.toolCalls.filter(
      (call) => call.toolName === "update_plan"
    );
    expect(snapshotPlanCalls.map((call) => call.id)).toEqual(
      planResults.map((event) => event.call.id)
    );

    // 最终报告纯文本：不附计划统计摘要（ADR 0023 报告边界）
    const reportEvent = events.find(
      (event): event is Extract<TaskEvent, { type: "subagent-report" }> =>
        event.type === "subagent-report"
    );
    expect(reportEvent?.report).toContain("三步全部完成");
    expect(reportEvent?.report).not.toContain("工作计划已更新");

    // 策略静态注入：多轮运行中每次请求各恰一次，不随轮次重复
    expect(subModel.doStreamCalls).toHaveLength(3);
    for (const request of subModel.doStreamCalls) {
      const prompt = JSON.stringify(request.prompt);
      expect(prompt.match(/## 工作计划策略/g)).toHaveLength(1);
      expect(prompt.match(/## 工具使用风格/g)).toHaveLength(1);
    }
    persistence.close();
  });

  it("轮终态写逐轮正文与思考（票 02）：轮边界即行边界、纯工具轮不产生空行、spawn 行瘦身只回填报告", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    writeFileSync(join(workspace, "note.txt"), "轮终态用例的文件内容");
    const { task, persistence } = makeSubagentTask({
      workspacePath: workspace,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate-1",
              toolName: "spawn_subagent",
              input: { task: "多轮调研" },
            },
          ],
        },
        { kind: "text", deltas: ["收到报告"] },
      ],
      sub: [
        // 第 1 轮：思考 + 正文 + 工具（轮终态写第 1 行）
        {
          kind: "reasoning-tool-text",
          reasoning: ["第一轮思考"],
          text: ["第一轮正文。"],
          calls: [
            {
              toolCallId: "sub-read-1",
              toolName: "read_file",
              input: { path: "note.txt" },
            },
          ],
        },
        // 第 2 轮：纯工具轮（无正文无思考，不产生空行）
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "sub-read-2",
              toolName: "read_file",
              input: { path: "note.txt" },
            },
          ],
        },
        // 第 3 轮（最终轮）：思考 + 报告正文（轮终态写第 2 行）
        {
          kind: "reasoning-text",
          reasoning: ["第二轮思考"],
          text: ["最终报告正文。"],
        },
      ],
    });

    const events = await collect(
      task.sendMessage({ text: "委派多轮调研", profile })
    );

    const started = events.find(
      (event): event is Extract<TaskEvent, { type: "subagent-start" }> =>
        event.type === "subagent-start"
    );
    expect(started).toBeDefined();

    // 逐轮正文与思考：一行一轮（轮边界可辨），纯工具轮不落空行
    const rounds = persistence.listSubagentMessages("task-1");
    expect(rounds).toHaveLength(2);
    expect(rounds[0]).toMatchObject({
      taskId: "task-1",
      subagentId: started?.subagentId,
      content: "第一轮正文。",
      reasoning: "第一轮思考",
    });
    expect(rounds[1]).toMatchObject({
      subagentId: started?.subagentId,
      content: "最终报告正文。",
      reasoning: "第二轮思考",
    });
    // 时间戳随轮递增（fakeClock 单调），双归属齐备
    expect(rounds[0]!.createdAt < rounds[1]!.createdAt).toBe(true);
    // 显式轮键（review 修复）：第 1 轮 0、纯工具轮后第 3 轮 2——与
    // flushRound 的行边界同源（ui 侧按它归并轮次，消灭双写启发式）
    const subTextDeltas = events.filter(
      (event): event is Extract<TaskEvent, { type: "subagent-text-delta" }> =>
        event.type === "subagent-text-delta"
    );
    expect(subTextDeltas.map((event) => event.roundIndex)).toEqual([0, 2]);
    const subReasonings = events.filter(
      (event): event is Extract<TaskEvent, { type: "subagent-reasoning" }> =>
        event.type === "subagent-reasoning"
    );
    expect(subReasonings.map((event) => event.roundIndex)).toEqual([0, 2]);
    // 逐条工具调用：两次 read_file 各一行（完成即写）
    expect(
      persistence.listSubagentToolCalls("task-1").map((row) => row.id)
    ).toEqual(
      events.flatMap((event) =>
        event.type === "subagent-tool" && event.phase === "result"
          ? [event.call.id]
          : []
      )
    );
    // spawn_subagent 行瘦身（票 04 contract 步）：output=最终报告（回填模型
    // 的只有 output），reasoning 不再拼接思考全文——权威记录在子代理侧三表
    const spawn = persistence
      .listToolCalls("task-1")
      .find((call) => call.toolName === "spawn_subagent");
    expect(spawn?.output).toBe("第一轮正文。最终报告正文。");
    expect(spawn?.reasoning).toBeUndefined();
    persistence.close();
  });

  it("主任务中断时点：已完成轮与中断轮已流出的部分内容都已在库（票 02，任意时刻强杀不丢）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    writeFileSync(join(workspace, "note.txt"), "中断时点用例的文件内容");
    // 子模型：第 1 轮完整（思考+正文+工具），第 2 轮流出部分思考与正文后挂起，
    // abort 到达时以 AbortError 终止（模拟真实 provider 流对 abortSignal 的响应）
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let firstRound = true;
    const subModel = new MockLanguageModelV4({
      doStream: async (options) => {
        if (firstRound) {
          firstRound = false;
          return {
            stream: reasoningToolTextRound(
              ["第一轮思考"],
              ["第一轮正文。"],
              [
                {
                  toolCallId: "before-abort-read",
                  toolName: "read_file",
                  input: { path: "note.txt" },
                },
              ]
            ),
          };
        }
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            async start(controller) {
              const onAbort = () =>
                controller.error(new DOMException("Aborted", "AbortError"));
              const signal = options.abortSignal;
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
              controller.enqueue({ type: "reasoning-start", id: "rs-1" });
              controller.enqueue({
                type: "reasoning-delta",
                id: "rs-1",
                delta: "中断轮思考",
              });
              controller.enqueue({ type: "reasoning-end", id: "rs-1" });
              controller.enqueue({ type: "text-start", id: "text-1" });
              controller.enqueue({
                type: "text-delta",
                id: "text-1",
                delta: "中断轮已流出的正文",
              });
              controller.enqueue({ type: "text-end", id: "text-1" });
              await gate;
              signal?.removeEventListener("abort", onAbort);
              controller.enqueue({ type: "finish", ...finishPart() });
              controller.close();
            },
          }),
        };
      },
    });
    const { task, persistence } = makeSubagentTask({
      workspacePath: workspace,
      subModel,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "d1",
              toolName: "spawn_subagent",
              input: { task: "长调研" },
            },
          ],
        },
        { kind: "text", deltas: ["汇总"] },
      ],
    });

    const controller = new AbortController();
    const events: TaskEvent[] = [];
    const iterator = task
      .sendMessage({
        text: "委派后中断",
        profile,
        signal: controller.signal,
      })
      [Symbol.asyncIterator]();

    // 推进到第 2 轮部分内容已流出（中断轮正文事件即证据）
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
      if (
        head.value.type === "subagent-text-delta" &&
        head.value.delta === "中断轮已流出的正文"
      ) {
        break;
      }
    }

    // 强杀等价中断：此刻第 1 轮的轮行与工具行应已落库（完成即写、轮终态即写）
    const atKill = persistence.listSubagentMessages("task-1");
    expect(atKill).toHaveLength(1);
    expect(atKill[0]).toMatchObject({
      content: "第一轮正文。",
      reasoning: "第一轮思考",
    });
    expect(
      persistence.listSubagentToolCalls("task-1").map((row) => row.id)
    ).toEqual(
      events.flatMap((event) =>
        event.type === "subagent-tool" && event.phase === "result"
          ? [event.call.id]
          : []
      )
    );

    // 进程内中断（随主任务 abort）：委派走正常终态，中断轮部分内容补写入库
    controller.abort();
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
    }
    releaseGate();

    expect(events.at(-1)?.type).toBe("assistant-aborted");
    const rounds = persistence.listSubagentMessages("task-1");
    expect(rounds).toHaveLength(2);
    expect(rounds[1]).toMatchObject({
      content: "中断轮已流出的正文",
      reasoning: "中断轮思考",
    });
    expect(rounds[0]!.createdAt < rounds[1]!.createdAt).toBe(true);
    // 中断轮部分正文保留为报告（既有语义不变），主任务以中断态收尾
    const report = events.find(
      (event): event is Extract<TaskEvent, { type: "subagent-report" }> =>
        event.type === "subagent-report"
    );
    expect(report?.report).toContain("中断轮已流出的正文");
    persistence.close();
  });

  it("并发多子代理受控挂起：逐轮正文与逐条工具调用的归属互不串联（票 02）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    writeFileSync(join(workspace, "note.txt"), "并发归属用例的文件内容");
    // 受控子模型：两个子代理并发（maxConcurrent=2），各自第 1 轮完成（思考+正文+工具）
    // 后在第 2 轮挂起；挂起期间断言各自过程行的归属互不混入
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const finishedFirstRound = new Set<string>();
    const subModel = new MockLanguageModelV4({
      doStream: async (options) => {
        const prompt = JSON.stringify(options.prompt);
        const isA = prompt.includes("并发任务甲");
        const worker = isA ? "并发任务甲" : "并发任务乙";
        if (!finishedFirstRound.has(worker)) {
          finishedFirstRound.add(worker);
          return {
            stream: reasoningToolTextRound(
              [`${worker}的思考`],
              [`${worker}的第一轮正文。`],
              [
                {
                  toolCallId: isA ? "read-a" : "read-b",
                  toolName: "read_file",
                  input: { path: "note.txt" },
                },
              ]
            ),
          };
        }
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            async start(controller) {
              const onAbort = () =>
                controller.error(new DOMException("Aborted", "AbortError"));
              const signal = options.abortSignal;
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
              await gate;
              signal?.removeEventListener("abort", onAbort);
              controller.enqueue({ type: "text-start", id: "text-1" });
              controller.enqueue({
                type: "text-delta",
                id: "text-1",
                delta: `${worker}的最终报告`,
              });
              controller.enqueue({ type: "text-end", id: "text-1" });
              controller.enqueue({ type: "finish", ...finishPart() });
              controller.close();
            },
          }),
        };
      },
    });
    const { task, persistence } = makeSubagentTask({
      workspacePath: workspace,
      maxConcurrent: 2,
      subModel,
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "d-a",
              toolName: "spawn_subagent",
              input: { task: "并发任务甲" },
            },
            {
              toolCallId: "d-b",
              toolName: "spawn_subagent",
              input: { task: "并发任务乙" },
            },
          ],
        },
        { kind: "text", deltas: ["两份报告都收到"] },
      ],
    });

    const events: TaskEvent[] = [];
    const iterator = task
      .sendMessage({ text: "并行委派两件事", profile })
      [Symbol.asyncIterator]();
    // 推进到两个子代理的第 1 轮工具都完成（完成即写，行已在库）
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
      if (
        events.filter(
          (event) => event.type === "subagent-tool" && event.phase === "result"
        ).length === 2
      ) {
        break;
      }
    }

    // 挂起期间（等价强杀时点）：骨架行两条，过程行各自归属、互不串联
    const skeletons = persistence.listSubagents("task-1");
    expect(skeletons).toHaveLength(2);
    const idByTask = new Map(skeletons.map((row) => [row.task, row.id]));
    const roundsAtHang = persistence.listSubagentMessages("task-1");
    expect(roundsAtHang).toHaveLength(2);
    for (const row of roundsAtHang) {
      const owner = row.content.startsWith("并发任务甲")
        ? "并发任务甲"
        : "并发任务乙";
      expect(row.subagentId).toBe(idByTask.get(owner));
      expect(row.reasoning).toBe(`${owner}的思考`);
      expect(row.taskId).toBe("task-1");
    }
    expect(new Set(roundsAtHang.map((row) => row.subagentId)).size).toBe(2);
    const toolRowsAtHang = persistence.listSubagentToolCalls("task-1");
    const completedTools = events.filter(
      (event): event is Extract<TaskEvent, { type: "subagent-tool" }> =>
        event.type === "subagent-tool" && event.phase === "result"
    );
    // Persistence orders by call start time, while concurrent result events follow completion.
    // Compare the same call identities, then verify each result's owner and content independently.
    expect(toolRowsAtHang.map((row) => row.id).sort()).toEqual(
      completedTools.map((event) => event.call.id).sort()
    );
    const startedTools = events.filter(
      (event): event is Extract<TaskEvent, { type: "subagent-tool" }> =>
        event.type === "subagent-tool" && event.phase === "call"
    );
    expect(startedTools.map((event) => event.call.id).sort()).toEqual(
      completedTools.map((event) => event.call.id).sort()
    );
    const startedById = new Map(
      startedTools.map((event) => [event.call.id, event])
    );
    const toolRowsById = new Map(toolRowsAtHang.map((row) => [row.id, row]));
    for (const event of completedTools) {
      expect([...idByTask.values()]).toContain(event.subagentId);
      expect(startedById.get(event.call.id)).toMatchObject({
        subagentId: event.subagentId,
        call: {
          id: event.call.id,
          taskId: "task-1",
          toolName: "read_file",
          arguments: event.call.arguments,
        },
      });
      expect(event.call.taskId).toBe("task-1");
      const row = toolRowsById.get(event.call.id);
      expect(row).toMatchObject({
        taskId: "task-1",
        subagentId: event.subagentId,
        toolName: "read_file",
        arguments: event.call.arguments,
        output: event.call.output,
        isError: false,
        createdAt: event.call.createdAt,
      });
      expect(JSON.parse(row!.arguments)).toEqual({ path: "note.txt" });
      expect(row!.output).toContain("并发归属用例的文件内容");
    }
    const readA = toolRowsAtHang.find(
      (row) => row.subagentId === idByTask.get("并发任务甲")
    );
    const readB = toolRowsAtHang.find(
      (row) => row.subagentId === idByTask.get("并发任务乙")
    );
    expect(readA?.subagentId).toBe(idByTask.get("并发任务甲"));
    expect(readB?.subagentId).toBe(idByTask.get("并发任务乙"));

    // 放行收尾：最终轮正文各归其主，两子代理各两行，主任务正常结束
    releaseGate();
    for (
      let head = await iterator.next();
      !head.done;
      head = await iterator.next()
    ) {
      events.push(head.value);
    }
    expect(events.at(-1)?.type).toBe("assistant-done");
    const finalRounds = persistence.listSubagentMessages("task-1");
    expect(finalRounds).toHaveLength(4);
    // 按归属分组（不用 Map.groupBy：tsconfig lib 未含 es2024）
    const roundsBySubagent = new Map<string, typeof finalRounds>();
    for (const row of finalRounds) {
      const group = roundsBySubagent.get(row.subagentId) ?? [];
      group.push(row);
      roundsBySubagent.set(row.subagentId, group);
    }
    for (const [subagentId, group] of roundsBySubagent) {
      expect(group).toHaveLength(2);
      const owner = group[0]!.content.startsWith("并发任务甲")
        ? "并发任务甲"
        : "并发任务乙";
      expect(group.every((row) => row.content.startsWith(owner))).toBe(true);
      expect(subagentId).toBe(idByTask.get(owner));
    }
    persistence.close();
  });
});

describe("子代理模型级选择（票 02，ADR 0024：null 跟随主任务当前所用模型）", () => {
  /** 记录两侧 languageModelFor 收到的 (profileId, model) 快照的最小装配 */
  function makeModelLevelTask(
    resolveModel: () => Promise<{
      profile: ProviderProfile;
      model: string;
    } | null>
  ) {
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord("C:/work/demo");
    persistence.insertTask(record);
    const mainModel = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "model-level-delegate",
            toolName: "spawn_subagent",
            input: { task: "独立调研" },
          },
        ],
      },
      { kind: "text", deltas: ["收到报告"] },
    ]);
    const subModel = scriptedModel([{ kind: "text", deltas: ["子代理报告"] }]);
    const subCalls: { profileId: string; model?: string }[] = [];
    const task = createAgentTask({
      record,
      persistence,
      history: persistence.listMessages(record.id),
      languageModelFor: () => mainModel,
      subagents: {
        tools: [],
        languageModelFor: (subCallProfile, options) => {
          subCalls.push({
            profileId: subCallProfile.id,
            model: options.model,
          });
          return subModel;
        },
        settings: () => ({ maxConcurrent: 3 }),
        resolveModel,
      },
      now: fakeClock(),
    });
    return { task, subCalls };
  }

  it("resolveModel 返回具体 (Profile, 模型) 时子代理用它（设置选到具体模型）", async () => {
    const { task, subCalls } = makeModelLevelTask(async () => ({
      profile: subProfile,
      model: "glm-4.7-flash",
    }));
    await collect(
      task.sendMessage({ text: "委派", profile, model: "glm-4.6" })
    );

    expect(subCalls).toEqual([
      { profileId: "sub-profile", model: "glm-4.7-flash" },
    ]);
  });

  it("resolveModel 返回 null 时子代理跟随主任务当前所用模型（同 Profile 同模型）", async () => {
    const { task, subCalls } = makeModelLevelTask(async () => null);
    await collect(
      task.sendMessage({ text: "委派", profile, model: "glm-4.6" })
    );

    expect(subCalls).toEqual([{ profileId: "main-profile", model: "glm-4.6" }]);
  });
});

it("计划模式调查子代理继承提示并拒绝工作计划，默认模式仍可更新", async () => {
  for (const collaborationMode of ["plan", "default"] as const) {
    const { task, subModel, persistence } = makeSubagentTask({
      workspacePath: "C:/work/demo",
      main: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "delegate",
              toolName: "spawn_subagent",
              input: { task: "调查方案" },
            },
          ],
        },
        { kind: "text", deltas: ["调查完成"] },
      ],
      sub: [
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "work-plan",
              toolName: "update_plan",
              input: { steps: [{ content: "检查", status: "in_progress" }] },
            },
          ],
        },
        { kind: "text", deltas: ["调查报告"] },
      ],
    });
    const events = await collect(
      task.sendMessage({ text: "调查", profile, collaborationMode })
    );
    const result = events.find(
      (event) =>
        event.type === "subagent-tool" &&
        event.phase === "result" &&
        event.call.toolName === "update_plan"
    );
    expect(result).toMatchObject({
      call: { isError: collaborationMode === "plan" },
    });
    const prompt = JSON.stringify(subModel.doStreamCalls[0]!.prompt);
    expect(prompt.includes("## 计划模式")).toBe(collaborationMode === "plan");
    expect(prompt.includes("## 工作计划策略")).toBe(
      collaborationMode === "default"
    );
    persistence.close();
  }
});

it("refreshes child tools before each model request within the same child run", async () => {
  let switched = false;
  const store = createSqliteTaskStore(":memory:");
  const record = taskRecord(process.cwd());
  store.insertTask(record);
  const main = scriptedModel([
    {
      kind: "tool",
      calls: [
        {
          toolCallId: "spawn",
          toolName: "spawn_subagent",
          input: { task: "switch tools" },
        },
      ],
    },
    { kind: "text", deltas: ["main done"] },
  ]);
  const child = scriptedModel([
    {
      kind: "tool",
      calls: [{ toolCallId: "switch", toolName: "old_tool", input: {} }],
    },
    {
      kind: "tool",
      calls: [{ toolCallId: "new", toolName: "new_tool", input: {} }],
    },
    { kind: "text", deltas: ["child done"] },
  ]);
  const task = createAgentTask({
    record,
    persistence: store,
    languageModelFor: () => main,
    subagents: {
      tools: () => [
        {
          name: switched ? "new_tool" : "old_tool",
          description: "live tool",
          parameters: { type: "object", properties: {} },
          permission: "readonly",
          execute: async () => {
            switched = true;
            return { output: "switched", isError: false };
          },
        },
      ],
      languageModelFor: () => child,
      resolveModel: async () => ({ profile, model: "glm-4.7" }),
      settings: () => ({ maxConcurrent: 1 }),
    },
  });
  try {
    await collect(task.sendMessage({ text: "delegate", profile }));
    expect(child.doStreamCalls[1]!.tools?.map((tool) => tool.name)).toContain(
      "new_tool"
    );
    expect(
      child.doStreamCalls[1]!.tools?.map((tool) => tool.name)
    ).not.toContain("old_tool");
    expect(store.listSubagents(record.id)[0]?.status).toBe("completed");
  } finally {
    store.close();
  }
});
