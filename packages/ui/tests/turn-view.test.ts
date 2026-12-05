import { describe, expect, it } from "vitest";
import type { InteractionRecord } from "@codexlike/agent-core";

import type {
  AssistantSegment,
  ErrorSegment,
  InteractionSegment,
  MessageSegment,
  SubagentSegment,
  ThinkingSegment,
  ToolCallSegment,
  UserSegment,
} from "../src/lib/task-view";
import {
  foldTerminalReads,
  foldTurnThinking,
  formatWorkDuration,
  groupConsecutiveTools,
  groupToolRounds,
  groupTurns,
  isHideableProcessItem,
  summarizeProcessItems,
  type ToolSequenceItem,
} from "../src/lib/turn-view";

/* 段工厂：只填聚合逻辑关心的字段，其余给最小合法值 */

let nextSeq = 0;

function userSeg(id: string, turnId: string, at: number): UserSegment {
  return {
    kind: "user",
    id,
    seq: ++nextSeq,
    turnId,
    responseId: null,
    content: `用户消息 ${id}`,
    at,
  };
}

function textSeg(
  id: string,
  turnId: string,
  at: number,
  extra: Partial<AssistantSegment> = {}
): AssistantSegment {
  return {
    kind: "assistant",
    id,
    seq: ++nextSeq,
    turnId,
    responseId: `resp-${turnId}`,
    content: `正文 ${id}`,
    at,
    ...extra,
  };
}

function thinkSeg(
  id: string,
  turnId: string,
  at: number,
  extra: Partial<ThinkingSegment> = {}
): ThinkingSegment {
  return {
    kind: "thinking",
    id,
    seq: ++nextSeq,
    turnId,
    responseId: `resp-${turnId}`,
    content: `思考 ${id}`,
    at,
    ...extra,
  };
}

function toolSeg(
  id: string,
  turnId: string,
  at: number,
  extra: Partial<ToolCallSegment> = {}
): ToolCallSegment {
  return {
    kind: "tool-call",
    id,
    seq: ++nextSeq,
    turnId,
    responseId: null,
    taskId: "s1",
    toolName: "read_file",
    arguments: '{"path":"a.txt"}',
    output: "输出",
    isError: false,
    running: false,
    at,
    ...extra,
  };
}

function subSeg(
  id: string,
  turnId: string,
  at: number,
  state: SubagentSegment["state"]
): SubagentSegment {
  return {
    kind: "subagent",
    id,
    seq: ++nextSeq,
    turnId,
    responseId: null,
    toolCallId: "",
    task: "任务",
    state,
    startedAt: null,
    endedAt: null,
    report: state === "done" ? "报告" : null,
    ok: state === "done" ? true : null,
    tools: [],
    at,
  };
}

function errorSeg(id: string, turnId: string, at: number): ErrorSegment {
  return {
    kind: "error",
    id,
    seq: ++nextSeq,
    turnId,
    responseId: null,
    content: "模型请求失败",
    at,
  };
}

const approvalRecord: InteractionRecord = {
  request: {
    id: "approval-1",
    taskId: "s1",
    turnId: "u1",
    toolCallId: "ask-1",
    kind: "approval",
    source: { kind: "main" },
    createdAt: "2026-12-05T08:00:00Z",
    toolName: "run_terminal_command",
    command: "pnpm test",
    commandWord: "pnpm",
  },
  status: "pending",
  response: null,
  resolvedAt: null,
  cancelReason: null,
};

function interactionSeg(
  id: string,
  turnId: string,
  at: number
): InteractionSegment {
  return {
    kind: "interaction",
    id,
    seq: ++nextSeq,
    turnId,
    responseId: null,
    interaction: approvalRecord,
    at,
  };
}

/** 轮视图指纹：user / segments 的段 id 序列 + 运行态与最终正文锚点 */
function fingerprint(turn: ReturnType<typeof groupTurns>[number]) {
  return {
    user: turn.user?.id ?? null,
    segments: turn.segments.map((item) => item.id),
    running: turn.running,
    finalAssistantId: turn.finalAssistantId,
  };
}

describe("groupTurns：轮次聚合（ADR 0011 呈现分层、ADR 0015 逐段呈现）", () => {
  it("轮内段保持事件原序平铺，最终正文锚点指向轮内最后一段正文", () => {
    const turns = groupTurns([
      userSeg("u1", "u1", 0),
      thinkSeg("t1", "u1", 1_000),
      textSeg("a1", "u1", 2_000),
      toolSeg("c1", "u1", 3_000),
      thinkSeg("t2", "u1", 4_000),
      textSeg("a2", "u1", 5_000),
      textSeg("a3", "u1", 6_000), // 最终正文（轮内最后一段正文）
    ]);
    expect(turns.map(fingerprint)).toEqual([
      {
        user: "u1",
        segments: ["t1", "a1", "c1", "t2", "a2", "a3"],
        running: false,
        finalAssistantId: "a3",
      },
    ]);
  });

  it("无正文的轮全部段平铺，最终正文锚点为 null", () => {
    const turns = groupTurns([
      userSeg("u1", "u1", 0),
      thinkSeg("t1", "u1", 1_000),
      toolSeg("c1", "u1", 2_000),
    ]);
    expect(turns.map(fingerprint)).toEqual([
      {
        user: "u1",
        segments: ["t1", "c1"],
        running: false,
        finalAssistantId: null,
      },
    ]);
  });

  it("用户消息段不进 segments，作为轮次起点单独呈现", () => {
    const turns = groupTurns([
      userSeg("u1", "u1", 0),
      toolSeg("c1", "u1", 1_000),
      textSeg("a1", "u1", 2_000),
    ]);
    const [turn] = turns;
    expect(turn?.user?.kind).toBe("user");
    expect(turn?.segments.map((item) => item.id)).toEqual(["c1", "a1"]);
    expect(turn?.finalAssistantId).toBe("a1");
  });

  it("运行中判定：流态段 / 运行中工具卡 / 运行中子代理任一成立", () => {
    const streamingText = groupTurns([
      userSeg("u1", "u1", 0),
      textSeg("a1", "u1", 1_000, { streaming: true }),
    ]);
    expect(streamingText[0]?.running).toBe(true);

    const runningTool = groupTurns([
      userSeg("u1", "u1", 0),
      toolSeg("c1", "u1", 1_000, { running: true }),
    ]);
    expect(runningTool[0]?.running).toBe(true);

    const runningSubagent = groupTurns([
      userSeg("u1", "u1", 0),
      subSeg("sub1", "u1", 1_000, "running"),
    ]);
    expect(runningSubagent[0]?.running).toBe(true);
  });

  it("多轮按序聚簇互不影响", () => {
    const turns = groupTurns([
      userSeg("u1", "u1", 0),
      toolSeg("c1", "u1", 1_000),
      textSeg("a1", "u1", 2_000),
      userSeg("u2", "u2", 3_000),
      textSeg("a2", "u2", 4_000),
    ]);
    expect(turns.map((turn) => turn.turnId)).toEqual(["u1", "u2"]);
    expect(turns[0]?.segments.map((item) => item.id)).toEqual(["c1", "a1"]);
    expect(turns[1]?.segments.map((item) => item.id)).toEqual(["a2"]);
    expect(turns[1]?.finalAssistantId).toBe("a2");
  });

  it("兜底轮（无用户段）同样平铺", () => {
    const turns = groupTurns([
      thinkSeg("t1", "fallback", 1_000),
      textSeg("a1", "fallback", 2_000),
    ]);
    expect(turns.map(fingerprint)).toEqual([
      {
        user: null,
        segments: ["t1", "a1"],
        running: false,
        finalAssistantId: "a1",
      },
    ]);
  });

  it("宿主运行态把最后一轮视为运行中（工具间隙无 running 段不闪断）", () => {
    const segments = [
      userSeg("u1", "u1", 0),
      toolSeg("c1", "u1", 1_000), // 已完成，段级无运行标记
    ];
    // 工具回填后、下一段事件前：段级全部静止，但宿主仍执行中
    const turns = groupTurns(segments, { lastTurnRunning: true });
    expect(turns[0]?.running).toBe(true);
    // 宿主静止时回归段级判定
    const idle = groupTurns(segments);
    expect(idle[0]?.running).toBe(false);
  });

  it("空序列返回空数组", () => {
    expect(groupTurns([])).toEqual([]);
    const onlyUser = groupTurns([userSeg("u1", "u1", 0)]);
    expect(onlyUser).toHaveLength(1);
    expect(onlyUser[0]?.segments).toEqual([]);
    expect(onlyUser[0]?.user?.id).toBe("u1");
    expect(onlyUser[0]?.finalAssistantId).toBeNull();
  });
});

