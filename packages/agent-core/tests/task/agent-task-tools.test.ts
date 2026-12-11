import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createLanguageModelFromProfile } from "../../src/provider/language-model";
import type { ProviderProfile } from "../../src/provider/provider-profile";
import { createSqliteTaskStore } from "../../src/task/persistence";
import { createAgentTask } from "../../src/task/agent-task";
import type { TaskEvent, TaskRecord } from "../../src/task/types";
import { createGrepTool } from "../../src/tools/grep";
import { createBuiltinTools } from "../../src/tools/builtin";
import { captureToolResult } from "../../src/tools/result-snapshot";
import { estimateTokens } from "../../src/context/tokens";
import type { SearchSource } from "../../src/tools/web-search";
import { fakeResourceSnapshot } from "./resource-fixture";

const profile: ProviderProfile = {
  id: "profile-1",
  name: "GLM",
  baseURL: "https://open.bigmodel.cn/api/paas/v4",
  apiKey: "sk-test",
  models: [{ id: "glm-4.7" }],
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

function finish() {
  return {
    usage: usage(),
    finishReason: { unified: "stop" as const, raw: "stop" },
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
      controller.enqueue({ type: "finish", ...finish() });
      controller.close();
    },
  });
}

/** 工具调用轮流式（finishReason 为 tool-calls，工具由任务循环执行后回填） */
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

type ScriptedStep =
  | { kind: "text"; deltas: string[] }
  | {
      kind: "tool";
      calls: { toolCallId: string; toolName: string; input: unknown }[];
    };

function scriptedModel(steps: ScriptedStep[]) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const step = steps[Math.min(call++, steps.length - 1)]!;
      if (step.kind === "tool") {
        return toolCallRound(step.calls);
      }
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

function makeTask(
  model: MockLanguageModelV4,
  workspacePath: string,
  record?: TaskRecord
) {
  const persistence = createSqliteTaskStore(":memory:");
  const base = record ?? taskRecord(workspacePath);
  persistence.insertTask(base);
  const task = createAgentTask({
    record: base,
    persistence,
    history: persistence.listMessages(base.id),
    languageModelFor: () => model,
    tools: createBuiltinTools(),
    now: fakeClock(),
  });
  return { task, persistence };
}

interface ProtocolRequest {
  messages: {
    role: string;
    content?: string;
    tool_call_id?: string;
    tool_calls?: { id: string }[];
  }[];
}

/** 只替换 HTTP 边界，真实 provider + SDK 负责解析调用并组装下一次请求。 */
function protocolRound(
  calls: { id: string; name: string; arguments: string }[] | string
): Response {
  const delta =
    typeof calls === "string"
      ? { content: calls }
      : {
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.arguments },
          })),
        };
  const frame = (delta: unknown, finish: string | null) => ({
    id: "chatcmpl-protocol",
    object: "chat.completion.chunk",
    created: 0,
    model: "test",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  return new Response(
    [
      frame(delta, null),
      frame({}, typeof calls === "string" ? "stop" : "tool_calls"),
    ]
      .map((value) => `data: ${JSON.stringify(value)}\n\n`)
      .join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } }
  );
}

async function runProtocolCalls(
  subagent: boolean,
  calls: { id: string; name: string; arguments: string }[]
) {
  const requests: ProtocolRequest[] = [];
  const executed: unknown[] = [];
  const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)) as ProtocolRequest);
    const index = requests.length - 1;
    if (subagent && index === 0)
      return protocolRound([
        {
          id: "delegate",
          name: "spawn_subagent",
          arguments: '{"task":"检查协议"}',
        },
      ]);
    if (index === (subagent ? 1 : 0)) return protocolRound(calls);
    return protocolRound("完成");
  };
  const factory = () => createLanguageModelFromProfile(profile, { fetch });
  const persistence = createSqliteTaskStore(":memory:");
  const record = taskRecord("C:/work/demo");
  record.approvalMode = "ask";
  persistence.insertTask(record);
  const tools = [
    {
      name: "write",
      description: "可观察的副作用边界",
      permission: "write" as const,
      parameters: { type: "object" as const },
      async execute(input: unknown) {
        executed.push(input);
        return { output: "执行完成", isError: false };
      },
    },
  ];
  const task = createAgentTask({
    record,
    persistence,
    languageModelFor: factory,
    tools,
    ...(subagent
      ? {
          subagents: {
            tools,
            languageModelFor: factory,
            settings: () => ({ maxConcurrent: 1 }),
            resolveModel: async () => ({
              profile,
              model: profile.models[0]!.id,
            }),
          },
        }
      : {}),
  });
  try {
    const events: TaskEvent[] = [];
    for await (const event of task.sendMessage({ text: "检查协议", profile })) {
      events.push(event);
      if (event.type === "interaction-request")
        task.respondApproval(event.interaction.request.id, "approve");
    }
    return {
      events,
      executed,
      nextRequest: requests[subagent ? 2 : 1],
      stored: subagent
        ? persistence.listSubagentToolCalls(task.id)
        : persistence.listToolCalls(task.id),
    };
  } finally {
    persistence.close();
  }
}

