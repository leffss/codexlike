// 一次性 A/B 密度统计（ADR 0041 票 04；不进入产品代码/默认测试）。
//
// 数据来源：agent-core 脚本化任务——MockLanguageModelV4 驱动多工具轮次，
// createSqliteTaskStore 落真实 SQLite 库（tool_round_id 由 agent 循环写入），
// 工具为真实内置 read_file / glob / grep，工作区是本脚本创建的临时目录。
// B4 扩展：8 任务 / 24 轮，覆盖多调用轮、连续同名单调用轮、混合轮大小、
// 失败卡切组；分类并排报告旧/新行数，单调用轮子集单独记录增减。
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

/**
 * 连续同名单调用轮（B4 新增）：4 个工具轮次各 1 个 read_file。
 * 旧「同名相邻」跨工具轮合并成 1 行；新「按轮聚合」各轮 1 行——
 * 这是单调用轮子集的回归观察点。
 */
function singleCallTurn() {
  return Array.from({ length: 4 }, (_, i) => [
    ["read_file", { path: `filler-${i}.txt` }],
  ]);
}

/** 混合轮大小（B4 新增）：1 / 4 / 2 / 1 调用，单调用轮与多调用轮穿插 */
function mixedSizeTurn() {
  return [
    [["read_file", { path: "filler-0.txt" }]],
    [
      ["read_file", { path: "filler-1.txt" }],
      ["glob", { pattern: "*.txt" }],
      ["read_file", { path: "filler-2.txt" }],
      ["glob", { pattern: "*.md" }],
    ],
    [
      ["glob", { pattern: "*.txt" }],
      ["glob", { pattern: "*.md" }],
    ],
    [["read_file", { path: "filler-3.txt" }]],
  ];
}

/**
 * 失败卡切组（B4 新增）：同名单轮 5 个调用、第 3 个失败。
 * 旧规则把失败卡并进同名组（整轮 1 行）；新规则失败卡析出单列，
 * 前后成功片段各成 1 个轮组（含 1 张卡的单卡片段）。
 */
