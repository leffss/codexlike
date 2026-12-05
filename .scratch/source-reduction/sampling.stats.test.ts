// 一次性脚本化 A/B 抽样（ADR 0042 票 05；不进入产品代码/默认测试）。
//
// 这是**脚本化机制验证**，不是真实模型行为：MockLanguageModelV4 按固定脚本
// 发起工具调用，终端输出由 fake PtyPort 按真实定时器注入。目的只是确认
// 「旧策略等价（output 模式反复读）→ 新策略（idle 一次）」能减少
// terminal_read 次数，并产出可复核的原始数字；真实任务降幅需人工抽样
// （见 acceptance.md）。
//
// 组合栈：真实 createAgentTask + 真实 createSqliteTaskStore + 真实
// createBuiltinTools/createTerminalSessionTools + 真实 TerminalSessionManager
// + fake PtyPort。统计口径：落库 SQLite 的 tool_calls 行数。
//
// 运行（仓库根）：
//   pnpm --filter @codexlike/agent-core exec vitest run \
//     --config ../../.scratch/source-reduction/sampling.config.mjs
// 默认只打印摘要、不写文件；需要重新生成受版本控制的 sampling-results.json 时
// 加环境变量 SR_WRITE_SAMPLING=1（generatedAt/durationMs 每次运行都会变，
// 默认写文件会持续弄脏工作区）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createAgentTask } from "../../packages/agent-core/src/task/agent-task";
import { createSqliteTaskStore } from "../../packages/agent-core/src/task/persistence";
import { createBuiltinTools } from "../../packages/agent-core/src/tools/builtin";
import { createTerminalSessionManager } from "../../packages/agent-core/src/terminal/manager";
import type {
  PtyExitEvent,
  PtyPort,
  PtyProcess,
  PtySize,
  PtySpawnRequest,
} from "../../packages/agent-core/src/terminal/pty-port";

const here = dirname(fileURLToPath(import.meta.url));

const profile = {
  id: "profile-sampling",
  name: "Sampling Mock",
  baseURL: "http://127.0.0.1:9/v1",
  apiKey: "sk-sampling",
  models: ["mock-model"],
};

function usage(input = 1, output = 2) {
  return {
    inputTokens: {
      total: input,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: output, text: undefined, reasoning: undefined },
  };
}

let callSequence = 0;

/** 一批工具调用（同一模型响应 = 同一工具轮次） */
function toolCallRound(
  calls: [string, Record<string, unknown>][]
): { stream: ReadableStream } {
  return {
    stream: new ReadableStream({
      start(controller) {
        calls.forEach(([toolName, input]) => {
          callSequence += 1;
          controller.enqueue({
            type: "tool-call",
            toolCallId: `sampling-call-${callSequence}`,
            toolName,
            input: JSON.stringify(input),
          });
        });
        controller.enqueue({
          type: "finish",
          usage: usage(),
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
        });
        controller.close();
      },
    }),
  };
}

/** 最终文本轮（ai v7：text-start/delta/end 包裹） */
function textRound(text: string): { stream: ReadableStream } {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "text-start", id: "text-1" });
        controller.enqueue({ type: "text-delta", id: "text-1", delta: text });
        controller.enqueue({ type: "text-end", id: "text-1" });
        controller.enqueue({
          type: "finish",
          usage: usage(),
          finishReason: { unified: "stop", raw: "stop" },
        });
        controller.close();
      },
    }),
  };
}

/** 一次 PTY 进程实例的 fake：按脚本定时注入输出（复刻产品测试） */
class FakePtyProcess implements PtyProcess {
  readonly pid: number | undefined;
  private dataListeners = new Set<(data: string) => void>();
  private exitListeners = new Set<(event: PtyExitEvent) => void>();
  killed = false;

  constructor(readonly request: PtySpawnRequest, pid: number) {
    this.pid = pid;
  }

  write(_data: string): void {}
  resize(_size: PtySize): void {}
  kill(): void {
    this.killed = true;
  }
  onData(listener: (data: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }
  onExit(listener: (event: PtyExitEvent) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }
  emitData(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }
}

interface Emission {
  /** 相对 spawn 的毫秒数 */
  atMs: number;
  data: string;
}

/** PtyPort 的 fake：spawn 后按 emission 脚本用真实定时器注入输出 */
class ScriptedPtyPort implements PtyPort {
  spawned: FakePtyProcess[] = [];
  private nextPid = 2000;

  constructor(private readonly emissions: Emission[]) {}

