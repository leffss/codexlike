// 一次性 A/B 密度统计（ADR 0041 票 04；不进入产品代码/默认测试）。
//
// 数据来源：agent-core 脚本化任务——MockLanguageModelV4 驱动多工具轮次，
// createSqliteTaskStore 落真实 SQLite 库（tool_round_id 由 agent 循环写入），
// 工具为真实内置 read_file / glob / grep，工作区是本脚本创建的临时目录。
//
// 统计口径（与 notes.md 基线一致）：initialTranscript → groupTurns，按轮
// 计「过程行数」——一个组（group）算 1 行，不数组内卡片；思考/正文/失败卡/
// 锚点各算 1 行。
//   旧：把 toolRoundId 视为缺失（旧任务形态）→ groupConsecutiveTools
//       （同名相邻，含失败卡）→ foldTerminalReads。
//       如果不剥 id，现行 groupConsecutiveTools 会把有 id 卡全部留在单卡，
//       旧规则会退化成「逐卡计数」，与基线 502 口径不一致。
//   新：groupConsecutiveTools（只保留无 id 卡）→ foldTerminalReads →
//       groupToolRounds（同轮成功卡成组，失败/计划/锚点/其他段断组）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createAgentTask } from "../../packages/agent-core/src/task/agent-task";
import { createSqliteTaskStore } from "../../packages/agent-core/src/task/persistence";
import { createBuiltinTools } from "../../packages/agent-core/src/tools/builtin";
import { initialTranscript } from "../../packages/ui/src/lib/task-view";
import {
  foldTerminalReads,
  groupConsecutiveTools,
  groupToolRounds,
  groupTurns,
} from "../../packages/ui/src/lib/turn-view";

const here = dirname(fileURLToPath(import.meta.url));

