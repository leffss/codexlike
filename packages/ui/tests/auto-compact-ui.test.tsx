// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompactCheckpointRecord,
  ProviderProfile,
  WorkbenchEntry,
  WorkbenchTarget,
} from "@codexlike/agent-core";
import type {
  CodexLikeApi,
  ExitState,
  TaskActivity,
  TaskEventEnvelope,
  TaskListItem,
  TaskStatusInfo,
  TaskView,
} from "@codexlike/desktop/ipc";

import { MessageStream } from "../src/components/MessageStream";
import { WorkspacePage } from "../src/pages/WorkspacePage";
import { hydrateLiveTask, receiveLiveEvent } from "../src/lib/live-task";
import { applyTaskEvent, initialTranscript } from "../src/lib/task-view";
import { groupTurns } from "../src/lib/turn-view";
import { createWorkspaceState } from "../src/lib/workspace-state";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  HTMLElement.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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

describe("WorkspacePage 自动压缩高水位告警持久与非活动任务导出（ADR 0047）", () => {
  const testProfile: ProviderProfile = {
    id: "profile-1",
    name: "测试模型",
    baseURL: "https://example.invalid/v1",
    apiKey: "",
    models: [{ id: "mock-model", contextWindowTokens: 100_000 }],
  };

  function makeTaskListItem(id: string): TaskListItem {
    return {
      id,
      title: `任务 ${id}`,
      projectId: null,
      workspacePath: `C:/work/${id}`,
      workspaceMode: "local",
      workspaceOriginPath: null,
      providerProfileId: testProfile.id,
      model: "mock-model",
      approvalMode: "assist",
      status: "idle",
      archivedAt: null,
      createdAt: "2026-12-08T08:00:00.000Z",
      updatedAt: "2026-12-08T08:00:00.000Z",
      mainInputTokens: 0,
      mainOutputTokens: 0,
      subagentInputTokens: 0,
      subagentOutputTokens: 0,
      activity: {
        running: false,
        waitingForUser: false,
        outcome: null,
        unread: false,
      },
    };
  }

  function makeWorkbenchEntry(): WorkbenchEntry {
    return {
      revision: 0,
      value: {
        text: "",
        requestId: "draft-1",
        preferences: {
          providerProfileId: testProfile.id,
          model: "mock-model",
          thinkingEffort: "auto",
          approvalMode: "assist",
        },
        questionDrafts: {},
        readingPosition: null,
      },
    };
  }

  function makeStatus(estimatedContextTokens: number): TaskStatusInfo {
    return {
      model: "mock-model",
      providerProfileName: testProfile.name,
      estimatedContextTokens,
      contextUsage: {
        tokens: estimatedContextTokens,
        source: "estimated",
        anchorInputTokens: null,
        estimatedTokens: estimatedContextTokens,
        overheadTokens: 1000,
        messagesTokens: Math.max(0, estimatedContextTokens - 1000),
      },
      contextWindowTokens: 100_000,
      messageCount: 4,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        subagentInputTokens: 0,
        subagentOutputTokens: 0,
      },
      agentsMd: null,
      compacted: null,
      approvalMode: "assist",
    };
  }

  function setupWorkspace(options: {
    statusTokens: () => number;
    viewFor: (taskId: string) => TaskView;
  }) {
    const listeners = new Set<(event: TaskEventEnvelope) => void>();
    const saveText = vi.fn(async () => ({ saved: true }));
    const workbench = {
      read: vi.fn(async (_target: WorkbenchTarget) => makeWorkbenchEntry()),
      write: vi.fn(async (_target: WorkbenchTarget, entry: WorkbenchEntry) => ({
        accepted: true,
        entry,
      })),
    } satisfies CodexLikeApi["workbench"];

    const api = {
      workbench,
      application: {
        exitState: vi.fn(async (): Promise<ExitState> => ({
          id: "",
          phase: "idle",
        })),
        flushed: vi.fn(async () => {}),
        onExitState: () => () => {},
      } satisfies Partial<CodexLikeApi["application"]>,
      agentSettings: {
        get: vi.fn(async () => ({
          maxToolRounds: 200,
          maxSubagentToolRounds: 200,
          compactKeepRounds: 3,
          autoCompactEnabled: true,
          contextWarningThresholdPercent: 80,
          mcpCallTimeoutSeconds: 30,
          mcpConnectTimeoutSeconds: 15,
          taskConcurrencyLimit: 3,
          modelMaxRetries: 2,
        })),
        set: vi.fn(),
      },
      files: {
        saveText,
      },
      tasks: {
        list: vi.fn(async () => [makeTaskListItem("A"), makeTaskListItem("B")]),
        view: vi.fn(async (id: string) => options.viewFor(id)),
        resources: vi.fn(async () => null),
        workspaceFiles: vi.fn(async () => []),
        status: vi.fn(async () => makeStatus(options.statusTokens())),
        markViewed: vi.fn(async () => {}),
        workspaceSharing: vi.fn(async () => ({
          workspacePath: null,
          runningTasks: [],
        })),
        send: vi.fn(async () => {}),
        interrupt: vi.fn(async () => true),
      } satisfies Partial<CodexLikeApi["tasks"]>,
      providerProfiles: { list: vi.fn(async () => [testProfile]) },
      projects: { list: vi.fn(async () => []) },
      openers: {
        list: vi.fn(async () => ({
          openers: [{ id: "explorer", label: "资源管理器" }],
          defaultId: "explorer",
        })),
        open: vi.fn(async () => ({ defaultId: "explorer" })),
      },
      launchState: { setWorkbenchTarget: vi.fn(async () => {}) },
      git: {
        status: vi.fn(async () => ({
          isGitRepo: false,
          branch: null,
          files: [],
        })),
      },
      terminals: {
        listFor: vi.fn(async () => []),
        create: vi.fn(async () => ({ ok: false as const, reason: "stub" })),
        write: vi.fn(async () => ({ ok: false as const, reason: "stub" })),
        resize: vi.fn(async () => {}),
        kill: vi.fn(async () => ({ ok: false as const, reason: "stub" })),
        subscribe: vi.fn(async (sessionId: string) => ({
          ok: false as const,
          reason: sessionId,
        })),
        unsubscribe: vi.fn(async () => {}),
        session: vi.fn(async () => null),
        onSessionData: vi.fn(() => () => {}),
      },
      onTaskEvent: (listener: (event: TaskEventEnvelope) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    vi.stubGlobal("codexlike", api);
    const state = createWorkspaceState(workbench);
    render(
      <WorkspacePage
        state={state}
        onOpenSettings={() => {}}
        chrome={{
          settingsButton: null,
          themeToggle: null,
          windowControls: null,
        }}
      />
    );
    return {
      listeners,
      saveText,
      emit(envelope: TaskEventEnvelope) {
        for (const listener of listeners) listener(envelope);
      },
    };
  }

  it("自动压缩后仍高于水位时，同回合后续 tool-result 与 assistant-done 刷新不得立即清掉高水位告警 toast", async () => {
    let currentTokens = 88_000;
    const { emit } = setupWorkspace({
      statusTokens: () => currentTokens,
      viewFor: (taskId) => ({
        taskId,
        executionId: "exec-a",
        sequence: 1,
        history: [],
        subagents: [],
        terminals: [],
        events: [],
        pendingInteractions: [],
        activity: baseActivity,
      }),
    });

    await waitFor(() =>
      expect(screen.getByTestId("task-title").textContent).toBe("任务 A")
    );
    // 自动压缩开启且未刚完成压缩时，高水位不弹冗余提示
    expect(screen.queryByTestId("context-warning")).toBeNull();

    // 1) 回合内自动压缩落盘 compact-checkpoint，压缩后用量仍 > 80%（88,000 / 100,000）→ 弹出压缩后高水位告警
    act(() => {
      emit({
        taskId: "A",
        executionId: "exec-a",
        sequence: 2,
        activity: baseActivity,
        event: {
          type: "compact-checkpoint",
          checkpoint: {
            id: "cp-high-1",
            taskId: "A",
            trigger: "auto",
            summary: "## 目标与用户约束\n- 继续",
            retainedFrom: {
              boundary: "intra-turn",
              turnMessageId: "u1",
              fromToolRoundId: "r1",
            },
            turnId: "u1",
            afterToolRoundId: "r1",
            messagesCompacted: 0,
            toolRoundsCompacted: 1,
            keptRounds: 1,
            contextTokensBefore: 95_000,
            contextTokensAfter: 88_000,
            createdAt: "2026-12-08T08:01:00.000Z",
          },
        },
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId("context-warning").textContent).toContain(
        "压缩后上下文用量仍高于设定水位"
      )
    );

    // 2) 同回合后续 tool-result 到达且用量仍在高水位（89,500）→ 告警必须保持可见，不被抹掉
    currentTokens = 89_500;
    act(() => {
      emit({
        taskId: "A",
        executionId: "exec-a",
        sequence: 3,
        activity: baseActivity,
        event: {
          type: "tool-result",
          executed: true,
          call: {
            id: "tc-after",
            taskId: "A",
            toolName: "read_file",
            arguments: '{"path":"a.ts"}',
            output: "ok",
            toolRoundId: "r2",
            isError: false,
            createdAt: "2026-12-08T08:01:05.000Z",
          },
        },
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("context-warning").textContent).toContain(
        "89500"
      )
    );

    // 3) 同回合 assistant-done 到达且用量仍 > 80% → 告警依然保持可见
    act(() => {
      emit({
        taskId: "A",
        executionId: "exec-a",
        sequence: 4,
        activity: { ...baseActivity, running: false, outcome: "completed" },
        event: {
          type: "assistant-done",
          message: {
            id: "a1",
            taskId: "A",
            role: "assistant",
            content: "本轮结束",
            createdAt: "2026-12-08T08:01:06.000Z",
          },
        },
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("context-warning").textContent).toContain(
        "压缩后上下文用量仍高于设定水位"
      )
    );

    // 4) 新回合开始且用量回落到水位以内（70,000 <= 80,000）并刷新后，告警自动撤除
    currentTokens = 70_000;
    act(() => {
      emit({
        taskId: "A",
        executionId: "exec-a-2",
        sequence: 5,
        activity: baseActivity,
        event: {
          type: "user-message",
          message: {
            id: "u2",
            taskId: "A",
            role: "user",
            content: "新回合问题",
            createdAt: "2026-12-08T08:01:50.000Z",
          },
        },
      });
      emit({
        taskId: "A",
        executionId: "exec-a-2",
        sequence: 6,
        activity: { ...baseActivity, running: false, outcome: "completed" },
        event: {
          type: "assistant-done",
          message: {
            id: "a2",
            taskId: "A",
            role: "assistant",
            content: "回落后结束",
            createdAt: "2026-12-08T08:02:00.000Z",
          },
        },
      });
    });
    await waitFor(() =>
      expect(screen.queryByTestId("context-warning")).toBeNull()
    );
  });

  it("导出非活动任务时重放 view.events，完整保留在途消息、工具结果与文件引用", async () => {
    const { saveText } = setupWorkspace({
      statusTokens: () => 12_000,
      viewFor: (taskId) => {
        if (taskId === "B") {
          return {
            taskId: "B",
            executionId: "exec-b",
            sequence: 3,
            history: [
              {
                kind: "message",
                message: {
                  id: "b-u1",
                  taskId: "B",
                  role: "user",
                  content: "历史第1轮问题",
                  createdAt: "2026-12-08T08:00:01.000Z",
                },
              },
            ],
            subagents: [],
            terminals: [],
            events: [
              {
                taskId: "B",
                executionId: "exec-b",
                sequence: 1,
                activity: baseActivity,
                event: {
                  type: "user-message",
                  message: {
                    id: "b-u2",
                    taskId: "B",
                    role: "user",
                    content: "后台在途第2轮问题",
                    mentions: [{ path: "src/live.ts", content: "export {}" }],
                    createdAt: "2026-12-08T08:01:00.000Z",
                  },
                },
              },
              {
                taskId: "B",
                executionId: "exec-b",
                sequence: 2,
                activity: baseActivity,
                event: {
                  type: "tool-result",
                  executed: true,
                  call: {
                    id: "b-tc1",
                    taskId: "B",
                    toolName: "read_file",
                    arguments: '{"path":"src/live.ts"}',
                    output: "LIVE_EVENT_TOOL_OUTPUT",
                    isError: false,
                    createdAt: "2026-12-08T08:01:02.000Z",
                  },
                },
              },
              {
                taskId: "B",
                executionId: "exec-b",
                sequence: 3,
                activity: baseActivity,
                event: {
                  type: "assistant-delta",
                  messageId: "b-a2",
                  delta: "后台流式输出中的结论",
                },
              },
            ],
            pendingInteractions: [],
            activity: baseActivity,
          };
        }
        return {
          taskId,
          executionId: null,
          sequence: 0,
          history: [],
          subagents: [],
          terminals: [],
          events: [],
          pendingInteractions: [],
          activity: {
            running: false,
            waitingForUser: false,
            outcome: null,
            unread: false,
          },
        };
      },
    });

    await waitFor(() =>
      expect(screen.getByTestId("task-title").textContent).toBe("任务 A")
    );

    // 打开非活动任务 B 的侧栏右键菜单并触发「导出记录」
    const taskBItem = screen
      .getAllByTestId("task-item")
      .find((el) => el.textContent?.includes("任务 B"))!;
    fireEvent.contextMenu(taskBItem);
    fireEvent.click(screen.getByTestId("export-task-button"));

    await waitFor(() => expect(saveText).toHaveBeenCalledTimes(1));
    const savedArg = (
      saveText.mock.calls[0] as unknown as [{ content: string }]
    )[0]!;
    expect(savedArg.content).toContain("历史第1轮问题");
    expect(savedArg.content).toContain("后台在途第2轮问题");
    expect(savedArg.content).toContain("文件引用：`src/live.ts`");
    expect(savedArg.content).toContain("LIVE_EVENT_TOOL_OUTPUT");
    expect(savedArg.content).toContain("后台流式输出中的结论");
  });
});