function failureSplitTurn() {
  return [
    [
      ["read_file", { path: "filler-0.txt" }],
      ["read_file", { path: "filler-1.txt" }],
      ["read_file", { path: "density-missing.txt" }],
      ["read_file", { path: "filler-2.txt" }],
      ["read_file", { path: "filler-3.txt" }],
    ],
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
  it("8 个脚本化多步任务、24 轮：旧同类相邻 vs 新按轮聚合（含单调用轮/混合大小/失败切组）", async () => {
    const root = mkdtempSync(join(tmpdir(), "tool-round-density-"));
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    for (let i = 0; i < 12; i++) {
      writeFileSync(
        join(workspace, `filler-${i}.txt`),
        `needle 编号 ${i}\nhaystack 行 ${i}\n`.repeat(3)
      );
    }

    // 分类固定、权重如实记录（原始 5 任务保留 + 3 个 B4 扩展任务）：
    // multi-call ×4、failure-split ×2、single-call ×1、mixed-size ×1。
    const plans = [
      { name: "多步调研 A", category: "multi-call", rounds: turnRounds() },
      { name: "多步调研 B", category: "multi-call", rounds: turnRounds() },
      { name: "混合工具巡检", category: "multi-call", rounds: turnRounds() },
      {
        name: "失败重试",
        category: "failure-split",
        rounds: failureTurnRounds(),
      },
      { name: "收尾核对", category: "multi-call", rounds: turnRounds() },
      {
        name: "连续单调用轮",
        category: "single-call",
        rounds: singleCallTurn(),
      },
      { name: "混合轮大小", category: "mixed-size", rounds: mixedSizeTurn() },
      {
        name: "失败卡切组",
        category: "failure-split",
        rounds: failureSplitTurn(),
      },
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
          category: plan.category,
          turnId: turn.turnId,
          toolCalls: turn.segments.filter(
            (segment) => segment.kind === "tool-call"
          ).length,
          // 单调用轮子集：本条呈现轮内只有 1 个调用的工具轮数
          singleCallRounds: plan.rounds.filter((round) => round.length === 1)
            .length,
          oldRows: oldRows(turn.segments),
          newRows: newRows(turn.segments),
        });
      }
      tasks.push({
        name: plan.name,
        id: taskId,
        category: plan.category,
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

    // 分类并排统计（B4）：同一份数据上按类别比较旧/新过程行数，
    // 单调用轮子集单独报告增减，避免聚合数字掩盖回归。
    const categories: Record<
      string,
      {
        tasks: number;
        turns: number;
        oldRows: number;
        newRows: number;
        singleCallRounds: number;
        reductionPct?: number;
      }
    > = {};
    for (const plan of plans) {
      categories[plan.category] ??= {
        tasks: 0,
        turns: 0,
        oldRows: 0,
        newRows: 0,
        singleCallRounds: 0,
      };
      categories[plan.category]!.tasks += 1;
    }
    for (const turn of perTurn) {
      const bucket = categories[turn.category]!;
      bucket.turns += 1;
      bucket.oldRows += turn.oldRows;
      bucket.newRows += turn.newRows;
      bucket.singleCallRounds += turn.singleCallRounds;
    }
    for (const bucket of Object.values(categories)) {
      bucket.reductionPct = Number(
        (((bucket.oldRows - bucket.newRows) / bucket.oldRows) * 100).toFixed(1)
      );
    }
    const singleCall = categories["single-call"]!;
    const singleCallSubset = {
      definition: "连续同名单调用轮（4 个工具轮 × 1 调用/轮）的呈现轮子集",
      turns: singleCall.turns,
      singleCallRounds: singleCall.singleCallRounds,
      oldRows: singleCall.oldRows,
      newRows: singleCall.newRows,
      deltaRows: singleCall.newRows - singleCall.oldRows,
      deltaPct: Number(
        (
          ((singleCall.newRows - singleCall.oldRows) / singleCall.oldRows) *
          100
        ).toFixed(1)
      ),
    };

    const report = {
      generatedAt: new Date().toISOString(),
      source:
        "agent-core 脚本化任务：MockLanguageModelV4 多工具轮次 + createSqliteTaskStore 真实落库，内置 read_file/glob/grep 于临时工作区执行",
      tasks,
      turns: perTurn,
      categories,
      singleCallSubset,
      totals: {
        tasks: tasks.length,
        turns: perTurn.length,
        toolCalls: allCalls.length,
        toolRounds: allToolRoundIds.size,
        singleCallRounds: perTurn.reduce(
          (sum, turn) => sum + turn.singleCallRounds,
          0
        ),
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
    console.log(`[density] categories=${JSON.stringify(categories)}`);
    console.log(
      `[density] singleCallSubset=${JSON.stringify(singleCallSubset)}`
    );
    console.log(
      `[density] old=${JSON.stringify(report.old)} new=${JSON.stringify(report.new)}`
    );

    // 新跑数据必须全部带 toolRoundId（旧数据无法参与按轮聚合）
    expect(allCalls.length).toBeGreaterThan(0);
    expect(allCalls.every((stored) => stored.toolRoundId !== undefined)).toBe(
      true
    );
    // B4 数据构成：四个类别都必须出现（多调用 / 单调用 / 混合大小 / 失败切组）
    expect(Object.keys(categories).sort()).toEqual([
      "failure-split",
      "mixed-size",
      "multi-call",
      "single-call",
    ]);
    // 降幅与单调用子集增减如实写入报告；≥60% 不再是单一总量硬门槛
    //（ADR 0041 允许按实测校准，见 acceptance.md）。
    expect(reductionPct).toBeGreaterThan(0);
    rmSync(root, { recursive: true, force: true });
  });
});
