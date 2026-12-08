// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CompactCheckpointRecord } from "@codexlike/agent-core";
import type {
  TaskActivity,
  TaskEventEnvelope,
  TaskView,
} from "@codexlike/desktop/ipc";

import { MessageStream } from "../src/components/MessageStream";
import { hydrateLiveTask, receiveLiveEvent } from "../src/lib/live-task";
import { applyTaskEvent, initialTranscript } from "../src/lib/task-view";
import { groupTurns } from "../src/lib/turn-view";

afterEach(() => {
  cleanup();
});

const baseActivity: TaskActivity = {
  running: true,
  waitingForUser: false,
  outcome: null,
  unread: false,
};

describe("自动压缩运行指示与消息流内联检查点（ADR 0047）", () => {
  it("底部运行指示在 autoCompacting 期间展示「正在自动压缩上下文…」，结束后平滑恢复「运行中」并保持连续计时", () => {
    const startAt = Date.now() - 5000;
    const items = initialTranscript([
      {
        kind: "message",
        message: {
          id: "u1",
          taskId: "t1",
          role: "user",
          content: "分析代码",
          createdAt: "2026-12-08T08:00:00.000Z",
        },
      },
    ]);

    const view = render(
      <MessageStream
        items={items}
        taskId="t1"
        streaming
        autoCompacting
        runStartedAt={startAt}
      />
    );
    const indicator = screen.getByTestId("running-indicator");
    expect(indicator.getAttribute("data-phase")).toBe("auto-compacting");
    expect(screen.getByTestId("running-label").textContent).toBe(
      "正在自动压缩上下文…"
    );
    expect(screen.getByTestId("running-elapsed")).toBeTruthy();

    view.rerender(
      <MessageStream
        items={items}
        taskId="t1"
        streaming
        autoCompacting={false}
        runStartedAt={startAt}
      />
    );
    expect(
      screen.getByTestId("running-indicator").getAttribute("data-phase")
    ).toBe("running");
    expect(screen.getByTestId("running-label").textContent).toBe("运行中");
    expect(screen.getByTestId("running-elapsed")).toBeTruthy();
  });

  it("跨轮自动压缩检查点在流式事件下精确插入上下两轮之间，不拆散新回合", () => {
    let items = initialTranscript([
      {
        kind: "message",
        message: {
          id: "u1",
          taskId: "t1",
          role: "user",
          content: "第一轮问题",
          createdAt: "2026-12-08T08:00:01.000Z",
        },
      },
      {
        kind: "message",
        message: {
          id: "a1",
          taskId: "t1",
          role: "assistant",
          content: "第一轮回答",
          createdAt: "2026-12-08T08:00:02.000Z",
        },
      },
    ]);

    // 新回合 user-message 先入流，随后跨轮自动压缩落盘（afterMessageId = a1）
    items = applyTaskEvent(items, {
      type: "user-message",
      message: {
        id: "u2",
        taskId: "t1",
        role: "user",
        content: "第二轮新问题",
        createdAt: "2026-12-08T08:00:03.000Z",
      },
    });
    const crossCheckpoint: CompactCheckpointRecord = {
      id: "cp-cross-1",
      taskId: "t1",
      trigger: "auto",
      summary: "## 目标与用户约束\n- 摘要",
      retainedFrom: { boundary: "turn", messageId: null },
      afterMessageId: "a1",
      messagesCompacted: 2,
      toolRoundsCompacted: 0,
      keptRounds: 0,
      contextTokensBefore: 3500,
      contextTokensAfter: 900,
      createdAt: "2026-12-08T08:00:04.000Z",
    };
    items = applyTaskEvent(items, {
      type: "compact-checkpoint",
      checkpoint: crossCheckpoint,
    });
    items = applyTaskEvent(items, {
      type: "assistant-done",
      message: {
        id: "a2",
        taskId: "t1",
        role: "assistant",
        content: "第二轮回答",
        createdAt: "2026-12-08T08:00:05.000Z",
      },
    });

    // 应形成三段分组：第 1 轮 -> 跨轮检查点 -> 第 2 轮（u2 与 a2 同轮不拆散）
    const turns = groupTurns(items);
    expect(turns).toHaveLength(3);
    expect(turns[0]?.user?.id).toBe("u1");
    expect(turns[1]?.user).toBeNull();
    expect(turns[1]?.segments[0]?.kind).toBe("compact-checkpoint");
    expect(turns[2]?.user?.id).toBe("u2");
    expect(turns[2]?.segments[0]?.kind).toBe("assistant");
  });

  it("回合中途自动压缩检查点按真实过程段顺序内联落位在对应工具轮次之后，且「只看正文」模式下常驻可见", () => {
    const intraCheckpoint: CompactCheckpointRecord = {
      id: "cp-intra-1",
      taskId: "t1",
      trigger: "auto",
      summary: "## 目标与用户约束\n- 保留工具进展",
      retainedFrom: {
        boundary: "intra-turn",
        turnMessageId: "u1",
        fromToolRoundId: "round-1",
      },
      turnId: "u1",
      afterToolRoundId: "round-1",
      messagesCompacted: 0,
      toolRoundsCompacted: 1,
      keptRounds: 1,
      contextTokensBefore: 3800,
      contextTokensAfter: 1100,
      createdAt: "2026-12-08T08:00:04.000Z",
    };

    const view: TaskView = {
      taskId: "t1",
      executionId: "exec-1",
      sequence: 0,
      history: [],
      subagents: [],
      terminals: [],
      events: [],
      pendingInteractions: [],
      activity: baseActivity,
    };
    let live = hydrateLiveTask(view);
    const push = (
      sequence: number,
      event: TaskEventEnvelope["event"],
      activity = baseActivity
    ) => {
      live = receiveLiveEvent(live, {
        taskId: "t1",
        executionId: "exec-1",
        sequence,
        event,
        activity,
      });
    };

    push(1, {
      type: "user-message",
      message: {
        id: "u1",
        taskId: "t1",
        role: "user",
        content: "多步调查",
        createdAt: "2026-12-08T08:00:01.000Z",
      },
    });
    push(2, {
      type: "tool-call",
      call: {
        id: "tc1",
        taskId: "t1",
        toolName: "read_file",
        arguments: '{"path":"a.ts"}',
        output: "",
        toolRoundId: "round-1",
        isError: false,
        createdAt: "2026-12-08T08:00:02.000Z",
      },
    });
    push(3, {
      type: "tool-result",
      call: {
        id: "tc1",
        taskId: "t1",
        toolName: "read_file",
        arguments: '{"path":"a.ts"}',
        output: "file-a",
        toolRoundId: "round-1",
        isError: false,
        createdAt: "2026-12-08T08:00:03.000Z",
      },
    });
    push(
      4,
      { type: "auto-compact-start", phase: "intra-turn" },
      { ...baseActivity, autoCompacting: true }
    );
    expect(live.activity.autoCompacting).toBe(true);
    push(
      5,
      { type: "compact-checkpoint", checkpoint: intraCheckpoint },
      { ...baseActivity, autoCompacting: true }
    );
    push(
      6,
      { type: "auto-compact-end", phase: "intra-turn", outcome: "checkpoint" },
      baseActivity
    );
    expect(live.activity.autoCompacting).toBeUndefined();
    push(7, {
      type: "tool-call",
      call: {
        id: "tc2",
        taskId: "t1",
        toolName: "read_file",
        arguments: '{"path":"b.ts"}',
        output: "",
        toolRoundId: "round-2",
        isError: false,
        createdAt: "2026-12-08T08:00:05.000Z",
      },
    });
    push(8, {
      type: "tool-result",
      call: {
        id: "tc2",
        taskId: "t1",
        toolName: "read_file",
        arguments: '{"path":"b.ts"}',
        output: "file-b",
        toolRoundId: "round-2",
        isError: false,
        createdAt: "2026-12-08T08:00:06.000Z",
      },
    });
    push(
      9,
      {
        type: "assistant-done",
        message: {
          id: "a1",
          taskId: "t1",
          role: "assistant",
          content: "最终结论",
          createdAt: "2026-12-08T08:00:07.000Z",
        },
      },
      { ...baseActivity, running: false, outcome: "completed" }
    );

    // 单一轮次内时序：tc1 -> compact-checkpoint -> tc2 -> a1
    const turns = groupTurns(live.items);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.segments.map((s) => s.kind)).toEqual([
      "tool-call",
      "compact-checkpoint",
      "tool-call",
      "assistant",
    ]);

    // 「只看正文」模式下，回合内自动压缩检查点仍保持常驻可见
    render(<MessageStream items={live.items} taskId="t1" finalTextOnly />);
    const cp = screen.getByTestId("compact-checkpoint");
    expect(cp.getAttribute("data-trigger")).toBe("auto");
    expect(
      within(cp).getByTestId("compact-checkpoint-trigger").textContent
    ).toBe("自动压缩");
    expect(
      within(cp).getByTestId("compact-checkpoint-scope").textContent
    ).toContain("回合内压缩");
  });
});