  spawn(request: PtySpawnRequest): PtyProcess {
    const process = new FakePtyProcess(request, this.nextPid++);
    this.spawned.push(process);
    for (const emission of this.emissions) {
      setTimeout(() => process.emitData(emission.data), emission.atMs);
    }
    return process;
  }
}

function taskRecord(id: string, workspacePath: string) {
  return {
    id,
    title: id,
    workspacePath,
    providerProfileId: null,
    model: null,
    status: "idle" as const,
    workspaceMode: "local" as const,
    projectId: null,
    workspaceOriginPath: null,
    approvalMode: "full-access" as const,
    archivedAt: null,
    createdAt: "2026-12-05T10:00:00.000Z",
    updatedAt: "2026-12-05T10:00:00.000Z",
  };
}

/** sendMessage 是 AsyncIterable：必须消费完才会推进执行与落库 */
async function collect(iterable: AsyncIterable<unknown>) {
  const events: unknown[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

interface CommandShape {
  shape: "build" | "test" | "dev-server";
  command: string;
  emissions: Emission[];
  /** 旧策略等价：output 模式每次新输出一读，末尾空读确认；共读几次 */
  oldReads: number;
  /** 新策略路由：长命令 idle 一次；交互/常驻服务 output 一次 */
  newRead: { kind: "idle" } | { kind: "output" };
}

/**
 * 三种命令形态（与票面一致）：
 * - build：约 1.5 秒周期性输出后安静；
 * - test：分段 burst（三段）后安静；
 * - dev server：首段输出后长时间安静（新策略按 ADR 0042 路由走 output）。
 */
const SHAPES: CommandShape[] = [
  {
    shape: "build",
    command: "pnpm build",
    emissions: [
      { atMs: 100, data: "> tsc -p tsconfig.build.json\n" },
      { atMs: 350, data: "src/a.ts -> dist/a.js\n" },
      { atMs: 600, data: "src/b.ts -> dist/b.js\n" },
      { atMs: 850, data: "src/c.ts -> dist/c.js\n" },
      { atMs: 1100, data: "src/d.ts -> dist/d.js\n" },
      { atMs: 1350, data: "Build complete\n" },
    ],
    oldReads: 7,
    newRead: { kind: "idle" },
  },
  {
    shape: "test",
    command: "pnpm test",
    emissions: [
      { atMs: 100, data: " RUN  v5.1.0\n" },
      { atMs: 600, data: " ✓ tests/a.test.ts (12 tests)\n" },
      { atMs: 1100, data: " ✓ tests/b.test.ts (8 tests)\n" },
    ],
    oldReads: 4,
    newRead: { kind: "idle" },
  },
  {
    shape: "dev-server",
    command: "pnpm dev",
    emissions: [
      { atMs: 100, data: "  VITE ready\n  Local: http://localhost:3000/\n" },
    ],
    oldReads: 2,
    newRead: { kind: "output" },
  },
];

interface StoredRead {
  index: number;
  args: Record<string, unknown>;
  /** 空读（无新输出 / 等待超时且无数据）——旧策略「直到空读」的终止依据 */
  empty: boolean;
}

function readCallsOf(
  calls: { toolName: string; arguments: string; output: string }[]
): StoredRead[] {
  return calls
    .filter((call) => call.toolName === "terminal_read")
    .map((call, index) => ({
      index,
      args: JSON.parse(call.arguments) as Record<string, unknown>,
      empty: call.output.includes("[暂无新输出"),
    }));
}

/**
 * 跑一个脚本化任务：spawn_terminal → 旧策略反复 output 读 / 新策略单次读
 * → 最终回答。审批 full-access，确保不被审批卡住。
 */
async function runCommandTask(
  root: string,
  shape: CommandShape,
  policy: "old" | "new"
): Promise<{
  shape: CommandShape["shape"];
  policy: "old" | "new";
  sessionId: string;
  terminalReads: number;
  totalToolCalls: number;
  durationMs: number;
  readModes: Record<string, unknown>[];
  emptyReads: number;
  readsWithOutput: number;
  finalText: string;
}> {
  const taskId = `sampling-${shape.shape}-${policy}`;
  const workspace = join(root, `${taskId}-workspace`);
  mkdirSync(workspace, { recursive: true });
  const persistence = createSqliteTaskStore(join(root, `${taskId}.db`));
  const record = taskRecord(taskId, workspace);
  persistence.insertTask(record);

  const sessionId = `session-${shape.shape}-${policy}`;
  const port = new ScriptedPtyPort(shape.emissions);
  const manager = createTerminalSessionManager({
    port,
    generateId: () => sessionId,
  });
  const tools = createBuiltinTools({
    shell: "git-bash",
    terminalSessions: { manager, shell: "git-bash" },
  });

  // 脚本化模型：精确控制每次 terminal_read 的参数与次数
  let round = 0;
  const readRounds = policy === "old" ? shape.oldReads : 1;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      if (round === 0) {
        round += 1;
        return toolCallRound([["spawn_terminal", { command: shape.command }]]);
      }
      if (round <= readRounds) {
        round += 1;
        const args =
          policy === "old"
            ? { sessionId, waitFor: "output", timeoutMs: 500 }
            : shape.newRead.kind === "idle"
              ? { sessionId, wait: true, timeoutMs: 15_000 }
              : { sessionId, waitFor: "output", timeoutMs: 15_000 };
        return toolCallRound([["terminal_read", args]]);
      }
      round += 1;
      return textRound(`${shape.command} 已处理完成`);
    },
  });