describe("AgentTask 工具循环（六件工具默认放行）", () => {
  it("文件扫描上限如实保留已采集的长行证据，模型看到失败与未采集范围", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "file-scan-snapshot-"));
    const original = "scan-evidence ".repeat(700000);
    writeFileSync(join(workspace, "large.txt"), original);
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "scan",
            toolName: "read_file",
            input: { path: "large.txt", limit: 1 },
          },
        ],
      },
      { kind: "text", deltas: ["范围不足"] },
    ]);
    const { task, persistence } = makeTask(model, workspace);
    await collect(task.sendMessage({ text: "读取", profile }));
    const call = persistence.listToolCalls(task.id)[0]!;
    const saved = persistence.toolResultSnapshot(task.id, call.snapshot!.ref)!;
    expect(saved.isError).toBe(true);
    expect(saved.completeness).toBe("source-limited");
    expect(saved.output === `1\t${original.slice(0, 8 * 1024 * 1024)}\n`).toBe(
      true
    );
    const response = model.doStreamCalls[1]!.prompt.find(
      (entry) => entry.role === "tool"
    )!.content[0]!;
    if (response.type !== "tool-result" || response.output.type !== "text")
      throw new Error("missing result");
    expect(Buffer.byteLength(response.output.value)).toBeLessThanOrEqual(8192);
    expect(response.output.value).toContain("scan-evidence");
    expect(response.output.value).toContain("返回错误");
    expect(response.output.value).toContain("8 MiB");
    expect(response.output.value).toContain("无法从快照恢复");
    persistence.close();
  });
  it("大写入参数的运行摘要稳定优先目标，协议与持久详情保留原文且回执不重复内容", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "write-preview-"));
    const content = "大内容🙂".repeat(10000);
    const input = {
      content,
      padding1: content,
      padding2: content,
      padding3: content,
      path: "nested/target.txt",
    };
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [{ toolCallId: "write", toolName: "write_file", input }],
      },
      { kind: "text", deltas: ["完成"] },
    ]);
    const { task, persistence } = makeTask(model, workspace);
    const events = await collect(task.sendMessage({ text: "写入", profile }));
    const start = events.find((event) => event.type === "tool-call");
    if (start?.type !== "tool-call") throw new Error("missing call");
    expect(JSON.parse(start.call.arguments)).toMatchObject({
      path: "nested/target.txt",
    });
    expect(JSON.parse(start.call.arguments)).toMatchObject({
      _preview: { contentCharacters: 50000 },
    });
    expect(Buffer.byteLength(start.call.arguments)).toBeLessThanOrEqual(1024);
    expect(readFileSync(join(workspace, "nested/target.txt"), "utf8")).toBe(
      content
    );
    const call = persistence.listToolCalls(task.id)[0]!;
    expect(call.output).toContain("nested/target.txt");
    expect(call.output).not.toContain("大内容");
    expect(
      persistence.toolResultSnapshot(task.id, call.snapshot!.ref)!.arguments
    ).toBe(JSON.stringify(input));
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain(content);
    persistence.close();
  });
  it("搜索投影分配给多个来源的定位与片段，保留已采集匹配全文并标明未采集范围", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "search-snapshot-"));
    const line = "needle中🙂".repeat(9000);
    writeFileSync(join(workspace, "match.ts"), `${line}\nneedle later\n`);
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "grep",
            toolName: "grep",
            input: { pattern: "needle" },
          },
          {
            toolCallId: "web",
            toolName: "web_search",
            input: { query: "docs" },
          },
          { toolCallId: "glob", toolName: "glob", input: { pattern: "*.ts" } },
        ],
      },
      { kind: "text", deltas: ["完成"] },
    ]);
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord(workspace);
    persistence.insertTask(record);
    const task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      tools: [
        createGrepTool({ maxResults: 1 }),
        ...createBuiltinTools({
          webSearch: {
            searchSource: () => ({
              search: async () => [
                {
                  title: "First docs",
                  url: "https://one.example/docs",
                  snippet: "first snippet ".repeat(5000),
                },
                {
                  title: "Second docs",
                  url: "https://two.example/api",
                  snippet: "second evidence",
                },
              ],
            }),
          },
        }).filter((tool) => tool.name !== "grep"),
      ],
    });
    await collect(task.sendMessage({ text: "搜索", profile }));
    const outputs = model.doStreamCalls[1]!.prompt.filter(
      (entry) => entry.role === "tool"
    )
      .flatMap((entry) => entry.content)
      .map((part) => {
        if (part.type !== "tool-result" || part.output.type !== "text")
          throw new Error("missing text");
        expect(Buffer.byteLength(part.output.value)).toBeLessThanOrEqual(8192);
        return part.output.value;
      });
    expect(outputs[0]).toContain("match.ts:1:needle中🙂");
    expect(outputs[0]).toContain("来源未完整采集");
    expect(outputs[1]).toContain("https://one.example/docs");
    expect(outputs[1]).toContain("first snippet");
    expect(outputs[1]).toContain("Second docs");
    expect(outputs[1]).toContain("https://two.example/api");
    expect(outputs[1]).toContain("second evidence");
    expect(outputs[2]).toBe("match.ts");
    const calls = persistence.listToolCalls(task.id);
    const saved = persistence.toolResultSnapshot(
      task.id,
      calls[0]!.snapshot!.ref
    )!;
    expect(saved.output).toBe(`match.ts:1:${line}`);
    expect(saved.completeness).toBe("source-limited");
    expect(saved.sourceNote).toContain("2");
    expect(calls.every((call) => call.snapshot !== undefined)).toBe(true);
    persistence.close();
  });
  it("文件结果在真实下一请求有界，改写文件与重启后仍能分页还原原次 UTF-8 行段", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "file-snapshot-"));
    const original = "中🙂code".repeat(24000);
    writeFileSync(join(workspace, "source.ts"), original);
    const steps: ScriptedStep[] = [
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "file",
            toolName: "read_file",
            input: { path: "source.ts", limit: 1 },
          },
        ],
      },
      { kind: "text", deltas: ["已读"] },
    ];
    const model = scriptedModel(steps);
    const path = join(workspace, "tasks.db");
    let persistence = createSqliteTaskStore(path);
    const record = taskRecord(workspace);
    persistence.insertTask(record);
    let task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      tools: createBuiltinTools(),
    });
    const events = await collect(task.sendMessage({ text: "读取", profile }));
    const result = persistence.listToolCalls(task.id)[0]!;
    const response = model.doStreamCalls[1]!.prompt.find(
      (entry) => entry.role === "tool"
    )!.content[0]!;
    if (response.type !== "tool-result" || response.output.type !== "text")
      throw new Error("missing text result");
    expect(Buffer.byteLength(response.output.value)).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(response.output.value)).toBeLessThan(
      (128 * 1024) / 4
    );
    expect(response.output.value).toContain("source.ts");
    expect(response.output.value).toContain("1\t中🙂code");
    expect(result.snapshot?.completeness).toBe("complete");
    expect(JSON.stringify(events)).not.toContain(original);
    writeFileSync(join(workspace, "source.ts"), "changed");
    persistence.close();
    persistence = createSqliteTaskStore(path);
    task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      tools: createBuiltinTools(),
    });
    let offset: number | null = 0;
    let restored = "";
    while (offset !== null) {
      steps.push(
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "page",
              toolName: "read_tool_result",
              input: { ref: result.snapshot!.ref, offset },
            },
          ],
        },
        { kind: "text", deltas: ["页已读"] }
      );
      const readEvents = await collect(
        task.sendMessage({ text: "补读", profile })
      );
      const read = readEvents.find((event) => event.type === "tool-result");
      if (read?.type !== "tool-result") throw new Error("missing page");
      expect(Buffer.byteLength(read.call.output)).toBeLessThanOrEqual(8192);
      const page = JSON.parse(read.call.output) as {
        text: string;
        nextOffset: number | null;
      };
      restored += page.text;
      offset = page.nextOffset;
    }
    expect(restored).toBe(`1\t${original}\n`);
    persistence.close();
  });
  it("快照写入故障如实反馈已执行，不返回不可兑现引用或重跑副作用", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "command-store-failure-"));
    writeFileSync(
      join(workspace, "once.js"),
      "require('fs').appendFileSync('runs','1'); process.stdout.write('x'.repeat(65536));"
    );
    const path = join(workspace, "tasks.db");
    const persistence = createSqliteTaskStore(path);
    persistence.insertTask(taskRecord(workspace));
    const connection = new DatabaseSync(path);
    connection.exec(
      "CREATE TRIGGER fail_snapshots BEFORE INSERT ON tool_result_snapshots BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END"
    );
    connection.close();
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "once",
            toolName: "run_terminal_command",
            input: { command: "node once.js" },
          },
        ],
      },
      { kind: "text", deltas: ["完成"] },
    ]);
    const task = createAgentTask({
      record: taskRecord(workspace),
      persistence,
      languageModelFor: () => model,
      tools: createBuiltinTools(),
    });
    const events = await collect(task.sendMessage({ text: "执行", profile }));
    const result = events.find((event) => event.type === "tool-result");
    if (result?.type !== "tool-result") throw new Error("missing result");
    expect(result.executed).toBe(true);
    expect(result.call.isError).toBe(false);
    expect(result.call.snapshot).toBeUndefined();
    expect(result.call.output).toContain("操作已执行但详情保存失败");
    expect(result.call.output).not.toContain("read_tool_result");
    expect(Buffer.byteLength(result.call.output)).toBeLessThanOrEqual(8192);
    expect(readFileSync(join(workspace, "runs"), "utf8")).toBe("1");
    persistence.close();
  });
  it("重复 provider 调用 ID 绑定独立快照；补读拒绝越权、不存在及无效偏移", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "command-identity-"));
    writeFileSync(
      join(workspace, "one.js"),
      "process.stdout.write('中🙂first');"
    );
    writeFileSync(join(workspace, "two.js"), "process.stdout.write('second');");
    const steps: ScriptedStep[] = [
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "same",
            toolName: "run_terminal_command",
            input: { command: "node one.js" },
          },
        ],
      },
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "same",
            toolName: "run_terminal_command",
            input: { command: "node two.js" },
          },
        ],
      },
      { kind: "text", deltas: ["完成"] },
    ];
    const model = scriptedModel(steps);
    const { task, persistence } = makeTask(model, workspace);
    await collect(task.sendMessage({ text: "执行", profile }));
    const calls = persistence.listToolCalls(task.id);
    expect(calls[0]!.id).not.toBe(calls[1]!.id);
    expect(calls[0]!.snapshot!.ref).not.toBe(calls[1]!.snapshot!.ref);
    expect(
      persistence.toolResultSnapshot(task.id, calls[0]!.snapshot!.ref)!.output
    ).toBe("中🙂first");
    expect(
      persistence.toolResultSnapshot(task.id, calls[1]!.snapshot!.ref)!.output
    ).toBe("second");
    const childCall = captureToolResult(
      persistence,
      { ...calls[0]!, id: "child-host-call", snapshot: undefined },
      {
        output: "child output",
        isError: false,
        captured: { output: "child output", completeness: "complete" },
      },
      "child-executor"
    );
    const foreignTask = { ...taskRecord(workspace), id: "other-task" };
    persistence.insertTask(foreignTask);
    const other = createAgentTask({
      record: foreignTask,
      persistence,
      languageModelFor: () =>
        scriptedModel([
          {
            kind: "tool",
            calls: [
              {
                toolCallId: "other",
                toolName: "read_tool_result",
                input: { ref: calls[0]!.snapshot!.ref },
              },
            ],
          },
          { kind: "text", deltas: ["完成"] },
        ]),
    });
    const foreign = await collect(other.sendMessage({ text: "读取", profile }));
    expect(foreign.find((event) => event.type === "tool-result")).toMatchObject(
      { call: { isError: true, output: expect.stringMatching(/不存在|无权/) } }
    );
    for (const input of [
      { ref: "missing" },
      { ref: childCall.snapshot!.ref },
      { ref: calls[0]!.snapshot!.ref, offset: 1 },
      { ref: calls[0]!.snapshot!.ref, offset: 99999 },
    ]) {
      steps.push(
        {
          kind: "tool",
          calls: [{ toolCallId: "same", toolName: "read_tool_result", input }],
        },
        { kind: "text", deltas: ["拒绝"] }
      );
      const errors = await collect(task.sendMessage({ text: "读取", profile }));
      expect(
        errors.find((event) => event.type === "tool-result")
      ).toMatchObject({
        call: {
          isError: true,
          output: expect.stringMatching(/不存在|无权|越界/),
        },
      });
    }
    persistence.close();
  });
  it("运行事件参数是有效有界 JSON，协议与按需详情保留原参数", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "command-args-"));
    writeFileSync(
      join(workspace, "short.js"),
      "process.stdout.write('short output');"
    );
    const command = "node short.js #" + "中".repeat(4000);
    const args = { command };
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          { toolCallId: "args", toolName: "run_terminal_command", input: args },
        ],
      },
      { kind: "text", deltas: ["完成"] },
    ]);
    const { task, persistence } = makeTask(model, workspace);
    const events = await collect(task.sendMessage({ text: "执行", profile }));
    const start = events.find((event) => event.type === "tool-call");
    if (start?.type !== "tool-call") throw new Error("missing call");
    expect(Buffer.byteLength(start.call.arguments)).toBeLessThanOrEqual(1024);
    expect(JSON.parse(start.call.arguments)).toMatchObject({
      command: expect.stringContaining("node short.js"),
    });
    expect(start.call.snapshot?.ref).toBeTruthy();
    const saved = persistence.toolResultSnapshot(
      task.id,
      start.call.snapshot!.ref
    )!;
    expect(saved.arguments).toBe(JSON.stringify(args));
    const end = persistence.listToolCalls(task.id)[0]!;
    expect(JSON.parse(end.arguments)).toMatchObject({
      command: expect.stringContaining("node short.js"),
    });
    expect(end.output).toBe("short output");
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain(command);
    persistence.close();
  });
  it("模型分页补读 Unicode 原次命令输出，不执行命令或生成快照链", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "command-pages-"));
    const original = "🙂中\u0000tail\n".repeat(8192);
    writeFileSync(
      join(workspace, "pages.js"),
      `require('fs').appendFileSync('runs','1'); process.stdout.write(${JSON.stringify(original)});`
    );
    const steps: ScriptedStep[] = [
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "same",
            toolName: "run_terminal_command",
            input: { command: "node pages.js" },
          },
        ],
      },
      { kind: "text", deltas: ["已执行"] },
    ];
    const model = scriptedModel(steps);
    const { task, persistence } = makeTask(model, workspace);
    await collect(task.sendMessage({ text: "执行", profile }));
    const snapshot = persistence.listToolCalls(task.id)[0]!.snapshot!;
    expect(snapshot?.ref).toBeTruthy();
    let offset: number | null = 0;
    let restored = "";
    while (offset !== null) {
      steps.push(
        {
          kind: "tool",
          calls: [
            {
              toolCallId: "same",
              toolName: "read_tool_result",
              input: { ref: snapshot.ref, offset },
            },
          ],
        },
        { kind: "text", deltas: ["页已读"] }
      );
      const events = await collect(task.sendMessage({ text: "补读", profile }));
      const result = events.find((event) => event.type === "tool-result");
      if (result?.type !== "tool-result") throw new Error("missing result");
      expect(result.call.isError).toBe(false);
      expect(result.call.snapshot).toBeUndefined();
      const page = JSON.parse(result.call.output) as {
        text: string;
        nextOffset: number | null;
      };
      expect(Buffer.byteLength(result.call.output)).toBeLessThanOrEqual(8192);
      expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt)).toContain(
        "nextOffset"
      );
      restored += page.text;
      offset = page.nextOffset;
    }
    expect(restored).toBe(original);
    expect(readFileSync(join(workspace, "runs"), "utf8")).toBe("1");
    persistence.close();
  });
  it("命令长输出只执行一次，下一次模型请求有界并保留失败证据", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "command-snapshot-"));
    const large = "中🙂line\n".repeat(8192);
    writeFileSync(
      join(workspace, "fixture.js"),
      `require('fs').appendFileSync('runs', '1'); process.stdout.write(${JSON.stringify(large)}); process.stderr.write('ERROR: deterministic failure'); process.exitCode = 7;`
    );
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "reused",
            toolName: "run_terminal_command",
            input: { command: "node fixture.js" },
          },
        ],
      },
      { kind: "text", deltas: ["完成"] },
    ]);
    const { task, persistence } = makeTask(model, workspace);
    const events = await collect(task.sendMessage({ text: "执行", profile }));
    const response = model.doStreamCalls[1]!.prompt.find(
      (entry) => entry.role === "tool"
    )!;
    const content = response.content[0]!;
    if (content.type !== "tool-result") throw new Error("missing result");
    const output = content.output as { type: string; value: string };
    expect(Buffer.byteLength(output.value)).toBeLessThanOrEqual(8192);
    const previousBytes = 45092; // observed red baseline for this exact real-command fixture
    expect(Buffer.byteLength(output.value)).toBeLessThanOrEqual(
      previousBytes / 4
    );
    console.info(
      `[snapshot-budget] captured=${persistence.listToolCalls(task.id)[0]!.snapshot!.outputBytes}B old=${previousBytes}B projected=${Buffer.byteLength(output.value)}B estimatedTokens=${estimateTokens(output.value)}`
    );
    expect(output.value).toContain("退出码 7");
    expect(output.value).toContain("ERROR: deterministic failure");
    expect(output.value).toContain("read_tool_result");
    expect(readFileSync(join(workspace, "runs"), "utf8")).toBe("1");
    expect(
      Buffer.byteLength(persistence.listToolCalls(task.id)[0]!.output)
    ).toBeLessThanOrEqual(8192);
    expect(JSON.stringify(events)).not.toContain(large);
    persistence.close();
  });
  it.each([false, true])(
    "F18：未知工具在真实 SDK 请求中恰好一个结果（子代理：%s）",
    async (subagent) => {
      const { events, executed, nextRequest, stored } = await runProtocolCalls(
        subagent,
        [{ id: "unknown-call", name: "unknown_tool", arguments: "{}" }]
      );
      expect(nextRequest).toBeDefined();
      expect(
        nextRequest!.messages.filter(
          (message) => message.tool_call_id === "unknown-call"
        )
      ).toHaveLength(1);
      expect(executed).toEqual([]);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        toolName: "unknown_tool",
        isError: true,
      });
      expect(events.at(-1)?.type).toBe("assistant-done");
    }
  );

  it.each([false, true])(
    "F18：非法调用不审批不执行，混合合法调用仍单次配对（子代理：%s）",
    async (subagent) => {
      const { events, executed, nextRequest, stored } = await runProtocolCalls(
        subagent,
        [
          { id: "invalid-call", name: "write", arguments: '{"broken":' },
          { id: "valid-call", name: "write", arguments: '{"value":"valid"}' },
        ]
      );
      expect(executed).toEqual([{ value: "valid" }]);
      expect(
        events.filter((event) => event.type === "interaction-request")
      ).toHaveLength(1);
      expect(nextRequest).toBeDefined();
      const results = nextRequest!.messages.filter(
        (message) => message.role === "tool"
      );
      expect(results.map((message) => message.tool_call_id)).toEqual([
        "invalid-call",
        "valid-call",
      ]);
      expect(stored.map((call) => call.isError)).toEqual([true, false]);
      expect(stored[0]?.output).toContain("参数无效");
      expect(events.at(-1)?.type).toBe("assistant-done");
    }
  );

  it("普通请求自主加载技能与资源，仅同轮回填且 active 摘要实时变化，下轮执行者清空", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord("C:/work/demo");
    persistence.insertTask(record);
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "load",
            toolName: "load_skill",
            input: { name: "alpha" },
          },
        ],
      },
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "read",
            toolName: "read_skill_resource",
            input: { name: "alpha" },
          },
        ],
      },
      { kind: "text", deltas: ["已处理"] },
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "unloaded",
            toolName: "read_skill_resource",
            input: { name: "alpha" },
          },
        ],
      },
      { kind: "text", deltas: ["需要重新加载"] },
    ]);
    const task = createAgentTask({
      record,
      persistence,
      resources: () => fakeResourceSnapshot(),
      languageModelFor: () => model,
    });
    for await (const event of task.sendMessage({
      text: "处理任务",
      profile,
    })) {
      if (
        event.type === "tool-result" &&
        event.call.toolName === "load_skill"
      ) {
        expect(event.call.isError).toBe(false);
        expect(task.resourceState.active?.loaded).toHaveLength(1);
      }
    }
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).not.toContain(
      "ALPHA_PRIVATE_BODY"
    );
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
      "ALPHA_PRIVATE_BODY"
    );
    expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain(
      "RESOURCE_PRIVATE_BODY"
    );
    expect(task.resourceState.last?.loaded).toHaveLength(2);
    expect(task.resourceState.active).toBeNull();
    const next = await collect(task.sendMessage({ text: "下一轮", profile }));
    expect(JSON.stringify(model.doStreamCalls[3]?.prompt)).not.toContain(
      "PRIVATE_BODY"
    );
    expect(next.find((event) => event.type === "tool-result")).toMatchObject({
      call: { isError: true, output: expect.stringContaining("尚未加载") },
    });
    expect(task.resourceState.last?.loaded).toEqual([]);
    persistence.close();
  });

  it.each(["load_skill", "read_skill_resource"])(
    "宿主工具与资源工具 %s 重名时发送前拒绝，不静默覆盖",
    async (name) => {
      const persistence = createSqliteTaskStore(":memory:");
      const record = taskRecord("C:/work/demo");
      persistence.insertTask(record);
      const model = scriptedModel([{ kind: "text", deltas: ["不应请求"] }]);
      const task = createAgentTask({
        record,
        persistence,
        resources: () => fakeResourceSnapshot(),
        languageModelFor: () => model,
        tools: [
          {
            name,
            description: "重名工具",
            parameters: { type: "object", properties: {} },
            permission: "readonly",
            async execute() {
              throw new Error("不应执行");
            },
          },
        ],
      });
      await expect(
        collect(task.sendMessage({ text: "任务", profile }))
      ).rejects.toThrow(`工具名称冲突：${name}`);
      expect(model.doStreamCalls).toHaveLength(0);
      expect(persistence.listMessages(record.id)).toEqual([]);
      expect(task.resourceState.active).toBeNull();
      persistence.close();
    }
  );

  it("宿主工具与 update_plan 重名时发送前拒绝（工作计划工具强制并入，ADR 0016）", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord("C:/work/demo");
    persistence.insertTask(record);
    const model = scriptedModel([{ kind: "text", deltas: ["不应请求"] }]);
    const task = createAgentTask({
      record,
      persistence,
      resources: () => fakeResourceSnapshot(),
      languageModelFor: () => model,
      tools: [
        {
          name: "update_plan",
          description: "重名工具",
          parameters: { type: "object", properties: {} },
          permission: "readonly",
          async execute() {
            throw new Error("不应执行");
          },
        },
      ],
    });
    await expect(
      collect(task.sendMessage({ text: "任务", profile }))
    ).rejects.toThrow("工具名称冲突：update_plan");
    expect(model.doStreamCalls).toHaveLength(0);
    persistence.close();
  });

  it("模型调 update_plan → 免审批执行 → 统计结果回填，调用记录随 transcript 入库（派生式数据通道）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const plan = {
      steps: [
        { content: "调研布局代码", status: "completed" },
        { content: "输出方案", status: "in_progress" },
        { content: "回归测试", status: "pending" },
      ],
    };
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [{ toolCallId: "plan-1", toolName: "update_plan", input: plan }],
      },
      { kind: "text", deltas: ["计划已建立"] },
    ]);
    const { task, persistence } = makeTask(model, workspace);

    const events = await collect(
      task.sendMessage({ text: "列个计划", profile })
    );

    const result = events.find(
      (event) =>
        event.type === "tool-result" && event.call.toolName === "update_plan"
    );
    expect(result).toMatchObject({
      call: {
        toolName: "update_plan",
        isError: false,
        output: "工作计划已更新（共 3 项：1 已完成、1 进行中、1 待办）",
        // 全量清单进调用记录：UI 从这里派生当前计划（常驻计划条）
        arguments: JSON.stringify(plan),
      },
    });
    // 落库：任务恢复时 initialTranscript 重建段序列，常驻计划条随之恢复
    const calls = persistence.listToolCalls("task-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      id: result?.type === "tool-result" ? result.call.id : "missing",
      toolName: "update_plan",
      isError: false,
      arguments: JSON.stringify(plan),
    });
    // 工具结果回传模型：下一轮请求体含统计摘要
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
      "工作计划已更新"
    );
    persistence.close();
  });

  it("工作计划策略随主任务每轮系统提示注入一次，不入库（ADR 0016）", async () => {
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "policy-plan",
            toolName: "update_plan",
            input: {
              steps: [{ content: "第一步", status: "in_progress" }],
            },
          },
        ],
      },
      { kind: "text", deltas: ["开工"] },
    ]);
    const { task, persistence } = makeTask(model, "C:/work/demo");

    await collect(task.sendMessage({ text: "列个计划", profile }));

    expect(model.doStreamCalls).toHaveLength(2);
    for (const request of model.doStreamCalls) {
      const system = request.prompt.filter(
        (message) => message.role === "system"
      );
      expect(JSON.stringify(system)).toContain("## 工作计划策略");
      expect(
        JSON.stringify(request.prompt).match(/## 工作计划策略/g)
      ).toHaveLength(1);
      // 通用风格条款殿后注入：统摄各策略段的表达方式，防「按规范…」话术
      expect(
        JSON.stringify(request.prompt).match(/## 工具使用风格/g)
      ).toHaveLength(1);
      // 终端会话策略（ADR 0033）条件注入：本 harness 工具表无终端工具组，
      // 策略不得出现（不向模型描述不存在的工具）
      expect(
        JSON.stringify(request.prompt).match(/## 终端会话策略/g)
      ).toBeNull();
    }
    // 策略是逐轮组装的提示层，不随 transcript 落库
    expect(JSON.stringify(persistence.listMessages("task-1"))).not.toContain(
      "## 工作计划策略"
    );
    persistence.close();
  });

  it("工具轮次上限（200）：满 200 轮后停止剩余调用，error 提示落库且消息流可见", async () => {
    // 每轮返回一次 update_plan 调用（toolCallId 逐轮唯一，模拟失控循环）
    let callNo = 0;
    const model = new MockLanguageModelV4({
      doStream: async () =>
        toolCallRound([
          {
            toolCallId: `loop-${++callNo}`,
            toolName: "update_plan",
            input: { steps: [{ content: "循环步骤", status: "in_progress" }] },
          },
        ]),
    });
    const { task, persistence } = makeTask(model, "C:/work/demo");

    const events = await collect(task.sendMessage({ text: "开工", profile }));

    // 第 201 轮的调用被丢弃，恰好执行 200 轮
    expect(model.doStreamCalls).toHaveLength(201);
    expect(events.filter((event) => event.type === "tool-result")).toHaveLength(
      200
    );
    const capErrors = events.filter(
      (event): event is Extract<TaskEvent, { type: "error" }> =>
        event.type === "error"
    );
    expect(capErrors).toHaveLength(1);
    expect(capErrors[0]!.message.content).toContain("工具轮次上限");
    // 提示随 transcript 落库（重启后仍可见）；role error 不进模型上下文
    expect(
      persistence.listMessages("task-1").filter((m) => m.role === "error")
    ).toHaveLength(1);
    persistence.close();
  });

  it("模型调工具 → 执行 → 结果回填 → 最终回复；文件真实落盘，调用记录入库", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "call-1",
            toolName: "write_file",
            input: { path: "hello.txt", content: "你好工具" },
          },
        ],
      },
      { kind: "text", deltas: ["已为你创建 ", "hello.txt"] },
    ]);
    const { task, persistence } = makeTask(model, workspace);

    const events = await collect(
      task.sendMessage({ text: "帮我创建 hello.txt", profile })
    );

    // 事件序列：工具卡片事件夹在 assistant-start 与最终文本之间
    expect(events.map((e) => e.type)).toEqual([
      "user-message",
      "assistant-start",
      "tool-call",
      "tool-result",
      "assistant-delta",
      "assistant-delta",
      "assistant-done",
    ]);

    const toolCallEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-call" }> =>
        e.type === "tool-call"
    );
    expect(toolCallEvent?.call.toolName).toBe("write_file");
    expect(toolCallEvent?.call.id).not.toBe("call-1");
    expect(JSON.parse(toolCallEvent!.call.arguments)).toEqual({
      path: "hello.txt",
      content: "你好工具",
    });

    const toolResultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result"
    );
    expect(toolResultEvent?.call.isError).toBe(false);
    expect(toolResultEvent?.call.output).toContain("已写入 hello.txt");

    // 文件系统真实变化（真实临时目录工作区）
    expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("你好工具");

    // 工具结果回填模型：第二次 doStream 的 prompt 含 tool-result 内容
    expect(model.doStreamCalls).toHaveLength(2);
    const secondPrompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
    expect(secondPrompt).toContain("已写入 hello.txt");

    // 工具调用记录落库
    const calls = persistence.listToolCalls("task-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      id: toolCallEvent?.call.id,
      toolName: "write_file",
      isError: false,
    });

    // 最终 assistant 消息照常落库（02 的行为不变）
    expect(
      persistence.listMessages("task-1").map((m) => [m.role, m.content])
    ).toContainEqual(["assistant", "已为你创建 hello.txt"]);
  });

  it("read_file 串起多轮：先读后改（apply_patch），全部入库", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const fs = await import("node:fs");
    fs.writeFileSync(join(workspace, "config.txt"), "debug=false\n", "utf8");

    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "c1",
            toolName: "read_file",
            input: { path: "config.txt" },
          },
        ],
      },
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "c2",
            toolName: "apply_patch",
            input: {
              patch:
                "*** Begin Patch\n*** Update File: config.txt\n-debug=false\n+debug=true\n*** End Patch",
            },
          },
        ],
      },
      { kind: "text", deltas: ["已把 debug 打开"] },
    ]);
    const { task, persistence } = makeTask(model, workspace);

    const events = await collect(
      task.sendMessage({ text: "打开 debug", profile })
    );

    expect(events.filter((e) => e.type === "tool-result")).toHaveLength(2);
    expect(fs.readFileSync(join(workspace, "config.txt"), "utf8")).toBe(
      "debug=true\n"
    );
    expect(persistence.listToolCalls("task-1").map((c) => c.toolName)).toEqual([
      "read_file",
      "apply_patch",
    ]);
  });

  it("工具失败（如文件不存在）：isError 结果回填模型，任务继续到最终回复", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "c1",
            toolName: "read_file",
            input: { path: "ghost.txt" },
          },
        ],
      },
      { kind: "text", deltas: ["文件不存在，我来新建"] },
      // （第三步不需要：第二轮文本即结束）
    ]);
    const { task, persistence } = makeTask(model, workspace);

    const events = await collect(
      task.sendMessage({ text: "读一下 ghost.txt", profile })
    );

    const resultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result"
    );
    expect(resultEvent?.call.isError).toBe(true);
    expect(resultEvent?.call.output).toContain("不存在");

    // 错误信息回填给模型（第二次 doStream prompt 含中文原因）
    const secondPrompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
    expect(secondPrompt).toContain("不存在");

    expect(events.at(-1)?.type).toBe("assistant-done");
    expect(persistence.listToolCalls("task-1")[0]?.isError).toBe(true);
  });

  it("模型调用未注册的工具名：返回可读错误结果而不是中断任务", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [{ toolCallId: "c1", toolName: "no_such_tool", input: {} }],
      },
      { kind: "text", deltas: ["好吧"] },
    ]);
    const { task } = makeTask(model, workspace);

    const events = await collect(
      task.sendMessage({ text: "试试神秘工具", profile })
    );

    const resultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result"
    );
    expect(resultEvent?.call.isError).toBe(true);
    expect(resultEvent?.call.output).toContain("no_such_tool");
    expect(events.at(-1)?.type).toBe("assistant-done");
  });

  it("不带 tools 的任务保持 02 的纯对话行为（向后兼容）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord(workspace);
    persistence.insertTask(record);
    const model = scriptedModel([{ kind: "text", deltas: ["纯文本回答"] }]);
    const task = createAgentTask({
      record,
      persistence,
      languageModelFor: () => model,
      now: fakeClock(),
    });

    const events = await collect(task.sendMessage({ text: "你好", profile }));
    expect(events.map((e) => e.type)).toEqual([
      "user-message",
      "assistant-start",
      "assistant-delta",
      "assistant-done",
    ]);
  });

  it("web_search 注册与调用链路（工单 10）：模型搜索 → 结果回填下一轮 prompt", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const queries: string[] = [];
    const source: SearchSource = {
      async search(query) {
        queries.push(query);
        return [
          {
            title: "Tavily 文档",
            url: "https://docs.tavily.com",
            snippet: "Search API for AI agents.",
          },
        ];
      },
    };
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "w1",
            toolName: "web_search",
            input: { query: "tavily api" },
          },
        ],
      },
      { kind: "text", deltas: ["查到了，Tavily 是给 agent 用的搜索 API"] },
    ]);
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord(workspace);
    persistence.insertTask(record);
    const task = createAgentTask({
      record,
      persistence,
      history: persistence.listMessages(record.id),
      languageModelFor: () => model,
      tools: createBuiltinTools({ webSearch: { searchSource: () => source } }),
      now: fakeClock(),
    });

    const events = await collect(
      task.sendMessage({ text: "查一下 tavily", profile })
    );

    // 搜索源被真实调用，结果以标题/URL/摘要回填模型上下文
    expect(queries).toEqual(["tavily api"]);
    const secondPrompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
    expect(secondPrompt).toContain("Tavily 文档");
    expect(secondPrompt).toContain("https://docs.tavily.com");
    expect(secondPrompt).toContain("Search API for AI agents.");

    const resultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result"
    );
    expect(resultEvent?.call.toolName).toBe("web_search");
    expect(resultEvent?.call.isError).toBe(false);
    expect(events.at(-1)?.type).toBe("assistant-done");
  });

  it("web_search 未配置搜索源：工具返回中文错误回填模型，任务继续不崩（工单 10）", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          { toolCallId: "w1", toolName: "web_search", input: { query: "x" } },
        ],
      },
      { kind: "text", deltas: ["没配搜索 key，我换个思路"] },
    ]);
    const persistence = createSqliteTaskStore(":memory:");
    const record = taskRecord(workspace);
    persistence.insertTask(record);
    const task = createAgentTask({
      record,
      persistence,
      history: persistence.listMessages(record.id),
      languageModelFor: () => model,
      tools: createBuiltinTools({ webSearch: { searchSource: () => null } }),
      now: fakeClock(),
    });

    const events = await collect(
      task.sendMessage({ text: "搜个东西", profile })
    );

    const resultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result"
    );
    expect(resultEvent?.call.isError).toBe(true);
    expect(resultEvent?.call.output).toContain("未配置搜索源");
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
      "未配置搜索源"
    );
    expect(events.at(-1)?.type).toBe("assistant-done");
  });

  it("工具执行中点停止（AbortSignal）：子进程被杀，结果标记为用户中断，本轮终止后可继续发消息", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "c1",
            toolName: "run_terminal_command",
            input: { command: "echo started; sleep 30", timeoutMs: 120_000 },
          },
        ],
      },
      { kind: "text", deltas: ["（不应被请求）"] },
    ]);
    // ask 档：echo 长命令也弹审批（本用例以批准点为 abort 计时锚点，见下）
    const askRecord = taskRecord(workspace);
    askRecord.approvalMode = "ask";
    const { task, persistence } = makeTask(model, workspace, askRecord);

    const controller = new AbortController();
    const events: TaskEvent[] = [];
    const startedAt = Date.now();
    // 批准后 1000ms 点停止：此时长命令已在执行中（echo started 已产出、sleep 30 进行中）。
    // 不能在收到 tool-call 事件后立刻 abort——生成器在 yield 处暂停，工具尚未启动；
    // 也不能从 sendMessage 起算固定延时——满载并发下 interaction-request 迟到，
    // abort 落在等待审批期（2026-11-11 全量并发 flaky 实证）。
    // 从批准点起算，abort 必落执行中（子进程被杀）。
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    for await (const event of task.sendMessage({
      text: "跑个长命令",
      profile,
      signal: controller.signal,
    })) {
      events.push(event);
      if (event.type === "interaction-request") {
        task.respondApproval(event.interaction.request.id, "approve");
        stopTimer = setTimeout(() => controller.abort(), 1000);
      }
    }
    clearTimeout(stopTimer);
    const elapsed = Date.now() - startedAt;

    // 结果事件标记用户中断（而非超时），进程树已被杀（不会等满 30 秒）
    const resultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result"
    );
    expect(resultEvent?.call.isError).toBe(true);
    expect(resultEvent?.call.output).toContain("started");
    expect(resultEvent?.call.output).toContain("已被用户中断");
    expect(resultEvent?.call.output).not.toContain("超时");
    expect(elapsed).toBeLessThan(15_000);

    // 本轮终止：assistant-aborted 收尾，状态回 idle
    expect(events.at(-1)?.type).toBe("assistant-aborted");
    expect(persistence.listTasks().at(0)?.status).toBe("idle");

    // 中断的工具调用记录落库（含用户中断标记）
    const stored = persistence.listToolCalls("task-1");
    expect(stored).toHaveLength(1);
    expect(stored[0]?.isError).toBe(true);
    expect(stored[0]?.output).toContain("已被用户中断");

    // 中断后可继续发新消息，上下文包含中断前的历史
    const second = await collect(
      task.sendMessage({ text: "刚才怎样", profile })
    );
    expect(second.at(-1)?.type).toBe("assistant-done");
    const secondPrompt = JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
    expect(secondPrompt).toContain("跑个长命令");
    expect(secondPrompt).toContain("刚才怎样");
  }, 60_000);

  it("tool-call 事件与执行之间点停止：工具不再启动，结果标记未执行", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codexlike-ws-"));
    const model = scriptedModel([
      {
        kind: "tool",
        calls: [
          {
            toolCallId: "c1",
            toolName: "run_terminal_command",
            // 若仍被执行会留下痕迹文件，用于断言「未执行」
            input: { command: "echo leaked > interrupted-marker.txt" },
          },
        ],
      },
      { kind: "text", deltas: ["（不应被请求）"] },
    ]);
    const { task, persistence } = makeTask(model, workspace);

    const controller = new AbortController();
    const events: TaskEvent[] = [];
    for await (const event of task.sendMessage({
      text: "写个文件",
      profile,
      signal: controller.signal,
    })) {
      events.push(event);
      if (event.type === "tool-call") {
        // 生成器在 yield 处暂停：此刻 abort，工具尚未启动
        controller.abort();
      }
    }

    const resultEvent = events.find(
      (e): e is Extract<TaskEvent, { type: "tool-result" }> =>
        e.type === "tool-result"
    );
    expect(resultEvent?.call.isError).toBe(true);
    expect(resultEvent?.call.output).toContain("已被用户中断");
    expect(events.at(-1)?.type).toBe("assistant-aborted");

    // 工具确实未执行（无痕迹文件），记录落库
    expect(existsSync(join(workspace, "interrupted-marker.txt"))).toBe(false);
    expect(persistence.listToolCalls("task-1")[0]?.output).toContain(
      "已被用户中断"
    );
  });
});