describe("formatWorkDuration：底部运行行工时文案（秒四舍五入）", () => {
  it("秒级与分级工时的人可读格式", () => {
    expect(formatWorkDuration(400)).toBe("0 秒");
    expect(formatWorkDuration(3_400)).toBe("3 秒");
    expect(formatWorkDuration(80_000)).toBe("1 分 20 秒");
    expect(formatWorkDuration(120_000)).toBe("2 分");
  });
});

describe("groupConsecutiveTools：连续同类工具统计分组（spec 用户故事 29）", () => {
  it("连续同类已完成的工具卡合并为统计组", () => {
    const items = groupConsecutiveTools([
      toolSeg("c1", "u1", 0),
      toolSeg("c2", "u1", 1, { toolName: "read_file" }),
      toolSeg("c3", "u1", 2, { toolName: "read_file" }),
    ]);
    expect(items).toEqual([
      {
        kind: "group",
        toolName: "read_file",
        segments: expect.any(Array),
        hasError: false,
      },
    ]);
    const group = items[0];
    if (group?.kind === "group") {
      expect(group.segments.map((seg) => seg.id)).toEqual(["c1", "c2", "c3"]);
    }
  });

  it("运行中的工具卡不参与分组（实时可见）", () => {
    const items = groupConsecutiveTools([
      toolSeg("c1", "u1", 0),
      toolSeg("c2", "u1", 1),
      toolSeg("c3", "u1", 2, { running: true, toolName: "read_file" }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["group", "single"]);
  });

  it("不同类工具不相邻合并，单张卡不成组", () => {
    const items = groupConsecutiveTools([
      toolSeg("c1", "u1", 0, { toolName: "read_file" }),
      toolSeg("c2", "u1", 1, { toolName: "grep" }),
      toolSeg("c3", "u1", 2, { toolName: "read_file" }),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "single",
      "single",
      "single",
    ]);
  });

  it("非工具段打断连续性（透传且两侧工具卡不合并）", () => {
    const items = groupConsecutiveTools([
      toolSeg("c1", "u1", 0),
      thinkSeg("t1", "u1", 1),
      toolSeg("c2", "u1", 2),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "single",
      "passthrough",
      "single",
    ]);
  });

  it("非工具过程段原样透传（不丢段：思考/中间正文夹在工具卡之间保持时序）", () => {
    const items = groupConsecutiveTools([
      thinkSeg("t1", "u1", 0),
      toolSeg("c1", "u1", 1),
      textSeg("a1", "u1", 2),
      toolSeg("c2", "u1", 3),
      toolSeg("c3", "u1", 4),
    ]);
    expect(items).toEqual([
      { kind: "passthrough", segment: expect.objectContaining({ id: "t1" }) },
      { kind: "single", segment: expect.objectContaining({ id: "c1" }) },
      { kind: "passthrough", segment: expect.objectContaining({ id: "a1" }) },
      {
        kind: "group",
        toolName: "read_file",
        segments: [
          expect.objectContaining({ id: "c2" }),
          expect.objectContaining({ id: "c3" }),
        ],
        hasError: false,
      },
    ]);
  });

  it("组头可判失败：组内含失败卡时带失败标记", () => {
    const items = groupConsecutiveTools([
      toolSeg("c1", "u1", 0),
      toolSeg("c2", "u1", 1, { isError: true }),
    ]);
    const group = items[0];
    expect(group?.kind).toBe("group");
    if (group?.kind === "group") {
      expect(group.hasError).toBe(true);
    }
  });

  it("错误段透传且打断连续性（用户可见节点按时序原位显示）", () => {
    const items = groupConsecutiveTools([
      toolSeg("c1", "u1", 0),
      errorSeg("e1", "u1", 1),
      toolSeg("c2", "u1", 2),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "single",
      "passthrough",
      "single",
    ]);
  });
});

describe("groupToolRounds：工具轮次成组（ADR 0041 票 02）", () => {
  /** 与 MessageStream 相同的呈现管线：同类相邻 → read 锚点 → 按轮成组 */
  function pipeline(segments: MessageSegment[]): ToolSequenceItem[] {
    return groupToolRounds(
      foldTerminalReads(groupConsecutiveTools(segments)),
      segments
    );
  }

  it("同一轮次的已完成卡收成一个轮组，跨轮不合并，单调用轮保持单卡", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1" }),
      toolSeg("c3", "u1", 2, { toolRoundId: "r2" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual(["round-group", "single"]);
    const group = items[0];
    if (group?.kind !== "round-group") throw new Error("应为轮组");
    expect(group.segments.map((segment) => segment.id)).toEqual(["c1", "c2"]);
    expect(group.toolRound).toEqual({ id: "r1", number: 1 });
    // 轮组是判别形态：不携带旧同类组的 toolName / hasError 字段
    expect("toolName" in group).toBe(false);
    expect("hasError" in group).toBe(false);
    expect(items[1]).toMatchObject({
      kind: "single",
      segment: { id: "c3", toolRoundId: "r2" },
    });
  });

  it("同一轮次只要还有运行中的卡，整轮逐卡显示；全部结束后成组", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1", running: true }),
    ];
    expect(pipeline(segments).map((item) => item.kind)).toEqual([
      "single",
      "single",
    ]);
    // 最后一张卡结束：下一帧整轮自动成组
    const completed = segments.map((segment) =>
      segment.kind === "tool-call" ? { ...segment, running: false } : segment
    );
    const items = pipeline(completed);
    expect(items.map((item) => item.kind)).toEqual(["round-group"]);
    const group = items[0];
    if (group?.kind !== "round-group") throw new Error("应为轮组");
    expect(group.segments.map((segment) => segment.id)).toEqual(["c1", "c2"]);
  });

  it("旧数据回退同类相邻分组；空 id 卡与有 id 卡互为边界、不合并", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1),
      toolSeg("c3", "u1", 2),
      toolSeg("c4", "u1", 3, { toolRoundId: "r1" }),
      toolSeg("c5", "u1", 4, { toolRoundId: "" }),
      toolSeg("c6", "u1", 5, { toolRoundId: "" }),
    ];
    const items = pipeline(segments);
    // 同一多调用轮（r1）被旧卡切成单卡片段：两段各带轮组头（1 个调用）
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "group",
      "round-group",
      "group",
    ]);
    // 旧数据的同类相邻组不带轮次字段，组头仍按工具名 × 计数呈现
    const legacy = items[1];
    if (legacy?.kind !== "group") throw new Error("应为旧同类组");
    expect(legacy.segments.map((segment) => segment.id)).toEqual(["c2", "c3"]);
    expect(legacy.toolName).toBe("read_file");
    expect("toolRound" in legacy).toBe(false);
    // 同一轮次被旧卡隔断：两段各自不足 2 张，不回头合并；仍是多调用轮片段
    expect(items[0]).toMatchObject({ kind: "round-group" });
    expect(items[2]).toMatchObject({ kind: "round-group" });
    // 空串 id 按缺失处理，与旧数据同样走同类相邻分组
    const emptyId = items[3];
    if (emptyId?.kind !== "group") throw new Error("应为旧同类组");
    expect(emptyId.segments.map((segment) => segment.id)).toEqual(["c5", "c6"]);
  });

  it("只含 spawn_subagent 的轮次也占号：子代理段携带的 toolRoundId 参与编号", () => {
    const spawn = { ...subSeg("sub-1", "u1", 0, "done"), toolRoundId: "r0" };
    const segments = [
      spawn,
      toolSeg("c1", "u1", 1, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 2, { toolRoundId: "r1" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "passthrough",
      "round-group",
    ]);
    const group = items[1];
    if (group?.kind !== "round-group") throw new Error("应为轮组");
    // 只含委派的轮次（r0）占第 1 号，后续工具轮组是第 2 轮
    expect(group.toolRound.number).toBe(2);
  });

  it("轮次序号按原始段中该轮首次出现顺序从 1 编起（单调用轮也占号）", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1" }),
      toolSeg("c3", "u1", 2, { toolRoundId: "r2" }),
      toolSeg("c4", "u1", 3, { toolRoundId: "r3" }),
      toolSeg("c5", "u1", 4, { toolRoundId: "r3" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "single",
      "round-group",
    ]);
    const groupAt = (index: number) => {
      const item = items[index];
      if (item?.kind !== "round-group")
        throw new Error(`第 ${index} 项应为轮组`);
      return item;
    };
    expect(groupAt(0).toolRound.number).toBe(1);
    // 中间的单调用轮（r2）不渲染组头，但仍占用轮次序号
    expect(groupAt(2).toolRound.number).toBe(3);
    expect(groupAt(2).segments.map((segment) => segment.id)).toEqual([
      "c4",
      "c5",
    ]);
  });
});