  const task = createAgentTask({
    record,
    persistence,
    history: persistence.listMessages(taskId),
    languageModelFor: () => model,
    tools,
    approvalMode: "full-access",
  });

  const startedAt = Date.now();
  await collect(task.sendMessage({ text: `请执行 ${shape.command}`, profile }));
  const durationMs = Date.now() - startedAt;

  const calls = persistence.listToolCalls(taskId);
  const reads = readCallsOf(calls);
  const readModes = reads.map((read) => read.args);
  const emptyReads = reads.filter((read) => read.empty).length;
  const finalMessage = persistence
    .listMessages(taskId)
    .filter((message) => message.role === "assistant")
    .at(-1);
  const finalText =
    typeof finalMessage?.content === "string"
      ? finalMessage.content
      : JSON.stringify(finalMessage?.content ?? "");

  persistence.close();
  return {
    shape: shape.shape,
    policy,
    sessionId,
    terminalReads: readModes.length,
    totalToolCalls: calls.length,
    durationMs,
    readModes,
    emptyReads,
    readsWithOutput: readModes.length - emptyReads,
    finalText,
  };
}

function pct(oldValue: number, newValue: number): number {
  return Number((((oldValue - newValue) / oldValue) * 100).toFixed(1));
}

/**
 * read_file 观察：同一文件同一范围、中间无编辑，读两次。
 * 记录重复读次数与连续投影提示；真实任务 20% 下降是软观察（未执行）。
 */
async function runReadFileObservation(root: string): Promise<{
  path: string;
  readFileCalls: number;
  duplicateReads: number;
  projectionHints: number;
  firstReadLinesShown: string | null;
  note: string;
}> {
  const taskId = "sampling-read-file";
  const workspace = join(root, `${taskId}-workspace`);
  mkdirSync(workspace, { recursive: true });
  const content = Array.from(
    { length: 300 },
    (_, index) => `row ${index + 1} ${"x".repeat(50)}`
  ).join("\n");
  writeFileSync(join(workspace, "big.ts"), `${content}\n`);

  const persistence = createSqliteTaskStore(join(root, `${taskId}.db`));
  const record = taskRecord(taskId, workspace);
  persistence.insertTask(record);

  let round = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      if (round < 2) {
        round += 1;
        return toolCallRound([["read_file", { path: "big.ts" }]]);
      }
      round += 1;
      return textRound("文件已确认");
    },
  });

  const task = createAgentTask({
    record,
    persistence,
    history: persistence.listMessages(taskId),
    languageModelFor: () => model,
    tools: createBuiltinTools(),
    approvalMode: "full-access",
  });
  await collect(task.sendMessage({ text: "请检查 big.ts", profile }));

  const calls = persistence
    .listToolCalls(taskId)
    .filter((call) => call.toolName === "read_file");
  const argumentsList = calls.map((call) => call.arguments);
  const duplicateReads = argumentsList.filter(
    (args, index) => argumentsList.indexOf(args) !== index
  ).length;
  const projectionHints = calls.filter(
    (call) =>
      call.output.includes("续读用 read_file offset=") &&
      call.output.includes("已显示")
  ).length;
  const shown = /已显示 ([\d–]+) 行/.exec(calls[0]?.output ?? "");
  persistence.close();
  return {
    path: "big.ts",
    readFileCalls: calls.length,
    duplicateReads,
    projectionHints,
    firstReadLinesShown: shown === null ? null : shown[1]!,
    note:
      "脚本化观察：同一文件同一范围连续读两次（中间无编辑）；重复读不会被自动拦截。",
  };
}