const profile = {
  id: "profile-density",
  name: "Density Mock",
  baseURL: "http://127.0.0.1:9/v1",
  apiKey: "sk-density",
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

/** 一批工具调用（同一模型响应 = 同一工具轮次） */
function toolCallRound(calls) {
  return {
    stream: new ReadableStream({
      start(controller) {
        calls.forEach(([toolName, input], index) => {
          controller.enqueue({
            type: "tool-call",
            toolCallId: `density-call-${index}`,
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
function textRound(text) {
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

function taskRecord(id, workspacePath) {
  return {
    id,
    title: id,
    workspacePath,
    providerProfileId: null,
    model: null,
    status: "idle",
    workspaceMode: "local",
    projectId: null,
    workspaceOriginPath: null,
    approvalMode: "assist",
    archivedAt: null,
    createdAt: "2026-12-05T08:00:00.000Z",
    updatedAt: "2026-12-05T08:00:00.000Z",
  };
}

/** 混合工具轮次：交替类型让旧「同类相邻」规则失去合并机会（真实调研形态） */
function mixedRound(size = 5) {
  const calls = [];
  const tools = ["read_file", "glob", "grep"];
  for (let i = 0; i < size; i++) {
    const tool = tools[i % tools.length];
    if (tool === "read_file") {
      calls.push(["read_file", { path: `filler-${i % 6}.txt` }]);
    } else if (tool === "glob") {
      calls.push(["glob", { pattern: i % 2 === 0 ? "*.txt" : "*.md" }]);
    } else {
      calls.push(["grep", { pattern: i % 2 === 0 ? "needle" : "haystack" }]);
    }
  }
  return calls;
}

function sameNameRound(size = 3) {
  return Array.from({ length: size }, (_, i) => [
    "read_file",
    { path: `filler-${i}.txt` },
  ]);
}

/**
 * 每轮 4 个工具轮次：交替型 5/6/3 调用 + 同类型对照；
 * 第 4 个任务掺入一次失败卡（旧规则会把它并进同名组，新规则析出单列）。
 */
function turnRounds() {
  return [
    mixedRound(5),
    [
      ["read_file", { path: "filler-0.txt" }],
      ["read_file", { path: "filler-1.txt" }],
      ["glob", { pattern: "*.txt" }],
      ["glob", { pattern: "*.md" }],
    ],
    mixedRound(6),
    sameNameRound(3),
  ];
}

function failureTurnRounds() {
  return [
    mixedRound(5),
    [
      ["read_file", { path: "filler-0.txt" }],
      ["glob", { pattern: "*.txt" }],
      ["read_file", { path: "density-missing.txt" }],
      ["read_file", { path: "filler-1.txt" }],
      ["grep", { pattern: "needle" }],
    ],
    mixedRound(6),
    sameNameRound(3),
  ];
}

/** 旧规则口径：toolRoundId 视为缺失（旧任务形态） */
function stripToolRoundIds(segments) {
  return segments.map((segment) => {
    if (segment.kind !== "tool-call") return segment;
    const { toolRoundId: _ignored, ...rest } = segment;
    return rest;
  });
}

function oldRows(segments) {
  return foldTerminalReads(groupConsecutiveTools(stripToolRoundIds(segments)))
    .length;
}

function newRows(segments) {
  return groupToolRounds(
    foldTerminalReads(groupConsecutiveTools(segments)),
    segments
  ).length;
}

function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(0, Math.ceil(ratio * sorted.length) - 1);
  return sorted[rank];
}

function summarize(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    mean: Number(mean.toFixed(2)),
    p50: percentile(values, 0.5),
    p90: percentile(values, 0.9),
    max: Math.max(...values),
  };
}

/** messages + tool_calls 按 createdAt 稳定合并（本脚本任务无问答/子代理/目标行） */
function transcriptItems(persistence, taskId) {
  const items = [
    ...persistence
      .listMessages(taskId)
      .map((message) => ({ kind: "message", message })),
    ...persistence
      .listToolCalls(taskId)
      .map((call) => ({ kind: "tool-call", call })),
  ];
  const at = (item) =>
    item.kind === "message" ? item.message.createdAt : item.call.createdAt;
  return items.sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
}

/** sendMessage 是 AsyncIterable：必须消费完才会推进执行与落库 */
async function collect(iterable) {
  const events = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

describe("工具调用按轮聚合 A/B 密度（ADR 0041 票 04）", () => {
  it("5 个脚本化多步任务、15 轮：旧同类相邻 vs 新按轮聚合", async () => {
    const root = mkdtempSync(join(tmpdir(), "tool-round-density-"));
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    for (let i = 0; i < 12; i++) {
      writeFileSync(
        join(workspace, `filler-${i}.txt`),
        `needle 编号 ${i}\nhaystack 行 ${i}\n`.repeat(3)
      );
    }

    const plans = [
      { name: "多步调研 A", rounds: turnRounds() },
      { name: "多步调研 B", rounds: turnRounds() },
      { name: "混合工具巡检", rounds: turnRounds() },
      { name: "失败重试", rounds: failureTurnRounds() },
      { name: "收尾核对", rounds: turnRounds() },
    ];

    const tasks = [];
    const perTurn = [];
    const allCalls = [];
    const allToolRoundIds = new Set();

    for (const [taskIndex, plan] of plans.entries()) {
      const taskId = `density-task-${taskIndex + 1}`;
      const dbPath = join(root, `${taskId}.db`);
      const persistence = createSqliteTaskStore(dbPath);
      persistence.insertTask(taskRecord(taskId, workspace));
      // 3 轮（3 条用户消息）：每轮 4 个工具轮次 + 1 次最终文本。
      // 计数器按「回合内第几次模型调用」推进，最终文本后归零——
      // 每条用户消息都重放同一套多步工具轮次。
      let turnCall = 0;
      const model = new MockLanguageModelV4({
        doStream: async () => {
          const next = plan.rounds[turnCall];
          turnCall += 1;
          if (next === undefined) {
            turnCall = 0;
            return textRound("密度统计收尾");
          }
          return toolCallRound(next);
        },
      });
      const task = createAgentTask({
        record: taskRecord(taskId, workspace),
        persistence,
        history: persistence.listMessages(taskId),
        languageModelFor: () => model,
        tools: createBuiltinTools(),
      });

      for (let turnIndex = 0; turnIndex < 3; turnIndex++) {
        await collect(
          task.sendMessage({
            text: `${plan.name} 第 ${turnIndex + 1} 轮`,
            profile,
          })
        );
      }

      const storedCalls = persistence.listToolCalls(taskId);
      allCalls.push(...storedCalls);
      for (const stored of storedCalls) {
        if (stored.toolRoundId !== undefined) {
          allToolRoundIds.add(stored.toolRoundId);
        }
      }

      const segments = initialTranscript(transcriptItems(persistence, taskId));
      const turns = groupTurns(segments);
      expect(turns.length).toBe(3);
      for (const turn of turns) {
        perTurn.push({
          task: plan.name,
          turnId: turn.turnId,
          toolCalls: turn.segments.filter(
            (segment) => segment.kind === "tool-call"
          ).length,
          oldRows: oldRows(turn.segments),
          newRows: newRows(turn.segments),
        });
      }
      tasks.push({
        name: plan.name,
        id: taskId,
        turns: turns.length,
        toolCalls: storedCalls.length,
        toolRounds: new Set(
          storedCalls.map((stored) => stored.toolRoundId).filter(Boolean)
        ).size,
      });
      persistence.close();
    }

    const oldValues = perTurn.map((turn) => turn.oldRows);
    const newValues = perTurn.map((turn) => turn.newRows);
    const oldTotal = oldValues.reduce((sum, value) => sum + value, 0);
    const newTotal = newValues.reduce((sum, value) => sum + value, 0);
    const reductionPct = Number(
      (((oldTotal - newTotal) / oldTotal) * 100).toFixed(1)
    );

    const report = {
      generatedAt: new Date().toISOString(),
      source:
        "agent-core 脚本化任务：MockLanguageModelV4 多工具轮次 + createSqliteTaskStore 真实落库，内置 read_file/glob/grep 于临时工作区执行",
      tasks,
      turns: perTurn,
      totals: {
        tasks: tasks.length,
        turns: perTurn.length,
        toolCalls: allCalls.length,
        toolRounds: allToolRoundIds.size,
        oldRows: oldTotal,
        newRows: newTotal,
        reductionPct,
      },
      old: summarize(oldValues),
      new: summarize(newValues),
    };
    writeFileSync(
      join(here, "density-results.json"),
      `${JSON.stringify(report, null, 2)}\n`
    );
    console.log(JSON.stringify(report.totals, null, 2));
    console.log(
      `[density] old=${JSON.stringify(report.old)} new=${JSON.stringify(report.new)}`
    );

    // 新跑数据必须全部带 toolRoundId（旧数据无法参与按轮聚合）
    expect(allCalls.length).toBeGreaterThan(0);
    expect(allCalls.every((stored) => stored.toolRoundId !== undefined)).toBe(
      true
    );
    expect(reductionPct).toBeGreaterThanOrEqual(60);
    rmSync(root, { recursive: true, force: true });
  });
});