/** 与 MessageStream 相同的呈现管线：同类相邻 → read 锚点 → 按轮成组 */
function pipeline(segments: MessageSegment[]): ToolSequenceItem[] {
  return groupToolRounds(
    foldTerminalReads(groupConsecutiveTools(segments)),
    segments
  );
}

/** 呈现项按序展开的段 id（断言时序不因成组/析出而重排） */
function flatIds(items: ToolSequenceItem[]): string[] {
  return items.flatMap((item) => {
    if (item.kind === "single") return [item.segment.id];
    if (item.kind === "group" || item.kind === "round-group")
      return item.segments.map((segment) => segment.id);
    if (item.kind === "terminal-read") return item.calls.map((call) => call.id);
    if (item.kind === "thinking-fold")
      return item.segments.map((segment) => segment.id);
    return [item.segment.id];
  });
}

describe("groupToolRounds：失败卡析出（ADR 0041 票 03）", () => {
  it("失败卡单行常驻：同轮成功卡在失败前后各自成组，组头序号重复且时序不变", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1" }),
      toolSeg("c3", "u1", 2, { toolRoundId: "r1", isError: true }),
      toolSeg("c4", "u1", 3, { toolRoundId: "r1" }),
      toolSeg("c5", "u1", 4, { toolRoundId: "r1" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "single",
      "round-group",
    ]);
    const before = items[0];
    const after = items[2];
    if (before?.kind !== "round-group" || after?.kind !== "round-group")
      throw new Error("失败前后应各成一组");
    // 两段都指向同一工具轮次：序号相同
    expect(before.toolRound.number).toBe(1);
    expect(after.toolRound.number).toBe(1);
    expect(before.segments.map((segment) => segment.id)).toEqual(["c1", "c2"]);
    expect(after.segments.map((segment) => segment.id)).toEqual(["c4", "c5"]);
    // 失败卡原时序位置、单行、带失败标记，不被任何组吞掉
    expect(items[1]).toMatchObject({
      kind: "single",
      segment: { id: "c3", isError: true },
    });
    expect(flatIds(items)).toEqual(["c1", "c2", "c3", "c4", "c5"]);
  });

  it("多调用轮被失败卡切出的单卡片段仍渲染轮组头（1 个调用）", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1", isError: true }),
      toolSeg("c3", "u1", 2, { toolRoundId: "r1" }),
    ];
    const items = pipeline(segments);
    // 轮次总调用数 3 > 1：失败前后的成功卡各自是一个单卡片段，仍带轮组头
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "single",
      "round-group",
    ]);
    const before = items[0];
    const after = items[2];
    if (before?.kind !== "round-group" || after?.kind !== "round-group")
      throw new Error("失败前后应各是一个轮组");
    expect(before.toolRound).toEqual({ id: "r1", number: 1 });
    expect(after.toolRound).toEqual({ id: "r1", number: 1 });
    expect(before.segments.map((segment) => segment.id)).toEqual(["c1"]);
    expect(after.segments.map((segment) => segment.id)).toEqual(["c3"]);
    expect(items[1]).toMatchObject({
      kind: "single",
      segment: { id: "c2", isError: true },
    });
    expect(flatIds(items)).toEqual(["c1", "c2", "c3"]);
  });

  it("轮次总调用数 =1 时仍不套组头（单调用轮）", () => {
    const single = pipeline([toolSeg("s1", "u1", 0, { toolRoundId: "r1" })]);
    expect(single.map((item) => item.kind)).toEqual(["single"]);
    // update_plan 不参与按轮分组，也不算作可成组调用：同轮只有一张成功卡时保持单卡
    const withPlan = pipeline([
      toolSeg("s1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("p1", "u1", 1, {
        toolRoundId: "r1",
        toolName: "update_plan",
        arguments: JSON.stringify([{ content: "一步", status: "in_progress" }]),
      }),
    ]);
    expect(withPlan.map((item) => item.kind)).toEqual(["single", "single"]);
  });

  it("只有失败卡的轮次仍占轮次序号，后续轮组序号随之递增", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1", isError: true }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r2" }),
      toolSeg("c3", "u1", 2, { toolRoundId: "r2" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual(["single", "round-group"]);
    expect(items[0]).toMatchObject({
      kind: "single",
      segment: { id: "c1", isError: true },
    });
    const group = items[1];
    if (group?.kind !== "round-group") throw new Error("应为轮组");
    expect(group.toolRound.number).toBe(2);
  });
});

