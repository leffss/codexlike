import { describe, expect, it } from "vitest";

import type {
  AssistantSegment,
  ErrorSegment,
  MessageSegment,
  SubagentSegment,
  ThinkingSegment,
  ToolCallSegment,
  UserSegment,
} from "../src/lib/task-view";
import {
  foldTerminalReads,
  formatWorkDuration,
  groupConsecutiveTools,
  groupToolRounds,
  groupTurns,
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
    expect(items.map((item) => item.kind)).toEqual(["group", "single"]);
    const group = items[0];
    if (group?.kind !== "group") throw new Error("应为轮组");
    expect(group.segments.map((segment) => segment.id)).toEqual(["c1", "c2"]);
    expect(group.toolRoundId).toBe("r1");
    expect(group.roundNumber).toBe(1);
    expect(group.hasError).toBe(false);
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
    expect(items.map((item) => item.kind)).toEqual(["group"]);
    const group = items[0];
    if (group?.kind !== "group") throw new Error("应为轮组");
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
    expect(items.map((item) => item.kind)).toEqual([
      "single",
      "group",
      "single",
      "group",
    ]);
    // 旧数据的同类相邻组不带轮次字段，组头仍按工具名 × 计数呈现
    const legacy = items[1];
    if (legacy?.kind !== "group") throw new Error("应为旧同类组");
    expect(legacy.segments.map((segment) => segment.id)).toEqual(["c2", "c3"]);
    expect(legacy.toolRoundId).toBeUndefined();
    expect(legacy.roundNumber).toBeUndefined();
    // 同一轮次被旧卡隔断：两段各自不足 2 张，保持单卡不回头合并
    expect(items[0]).toMatchObject({ kind: "single", segment: { id: "c1" } });
    expect(items[2]).toMatchObject({ kind: "single", segment: { id: "c4" } });
    // 空串 id 按缺失处理，与旧数据同样走同类相邻分组
    const emptyId = items[3];
    if (emptyId?.kind !== "group") throw new Error("应为旧同类组");
    expect(emptyId.segments.map((segment) => segment.id)).toEqual(["c5", "c6"]);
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
      "group",
      "single",
      "group",
    ]);
    const groupAt = (index: number) => {
      const item = items[index];
      if (item?.kind !== "group") throw new Error(`第 ${index} 项应为轮组`);
      return item;
    };
    expect(groupAt(0).roundNumber).toBe(1);
    // 中间的单调用轮（r2）不渲染组头，但仍占用轮次序号
    expect(groupAt(2).roundNumber).toBe(3);
    expect(groupAt(2).segments.map((segment) => segment.id)).toEqual([
      "c4",
      "c5",
    ]);
  });
});