it("计划模式拒绝工作计划并持久保存用户和助手的模式", async () => {
  const model = scriptedModel([
    {
      kind: "tool",
      calls: [
        {
          toolCallId: "plan",
          toolName: "update_plan",
          input: { steps: [{ content: "实施", status: "in_progress" }] },
        },
      ],
    },
    { kind: "text", deltas: ["拟议方案"] },
  ]);
  const { task, persistence } = makeTask(model, process.cwd());
  const events = await collect(
    task.sendMessage({ text: "立即实施", profile, collaborationMode: "plan" })
  );
  const result = events.find((event) => event.type === "tool-result");
  expect(result).toMatchObject({
    call: { isError: true, output: expect.stringContaining("计划模式") },
    executed: false,
  });
  expect(
    persistence
      .listMessages(task.record.id)
      .map((message) => message.collaborationMode)
  ).toEqual(["plan", "plan"]);
  expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).toContain(
    "proposed_plan"
  );
});

it("refreshes available tools before each model request within one main message", async () => {
  let switched = false;
  const model = scriptedModel([
    {
      kind: "tool",
      calls: [{ toolCallId: "switch", toolName: "old_tool", input: {} }],
    },
    {
      kind: "tool",
      calls: [{ toolCallId: "new", toolName: "new_tool", input: {} }],
    },
    { kind: "text", deltas: ["done"] },
  ]);
  const persistence = createSqliteTaskStore(":memory:");
  const record = taskRecord(process.cwd());
  persistence.insertTask(record);
  const task = createAgentTask({
    record,
    persistence,
    languageModelFor: () => model,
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
  });
  try {
    await collect(task.sendMessage({ text: "switch tools", profile }));
    expect(model.doStreamCalls[1]!.tools?.map((tool) => tool.name)).toContain(
      "new_tool"
    );
    expect(
      model.doStreamCalls[1]!.tools?.map((tool) => tool.name)
    ).not.toContain("old_tool");
    expect(
      persistence
        .listToolCalls(record.id)
        .find((call) => call.toolName === "new_tool")?.isError
    ).toBe(false);
  } finally {
    persistence.close();
  }
});