/** read 调用段工厂：arguments 带 sessionId（畸形场景另行覆盖） */
function readSeg(
  id: string,
  turnId: string,
  at: number,
  sessionId: string,
  extra: Partial<ToolCallSegment> = {}
): ToolCallSegment {
  return toolSeg(id, turnId, at, {
    toolName: "terminal_read",
    arguments: JSON.stringify({ sessionId }),
    output: "构建增量",
    ...extra,
  });
}

describe("groupToolRounds：terminal_read 锚点边界（ADR 0033 票 03）", () => {
  it("read 锚点打断同轮工具组：锚点前后成功卡各自成组，锚点自身无轮组头", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1" }),
      readSeg("r1", "u1", 2, "s-a", { toolRoundId: "r1" }),
      toolSeg("c3", "u1", 3, { toolRoundId: "r1" }),
      toolSeg("c4", "u1", 4, { toolRoundId: "r1" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "terminal-read",
      "round-group",
    ]);
    const before = items[0];
    const anchor = items[1];
    const after = items[2];
    if (before?.kind !== "round-group" || after?.kind !== "round-group")
      throw new Error("锚点前后应各成一组");
    if (anchor?.kind !== "terminal-read") throw new Error("应为 read 锚点");
    // 锚点位于首个 read 的时序位置，前后两组同轮同号
    expect(before.toolRound.number).toBe(1);
    expect(after.toolRound.number).toBe(1);
    expect(before.segments.map((segment) => segment.id)).toEqual(["c1", "c2"]);
    expect(after.segments.map((segment) => segment.id)).toEqual(["c3", "c4"]);
    expect(anchor.calls.map((call) => call.id)).toEqual(["r1"]);
    expect(flatIds(items)).toEqual(["c1", "c2", "r1", "c3", "c4"]);
  });

  it("参数畸形的 read 退回原卡单行：不被相邻同轮卡吸收，时序位置不变", () => {
    const malformed = toolSeg("bad", "u1", 2, {
      toolName: "terminal_read",
      arguments: "{不是 JSON",
      toolRoundId: "r1",
    });
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1" }),
      malformed,
      toolSeg("c3", "u1", 3, { toolRoundId: "r1" }),
      toolSeg("c4", "u1", 4, { toolRoundId: "r1" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "single",
      "round-group",
    ]);
    expect(items[1]).toMatchObject({
      kind: "single",
      segment: { id: "bad", toolName: "terminal_read" },
    });
    expect(flatIds(items)).toEqual(["c1", "c2", "bad", "c3", "c4"]);
  });

  it("跨思考段的多次 read 仍先折成锚点，锚点作为唯一边界不被同轮卡跨过合并", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1" }),
      readSeg("r1", "u1", 2, "s-a", { toolRoundId: "r1" }),
      thinkSeg("t1", "u1", 3),
      readSeg("r2", "u1", 4, "s-a", { toolRoundId: "r1" }),
      toolSeg("c3", "u1", 5, { toolRoundId: "r1" }),
      toolSeg("c4", "u1", 6, { toolRoundId: "r1" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "terminal-read",
      "passthrough",
      "round-group",
    ]);
    const anchor = items[1];
    if (anchor?.kind !== "terminal-read") throw new Error("应为 read 锚点");
    expect(anchor.calls.map((call) => call.id)).toEqual(["r1", "r2"]);
    const after = items[3];
    if (after?.kind !== "round-group") throw new Error("锚点后应成组");
    expect(after.segments.map((segment) => segment.id)).toEqual(["c3", "c4"]);
    expect(after.toolRound.number).toBe(1);
  });

  it("只有 read 锚点的轮次仍占轮次序号，后续轮组序号递增", () => {
    const segments = [
      readSeg("r1", "u1", 0, "s-a", { toolRoundId: "r1" }),
      toolSeg("c1", "u1", 1, { toolRoundId: "r2" }),
      toolSeg("c2", "u1", 2, { toolRoundId: "r2" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "terminal-read",
      "round-group",
    ]);
    const group = items[1];
    if (group?.kind !== "round-group") throw new Error("应为轮组");
    expect(group.toolRound.number).toBe(2);
  });
});