describe("源头减量脚本化 A/B 抽样（ADR 0042 票 05）", () => {
  it("build / test / dev-server 三种命令形态：旧策略 vs 新策略的 terminal_read 与总调用数", async () => {
    const root = mkdtempSync(join(tmpdir(), "source-reduction-sampling-"));
    try {
      const rows = [];
      for (const shape of SHAPES) {
        for (const policy of ["old", "new"] as const) {
          rows.push(await runCommandTask(root, shape, policy));
        }
      }
      const readFile = await runReadFileObservation(root);

      const oldRows = rows.filter((row) => row.policy === "old");
      const newRows = rows.filter((row) => row.policy === "new");
      const sum = (values: number[]) =>
        values.reduce((total, value) => total + value, 0);
      const oldReads = sum(oldRows.map((row) => row.terminalReads));
      const oldCalls = sum(oldRows.map((row) => row.totalToolCalls));
      const newReads = sum(newRows.map((row) => row.terminalReads));
      const newCalls = sum(newRows.map((row) => row.totalToolCalls));

      const report = {
        generatedAt: new Date().toISOString(),
        kind: "scripted-mechanism-validation",
        disclaimer:
          "脚本化机制验证：MockLanguageModelV4 按固定脚本驱动工具调用，fake PTY 按真实定时器注入输出；不是真实模型行为，不代表真实任务降幅。真实任务抽样本轮未执行。",
        source:
          "createAgentTask + createSqliteTaskStore（真实 SQLite 落库）+ 真实 createBuiltinTools/createTerminalSessionTools + 真实 TerminalSessionManager + fake PtyPort；full-access 审批放行",
        commands: rows.map((row) => ({
          shape: row.shape,
          policy: row.policy,
          terminalReads: row.terminalReads,
          totalToolCalls: row.totalToolCalls,
          durationMs: row.durationMs,
          readsWithOutput: row.readsWithOutput,
          emptyReads: row.emptyReads,
          readModes: row.readModes,
          finalText: row.finalText,
        })),
        summary: {
          old: { terminalReads: oldReads, totalToolCalls: oldCalls },
          new: { terminalReads: newReads, totalToolCalls: newCalls },
          terminalReadsReductionPct: pct(oldReads, newReads),
          totalToolCallsReductionPct: pct(oldCalls, newCalls),
          perCommandNewTerminalReads: Object.fromEntries(
            newRows.map((row) => [row.shape, row.terminalReads])
          ),
          allNewCommandsWithinTwoReads: newRows.every(
            (row) => row.terminalReads <= 2
          ),
        },
        readFile,
      };

      if (process.env.SR_WRITE_SAMPLING === "1") {
        writeFileSync(
          join(here, "sampling-results.json"),
          `${JSON.stringify(report, null, 2)}\n`
        );
        console.log("[sampling] 已重新生成 sampling-results.json");
      } else {
        console.log(
          "[sampling] 默认不写文件；需要重新生成 sampling-results.json 请设 SR_WRITE_SAMPLING=1"
        );
      }
      console.log(JSON.stringify(report.summary, null, 2));
      console.log(`[sampling] readFile=${JSON.stringify(readFile)}`);

      // 旧策略每次 output 增量的读取次数与末尾空读，必须如实落库
      const oldReadsByShape = Object.fromEntries(
        oldRows.map((row) => [row.shape, row.terminalReads])
      );
      expect(oldReadsByShape).toEqual({
        build: 7,
        test: 4,
        "dev-server": 2,
      });
      // 「直到空读」：每个旧策略任务末尾恰有一次空读
      for (const row of oldRows) {
        expect(row.emptyReads).toBe(1);
      }
      // 新策略：三种命令单次 terminal_read（硬指标 ≤2），且不是空读
      for (const row of newRows) {
        expect(row.terminalReads).toBe(1);
        expect(row.terminalReads).toBeLessThanOrEqual(2);
        expect(row.totalToolCalls).toBe(2);
        expect(row.emptyReads).toBe(0);
      }
      // 机制验证的降幅为正且显著（具体数字写入 acceptance.md）
      expect(newCalls).toBeLessThan(oldCalls);
      expect(report.summary.totalToolCallsReductionPct).toBeGreaterThan(0);
      // read_file：两次同参数读取都被记录，重复读不会被自动拦截；
      // 连续投影提示（票 04）出现在两份大结果上
      expect(readFile.readFileCalls).toBe(2);
      expect(readFile.duplicateReads).toBe(1);
      expect(readFile.projectionHints).toBe(2);
      expect(readFile.firstReadLinesShown).not.toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