describe("groupToolRounds：update_plan 边界（ADR 0016 票 03）", () => {
  function planSeg(
    id: string,
    at: number,
    extra: Partial<ToolCallSegment> = {}
  ): ToolCallSegment {
    return toolSeg(id, "u1", at, {
      toolName: "update_plan",
      arguments: JSON.stringify([{ content: "一步", status: "in_progress" }]),
      ...extra,
    });
  }

  it("计划更新独立一行并打断同轮组：计划前后的成功卡不合并", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1" }),
      planSeg("p1", 2, { toolRoundId: "r1" }),
      toolSeg("c3", "u1", 3, { toolRoundId: "r1" }),
      toolSeg("c4", "u1", 4, { toolRoundId: "r1" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "single",
      "round-group",
    ]);
    expect(items[1]).toMatchObject({
      kind: "single",
      segment: { id: "p1", toolName: "update_plan" },
    });
    const before = items[0];
    const after = items[2];
    if (before?.kind !== "round-group" || after?.kind !== "round-group")
      throw new Error("计划前后应各成一组");
    expect(before.toolRound.number).toBe(1);
    expect(after.toolRound.number).toBe(1);
    expect(flatIds(items)).toEqual(["c1", "c2", "p1", "c3", "c4"]);
  });

  it("同轮连续两次计划更新各自单行，不互相成组也不吸收同轮工具卡", () => {
    const segments = [
      planSeg("p1", 0, { toolRoundId: "r1" }),
      planSeg("p2", 1, { toolRoundId: "r1" }),
      toolSeg("c1", "u1", 2, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 3, { toolRoundId: "r1" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "single",
      "single",
      "round-group",
    ]);
    expect(flatIds(items)).toEqual(["p1", "p2", "c1", "c2"]);
    const group = items[2];
    if (group?.kind !== "round-group") throw new Error("应为轮组");
    expect(group.segments.map((segment) => segment.id)).toEqual(["c1", "c2"]);
  });

  it("计划更新夹在单调用轮中间时保持原序（不因占号影响后续组序号）", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      planSeg("p1", 1, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 2, { toolRoundId: "r2" }),
      toolSeg("c3", "u1", 3, { toolRoundId: "r2" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "single",
      "single",
      "round-group",
    ]);
    const group = items[2];
    if (group?.kind !== "round-group") throw new Error("应为轮组");
    expect(group.toolRound.number).toBe(2);
  });

  it("只有计划更新的轮次仍占轮次序号，后续轮组序号递增", () => {
    const segments = [
      planSeg("p1", 0, { toolRoundId: "r1" }),
      toolSeg("c1", "u1", 1, { toolRoundId: "r2" }),
      toolSeg("c2", "u1", 2, { toolRoundId: "r2" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual(["single", "round-group"]);
    const group = items[1];
    if (group?.kind !== "round-group") throw new Error("应为轮组");
    expect(group.toolRound.number).toBe(2);
  });
});

describe("groupToolRounds：透传段打断工具组（票 03）", () => {
  const boundaries: Array<[string, () => MessageSegment]> = [
    ["子代理标记段", () => subSeg("sub1", "u1", 2, "done")],
    ["交互问答段", () => interactionSeg("ask1", "u1", 2)],
    ["思考段", () => thinkSeg("t1", "u1", 2)],
    ["正文段", () => textSeg("a1", "u1", 2)],
    ["错误段", () => errorSeg("e1", "u1", 2)],
  ];

  it.each(boundaries)(
    "%s 插入同轮两段成功卡之间，前后各自成组",
    (_label, make) => {
      const segments: MessageSegment[] = [
        toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
        toolSeg("c2", "u1", 1, { toolRoundId: "r1" }),
        make(),
        toolSeg("c3", "u1", 3, { toolRoundId: "r1" }),
        toolSeg("c4", "u1", 4, { toolRoundId: "r1" }),
      ];
      const items = pipeline(segments);
      expect(items.map((item) => item.kind)).toEqual([
        "round-group",
        "passthrough",
        "round-group",
      ]);
      const before = items[0];
      const after = items[2];
      if (before?.kind !== "round-group" || after?.kind !== "round-group")
        throw new Error("透传段前后应各成一组");
      expect(before.toolRound.number).toBe(1);
      expect(after.toolRound.number).toBe(1);
      expect(before.segments.map((segment) => segment.id)).toEqual([
        "c1",
        "c2",
      ]);
      expect(after.segments.map((segment) => segment.id)).toEqual(["c3", "c4"]);
    }
  );

  it("透传段把多调用轮切成两个单卡片段：各带轮组头、不因同轮回头合并", () => {
    const segments: MessageSegment[] = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      thinkSeg("t1", "u1", 1),
      toolSeg("c2", "u1", 2, { toolRoundId: "r1" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "passthrough",
      "round-group",
    ]);
    const before = items[0];
    const after = items[2];
    if (before?.kind !== "round-group" || after?.kind !== "round-group")
      throw new Error("透传段两侧应为单卡轮组");
    expect(before.segments.map((segment) => segment.id)).toEqual(["c1"]);
    expect(after.segments.map((segment) => segment.id)).toEqual(["c2"]);
    expect(flatIds(items)).toEqual(["c1", "t1", "c2"]);
  });
});

describe("groupToolRounds：普通工具参与按轮分组（票 03）", () => {
  it("spawn_terminal / terminal_write / run_terminal_command 等普通工具照常成组", () => {
    const segments = [
      toolSeg("c1", "u1", 0, {
        toolName: "spawn_terminal",
        toolRoundId: "r1",
      }),
      toolSeg("c2", "u1", 1, {
        toolName: "terminal_write",
        toolRoundId: "r1",
      }),
      toolSeg("c3", "u1", 2, {
        toolName: "run_terminal_command",
        toolRoundId: "r1",
      }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual(["round-group"]);
    const group = items[0];
    if (group?.kind !== "round-group") throw new Error("应为轮组");
    expect(group.segments.map((segment) => segment.id)).toEqual([
      "c1",
      "c2",
      "c3",
    ]);
    expect(group.toolRound).toEqual({ id: "r1", number: 1 });
  });
});

describe("groupToolRounds：旧数据回退路径的边界（票 03）", () => {
  it("旧数据同类相邻的失败卡仍留在旧组内（hasError），不被新失败析出规则改写", () => {
    const segments = [
      toolSeg("c1", "u1", 0),
      toolSeg("c2", "u1", 1, { isError: true }),
      toolSeg("c3", "u1", 2),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual(["group"]);
    const group = items[0];
    if (group?.kind !== "group") throw new Error("应为旧同类组");
    expect(group.hasError).toBe(true);
    expect(group.toolName).toBe("read_file");
    expect("toolRound" in group).toBe(false);
    expect(group.segments.map((segment) => segment.id)).toEqual([
      "c1",
      "c2",
      "c3",
    ]);
  });

  it("旧数据 read 锚点与计划单行同样打断同类组，普通卡仍按同名相邻合并", () => {
    const segments: MessageSegment[] = [
      toolSeg("c1", "u1", 0),
      readSeg("r1", "u1", 1, "s-a"),
      toolSeg("p1", "u1", 2, {
        toolName: "update_plan",
        arguments: JSON.stringify([{ content: "一步", status: "pending" }]),
      }),
      toolSeg("c2", "u1", 3),
      toolSeg("c3", "u1", 4),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "single",
      "terminal-read",
      "single",
      "group",
    ]);
    expect(flatIds(items)).toEqual(["c1", "r1", "p1", "c2", "c3"]);
  });

  it("同轮运行中卡与失败卡：运行期间全轮逐卡单行，失败卡原位；完成后失败析出、其余成组", () => {
    const runningSegments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1", isError: true }),
      toolSeg("c3", "u1", 2, { toolRoundId: "r1", running: true }),
    ];
    expect(pipeline(runningSegments).map((item) => item.kind)).toEqual([
      "single",
      "single",
      "single",
    ]);

    const completed = runningSegments.map((segment) =>
      segment.kind === "tool-call" ? { ...segment, running: false } : segment
    );
    const items = pipeline(completed);
    // 完成态：多调用轮（3 个调用）被失败卡切成两个单卡片段，各带轮组头
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "single",
      "round-group",
    ]);
    expect(flatIds(items)).toEqual(["c1", "c2", "c3"]);
  });

  it("同轮有失败卡时其余成功卡达到两张即成组，失败卡始终单列", () => {
    const segments = [
      toolSeg("c1", "u1", 0, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 1, { toolRoundId: "r1" }),
      toolSeg("c3", "u1", 2, { toolRoundId: "r1", isError: true }),
      toolSeg("c4", "u1", 3, { toolRoundId: "r1" }),
    ];
    const items = pipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "round-group",
      "single",
      "round-group",
    ]);
    // 失败后的 c4 是多调用轮切出的单卡片段：带「1 个调用」轮组头
    const tail = items[2];
    if (tail?.kind !== "round-group") throw new Error("失败后应为单卡轮组");
    expect(tail.segments.map((segment) => segment.id)).toEqual(["c4"]);
    expect(tail.toolRound).toEqual({ id: "r1", number: 1 });
    expect(flatIds(items)).toEqual(["c1", "c2", "c3", "c4"]);
  });
});

describe("foldTurnThinking：思考卡按轮聚合（ADR 0041 二期票 05）", () => {
  /** 与 MessageStream 相同的呈现管线：同类相邻 → read 锚点 → 按轮成组 → 思考聚合 */
  function thinkingPipeline(segments: MessageSegment[]): ToolSequenceItem[] {
    return foldTurnThinking(pipeline(segments));
  }

  it("同轮 ≥2 张已完成思考卡收成一个锚点：位置在首张处、内容保持原序", () => {
    const segments = [
      thinkSeg("t1", "u1", 1_000, { endedAt: 2_000 }),
      textSeg("x1", "u1", 2_100),
      thinkSeg("t2", "u1", 3_000, { endedAt: 4_200 }),
      textSeg("x2", "u1", 4_300),
    ];
    const items = thinkingPipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "thinking-fold",
      "passthrough",
      "passthrough",
    ]);
    const fold = items[0];
    if (fold?.kind !== "thinking-fold") throw new Error("应为思考锚点");
    expect(fold.turnId).toBe("u1");
    expect(fold.segments.map((segment) => segment.id)).toEqual(["t1", "t2"]);
    // 总用时 = 组内各自 endedAt - at 之和（1s + 1.2s）
    expect(fold.durationMs).toBe(2_200);
    // 后续非思考段保持原序（锚点吸收的是思考卡，不是整轮重排）
    expect(
      items
        .slice(1)
        .map((item) =>
          item.kind === "passthrough" ? item.segment.id : item.kind
        )
    ).toEqual(["x1", "x2"]);
  });

  it("流式中的思考卡保持原卡单独显示；结束后同轮达到两张才出现锚点", () => {
    const before = thinkingPipeline([
      thinkSeg("t1", "u1", 0, { endedAt: 500 }),
      thinkSeg("t2", "u1", 1_000, { streaming: true }),
    ]);
    expect(before.map((item) => item.kind)).toEqual([
      "passthrough",
      "passthrough",
    ]);
    expect(flatIds(before)).toEqual(["t1", "t2"]);

    const after = thinkingPipeline([
      thinkSeg("t1", "u1", 0, { endedAt: 500 }),
      thinkSeg("t2", "u1", 1_000, { endedAt: 1_800 }),
    ]);
    expect(after.map((item) => item.kind)).toEqual(["thinking-fold"]);
    const fold = after[0];
    if (fold?.kind !== "thinking-fold") throw new Error("应为思考锚点");
    expect(fold.segments.map((segment) => segment.id)).toEqual(["t1", "t2"]);
    expect(fold.durationMs).toBe(1_300);
  });

  it("单张已完成思考卡不套锚点，维持现有单卡", () => {
    const items = thinkingPipeline([
      thinkSeg("t1", "u1", 0, { endedAt: 500 }),
      textSeg("x1", "u1", 600),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "passthrough",
      "passthrough",
    ]);
    expect(flatIds(items)).toEqual(["t1", "x1"]);
  });

  it("已有锚点时，流式思考卡仍单独透传（不并入锚点）", () => {
    const items = thinkingPipeline([
      thinkSeg("t1", "u1", 0, { endedAt: 500 }),
      thinkSeg("t2", "u1", 1_000, { endedAt: 1_500 }),
      thinkSeg("t3", "u1", 2_000, { streaming: true }),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "thinking-fold",
      "passthrough",
    ]);
    const fold = items[0];
    if (fold?.kind !== "thinking-fold") throw new Error("应为思考锚点");
    expect(fold.segments.map((segment) => segment.id)).toEqual(["t1", "t2"]);
    expect(items[1]).toMatchObject({
      kind: "passthrough",
      segment: { id: "t3", streaming: true },
    });
  });

  it("缺打点的段不计入总用时；全部缺打点则用时为 null", () => {
    const partial = thinkingPipeline([
      thinkSeg("t1", "u1", 0, { endedAt: 900 }),
      thinkSeg("t2", "u1", 1_000),
    ]);
    const fold = partial[0];
    if (fold?.kind !== "thinking-fold") throw new Error("应为思考锚点");
    expect(fold.durationMs).toBe(900);

    const untimed = thinkingPipeline([
      thinkSeg("t3", "u1", 0, { at: undefined }),
      thinkSeg("t4", "u1", 100, { at: undefined }),
    ]);
    const untimedFold = untimed[0];
    if (untimedFold?.kind !== "thinking-fold") throw new Error("应为思考锚点");
    expect(untimedFold.durationMs).toBeNull();
  });

  it("锚点是工具组边界：旧数据同类相邻组不跨思考段合并", () => {
    const segments = [
      thinkSeg("t1", "u1", 0, { endedAt: 100 }),
      toolSeg("c1", "u1", 100),
      toolSeg("c2", "u1", 200),
      thinkSeg("t2", "u1", 300, { endedAt: 400 }),
      toolSeg("c3", "u1", 400),
      toolSeg("c4", "u1", 500),
    ];
    const items = thinkingPipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "thinking-fold",
      "group",
      "group",
    ]);
    const [, first, second] = items;
    if (first?.kind !== "group" || second?.kind !== "group")
      throw new Error("应为两个旧同类组");
    expect(first.segments.map((segment) => segment.id)).toEqual(["c1", "c2"]);
    expect(second.segments.map((segment) => segment.id)).toEqual(["c3", "c4"]);
  });

  it("不同工具轮次 id 不因思考卡聚合而合并：锚点前后各自成组", () => {
    const segments = [
      thinkSeg("t1", "u1", 0, { endedAt: 100 }),
      toolSeg("c1", "u1", 100, { toolRoundId: "r1" }),
      toolSeg("c2", "u1", 200, { toolRoundId: "r1" }),
      thinkSeg("t2", "u1", 300, { endedAt: 400 }),
      toolSeg("c3", "u1", 400, { toolRoundId: "r2" }),
      toolSeg("c4", "u1", 500, { toolRoundId: "r2" }),
    ];
    const items = thinkingPipeline(segments);
    expect(items.map((item) => item.kind)).toEqual([
      "thinking-fold",
      "round-group",
      "round-group",
    ]);
    const [, first, second] = items;
    if (first?.kind !== "round-group" || second?.kind !== "round-group")
      throw new Error("应为两个轮组");
    expect(first.toolRound.id).toBe("r1");
    expect(first.segments.map((segment) => segment.id)).toEqual(["c1", "c2"]);
    expect(second.toolRound.id).toBe("r2");
    expect(second.segments.map((segment) => segment.id)).toEqual(["c3", "c4"]);
  });
});

describe("summarizeProcessItems：只看正文摘要（ADR 0041 二期票 06）", () => {
  /** 与 MessageStream 相同的完整呈现管线（含二期思考聚合） */
  function presentation(segments: MessageSegment[]): ToolSequenceItem[] {
    return foldTurnThinking(pipeline(segments));
  }

  it("段数与用时只统计被收起的过程段：失败卡/错误/交互/状态/最终正文常驻不计", () => {
    const status = {
      kind: "status" as const,
      id: "st1",
      seq: ++nextSeq,
      turnId: "u1",
      responseId: null,
      content: "任务状态",
      at: 4_800,
    };
    const items = presentation([
      thinkSeg("t1", "u1", 1_000, { endedAt: 2_000 }),
      textSeg("mid", "u1", 2_100, { endedAt: 2_500 }),
      toolSeg("c1", "u1", 3_000, {
        toolRoundId: "r1",
        endedAt: 3_500,
      }),
      toolSeg("c2", "u1", 3_600, {
        toolRoundId: "r1",
        endedAt: 4_000,
      }),
      toolSeg("fail", "u1", 4_100, {
        toolRoundId: "r1",
        isError: true,
        endedAt: 4_500,
      }),
      errorSeg("e1", "u1", 4_600),
      interactionSeg("i1", "u1", 4_700),
      status,
      textSeg("final", "u1", 5_000, { endedAt: 5_500 }),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "passthrough", // 思考单卡
      "passthrough", // 中间正文
      "round-group", // 两张成功工具卡
      "single", // 失败卡
      "passthrough", // 错误段
      "passthrough", // 交互问答
      "passthrough", // /status 报告
      "passthrough", // 最终正文
    ]);

    const summary = summarizeProcessItems(items, "final");
    // 思考 1 + 中间正文 1 + 轮组内 2 + /status 1 = 5 段被收起；
    // 失败卡、错误段、交互问答与最终正文不计。
    expect(summary).toEqual({
      count: 5,
      durationMs: 1_000 + 400 + 500 + 400,
      firstIndex: 0,
    });
    expect(isHideableProcessItem(items[2]!, "final")).toBe(true);
    expect(isHideableProcessItem(items[3]!, "final")).toBe(false);
    expect(isHideableProcessItem(items[4]!, "final")).toBe(false);
    expect(isHideableProcessItem(items[5]!, "final")).toBe(false);
    expect(isHideableProcessItem(items[6]!, "final")).toBe(true);
    expect(isHideableProcessItem(items[7]!, "final")).toBe(false);
  });

  it("思考聚合锚点与工具轮组按内部各段累计；缺打点段不计用时", () => {
    const items = presentation([
      thinkSeg("t1", "u1", 1_000, { endedAt: 2_000 }),
      thinkSeg("t2", "u1", 3_000, { endedAt: 4_500 }),
      toolSeg("c1", "u1", 5_000, { toolRoundId: "r1", endedAt: 5_500 }),
      toolSeg("c2", "u1", 6_000, { toolRoundId: "r1", endedAt: 7_000 }),
      textSeg("final", "u1", 8_000),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "thinking-fold",
      "round-group",
      "passthrough",
    ]);
    expect(summarizeProcessItems(items, "final")).toEqual({
      count: 4,
      durationMs: 1_000 + 1_500 + 500 + 1_000,
      firstIndex: 0,
    });

    const untimed = presentation([
      thinkSeg("u1-t", "u1", 0, { at: undefined }),
      toolSeg("u1-c", "u1", 1_000, { toolRoundId: "r1" }),
      textSeg("final", "u1", 2_000),
    ]);
    expect(summarizeProcessItems(untimed, "final")).toEqual({
      count: 2,
      durationMs: null,
      firstIndex: 0,
    });
  });

  it("没有可收起过程段时返回 null（只有最终正文/错误/交互/失败卡）", () => {
    const items = presentation([
      toolSeg("fail", "u1", 1_000, { toolRoundId: "r1", isError: true }),
      errorSeg("e1", "u1", 2_000),
      interactionSeg("i1", "u1", 3_000),
      textSeg("final", "u1", 4_000),
    ]);
    expect(summarizeProcessItems(items, "final")).toBeNull();
  });

  it("摘要位置 = 第一段可收起过程内容（常驻可见项之前的错误段不占位）", () => {
    const items = presentation([
      errorSeg("e1", "u1", 0),
      thinkSeg("t1", "u1", 1_000, { endedAt: 2_000 }),
      textSeg("final", "u1", 3_000),
    ]);
    expect(summarizeProcessItems(items, "final")).toEqual({
      count: 1,
      durationMs: 1_000,
      firstIndex: 1,
    });
  });

  it("旧数据同类组：无失败时可收起，含失败卡时整组常驻", () => {
    const success = presentation([
      toolSeg("c1", "u1", 1_000, { endedAt: 1_500 }),
      toolSeg("c2", "u1", 2_000, { endedAt: 2_500 }),
      textSeg("final", "u1", 3_000),
    ]);
    expect(success[0]?.kind).toBe("group");
    expect(summarizeProcessItems(success, "final")).toEqual({
      count: 2,
      durationMs: 1_000,
      firstIndex: 0,
    });

    const withError = presentation([
      toolSeg("c3", "u1", 1_000, { endedAt: 1_500 }),
      toolSeg("c4", "u1", 2_000, { isError: true, endedAt: 2_500 }),
      textSeg("final", "u1", 3_000),
    ]);
    expect(withError[0]?.kind).toBe("group");
    expect(summarizeProcessItems(withError, "final")).toBeNull();
  });

  it("terminal_read 锚点可收起；锚点内出现失败读取时整锚点常驻", () => {
    const read = (
      id: string,
      at: number,
      extra: Partial<ToolCallSegment> = {}
    ) =>
      toolSeg(id, "u1", at, {
        toolName: "terminal_read",
        arguments: '{"sessionId":"sess-1"}',
        output: "输出",
        endedAt: at + 500,
        ...extra,
      });
    const hidden = presentation([
      read("r1", 1_000),
      read("r2", 2_000),
      textSeg("final", "u1", 3_000),
    ]);
    expect(hidden[0]?.kind).toBe("terminal-read");
    expect(summarizeProcessItems(hidden, "final")).toEqual({
      count: 2,
      durationMs: 1_000,
      firstIndex: 0,
    });

    const failed = presentation([
      read("r3", 1_000, { isError: true }),
      read("r4", 2_000),
      textSeg("final", "u1", 3_000),
    ]);
    expect(failed[0]?.kind).toBe("terminal-read");
    expect(summarizeProcessItems(failed, "final")).toBeNull();
  });

  it("子代理段与终端段的 ISO 起止时刻计入摘要用时（少计回归）", () => {
    const subagent: SubagentSegment = {
      ...subSeg("sub-iso", "u1", 1_000, "done"),
      startedAt: "2026-12-05T08:00:00.000Z",
      endedAt: "2026-12-05T08:00:02.500Z",
    };
    const terminal: MessageSegment = {
      kind: "terminal",
      id: "term-iso",
      seq: ++nextSeq,
      turnId: "u1",
      responseId: null,
      sessionId: "term-iso",
      name: "git-bash · 1",
      shell: "git-bash",
      origin: "user",
      status: "exited",
      createdAt: "2026-12-05T08:00:10.000Z",
      exitedAt: "2026-12-05T08:00:11.000Z",
    };
    const items = presentation([
      subagent,
      terminal,
      textSeg("final", "u1", 20_000),
    ]);
    expect(summarizeProcessItems(items, "final")).toEqual({
      count: 2,
      durationMs: 2_500 + 1_000,
      firstIndex: 0,
    });
  });

  it("负耗时夹 0：思考聚合与摘要用时都不出现负值", () => {
    const folded = presentation([
      // 打点倒挂：endedAt 早于 at
      thinkSeg("t1", "u1", 5_000, { endedAt: 1_000 }),
      thinkSeg("t2", "u1", 6_000, { endedAt: 7_000 }),
    ]);
    const fold = folded[0];
    if (fold?.kind !== "thinking-fold") throw new Error("应为思考锚点");
    expect(fold.durationMs).toBe(1_000);

    const summary = summarizeProcessItems(
      presentation([
        toolSeg("c1", "u1", 5_000, {
          toolRoundId: "r1",
          endedAt: 1_000,
        }),
        textSeg("final", "u1", 6_000),
      ]),
      "final"
    );
    expect(summary).toEqual({ count: 1, durationMs: 0, firstIndex: 0 });
  });

  it("子代理标记与终端标记作为过程段收起", () => {
    const terminal: MessageSegment = {
      kind: "terminal",
      id: "term-1",
      seq: ++nextSeq,
      turnId: "u1",
      responseId: null,
      at: 1_200,
      sessionId: "sess-1",
      name: "git-bash · 1",
      shell: "git-bash",
      origin: "user",
      status: "running",
      createdAt: "2026-12-05T08:00:00Z",
    };
    const items = presentation([
      subSeg("sub1", "u1", 1_000, "done"),
      terminal,
      textSeg("final", "u1", 2_000),
    ]);
    expect(items.map((item) => item.kind)).toEqual([
      "passthrough",
      "passthrough",
      "passthrough",
    ]);
    expect(summarizeProcessItems(items, "final")).toEqual({
      count: 2,
      durationMs: null,
      firstIndex: 0,
    });
    expect(isHideableProcessItem(items[0]!, "final")).toBe(true);
    expect(isHideableProcessItem(items[1]!, "final")).toBe(true);
  });
});
