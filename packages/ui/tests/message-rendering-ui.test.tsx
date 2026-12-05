// @vitest-environment jsdom
// 已批准接缝：真实组件更新 + Markdown 外部解析边界工作量；保留真实 GFM/高亮。
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InteractionRecord } from "@codexlike/agent-core";

import { MessageStream } from "../src/components/MessageStream";
import { SubagentRailPanelBody } from "../src/components/SubagentRailPanel";
import type {
  AssistantSegment,
  InteractionSegment,
  MessageSegment,
  SubagentSegment,
  ThinkingSegment,
  ToolCallSegment,
  UserSegment,
} from "../src/lib/task-view";

const { parsed } = vi.hoisted(() => ({ parsed: [] as string[] }));
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  return {
    ...actual,
    default: (props: Parameters<typeof actual.default>[0]) => {
      parsed.push(props.children ?? "");
      return actual.default(props);
    },
  };
});

function text(
  id: string,
  content: string,
  streaming = false
): AssistantSegment {
  return {
    kind: "assistant",
    id,
    seq: 1,
    turnId: id,
    responseId: id,
    content,
    streaming,
  };
}

function userMessage(): UserSegment {
  return {
    kind: "user",
    id: "u1",
    seq: 1,
    turnId: "u1",
    responseId: null,
    content: "跑一下",
    at: 0,
  };
}

function tool(
  id: string,
  extra: Partial<ToolCallSegment> = {}
): ToolCallSegment {
  return {
    kind: "tool-call",
    id,
    seq: 1,
    turnId: "u1",
    responseId: null,
    taskId: "s1",
    toolName: "read_file",
    arguments: '{"path":"a.txt"}',
    output: "输出",
    isError: false,
    running: false,
    ...extra,
  };
}

/** 固定 1,355 字符 / 24 行 TS 代码：只比较调用/字符数，不依赖机器速度。 */
function historicalText(index: number): string {
  const code = Array.from(
    { length: 24 },
    (_, line) => `const item${line} = { value: ${line}, label: "history" };`
  ).join("\n");
  return `# 历史 ${index}\n\n\`\`\`ts\n${code}\n\`\`\`\n`.padEnd(1_355, " ");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-18T08:00:00Z"));
  parsed.length = 0;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("消息流 Markdown 工作量", () => {
  it("子代理关闭的过程详情不挂载，未变报告在无关父更新中零解析", () => {
    const subagent: SubagentSegment = {
      kind: "subagent",
      id: "lazy-subagent",
      seq: 1,
      turnId: "u1",
      responseId: null,
      toolCallId: "spawn-lazy",
      task: "委派",
      state: "done",
      startedAt: null,
      endedAt: null,
      report: "稳定报告",
      ok: true,
      tools: [],
      turns: [
        { content: "过程正文\n正文长尾", reasoning: "过程思考\n思考长尾" },
      ],
    };
    const view = render(
      <SubagentRailPanelBody subagents={[subagent]} focus={null} />
    );
    // 拆页导航（ADR 0032）：列表页点行进详情，过程折叠块默认收起
    fireEvent.click(screen.getByTestId("subagent-rail-item"));
    expect(screen.queryByTestId("subagent-body-content")).toBeNull();
    expect(screen.queryByTestId("subagent-thinking-content")).toBeNull();
    parsed.length = 0;
    view.rerender(
      <SubagentRailPanelBody subagents={[{ ...subagent }]} focus={null} />
    );
    expect(parsed).toHaveLength(0);
    fireEvent.click(screen.getByTestId("subagent-body-toggle"));
    fireEvent.click(screen.getByTestId("subagent-thinking-toggle"));
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByTestId("subagent-body-content").textContent).toContain(
      "正文长尾"
    );
    expect(
      screen.getByTestId("subagent-thinking-content").textContent
    ).toContain("思考长尾");
    expect(parsed).toHaveLength(0);
  });

  it("切任务即清掉旧尾随正文，即使段 id 相同也不能串入新任务；卸载清 timer", () => {
    const active = text("same-id", "甲首段", true);
    const view = render(
      <MessageStream items={[active]} taskId="switch-a" streaming />
    );
    view.rerender(
      <MessageStream
        items={[{ ...active, content: "甲未提交尾随正文" }]}
        taskId="switch-a"
        streaming
      />
    );
    view.rerender(
      <MessageStream
        items={[{ ...active, content: "乙独立正文" }]}
        taskId="switch-b"
        streaming
      />
    );
    expect(screen.getByTestId("assistant-content").textContent).toBe(
      "乙独立正文"
    );
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByTestId("assistant-content").textContent).toBe(
      "乙独立正文"
    );
    view.rerender(
      <MessageStream
        items={[{ ...active, content: "乙待提交正文" }]}
        taskId="switch-b"
        streaming
      />
    );
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("尾随内容晚提交仍跟随，用户上翻后不抢阅读位置", () => {
    const active = text("follow-active", "开始", true);
    const view = render(
      <MessageStream items={[active]} taskId="follow-task" streaming />
    );
    const stream = screen.getByTestId("message-stream");
    Object.defineProperties(stream, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: {
        configurable: true,
        get: () =>
          300 +
          (screen.getByTestId("assistant-content").textContent?.length ?? 0) *
            10,
      },
    });
    view.rerender(
      <MessageStream
        items={[{ ...active, content: "尾随长正文晚一点才进入 DOM" }]}
        taskId="follow-task"
        streaming
      />
    );
    const beforeCommit = stream.scrollTop;
    act(() => vi.advanceTimersByTime(100));
    expect(stream.scrollTop).toBeGreaterThan(beforeCommit);
    expect(stream.scrollTop).toBe(stream.scrollHeight - stream.clientHeight);

    fireEvent.wheel(stream, { deltaY: -120 });
    stream.scrollTop = 30;
    fireEvent.scroll(stream);
    view.rerender(
      <MessageStream
        items={[
          { ...active, content: "用户上翻以后尾随的更长正文不应夺走滚动权" },
        ]}
        taskId="follow-task"
        streaming
      />
    );
    act(() => vi.advanceTimersByTime(100));
    expect(stream.scrollTop).toBe(30);
    expect(screen.getByTestId("back-to-latest")).toBeTruthy();
  });

  it("活动正文 trailing throttle 持续吐出最新内容，错误事件与终稿立即显示", () => {
    const active = text("throttle", "开始", true);
    const view = render(
      <MessageStream items={[active]} taskId="throttle-task" streaming />
    );
    parsed.length = 0;
    for (let index = 1; index <= 20; index += 1) {
      view.rerender(
        <MessageStream
          items={[
            { ...active, content: `开始 ${index}` },
            {
              kind: "error",
              id: "status",
              seq: 2,
              turnId: active.turnId,
              responseId: null,
              content: `状态 ${index}`,
            },
          ]}
          taskId="throttle-task"
          streaming
        />
      );
      expect(screen.getByTestId("message-error").textContent).toBe(
        `状态 ${index}`
      );
      act(() => vi.advanceTimersByTime(10));
      if (index === 4) expect(parsed).toHaveLength(0);
      if (index === 10) {
        expect(parsed).toHaveLength(1);
        expect(screen.getByTestId("assistant-content").textContent).not.toBe(
          "开始"
        );
      }
    }
    expect(parsed.length).toBeGreaterThanOrEqual(2);
    expect(parsed.length).toBeLessThanOrEqual(4);
    view.rerender(
      <MessageStream
        items={[{ ...active, content: "完整终稿", streaming: false }]}
        taskId="throttle-task"
      />
    );
    expect(screen.getByTestId("assistant-content").textContent).toBe(
      "完整终稿"
    );
    expect(screen.getByTestId("assistant-actions")).toBeTruthy();
    parsed.length = 0;
    act(() => vi.advanceTimersByTime(100));
    expect(parsed).toHaveLength(0);
    expect(screen.getByTestId("assistant-content").textContent).toBe(
      "完整终稿"
    );
  });

  it("关闭的过程正文、思考与压缩摘要按需挂载，展开后才解析全文", () => {
    const process = Array.from({ length: 5 }, (_, index) => ({
      ...text(`closed-process-${index}`, historicalText(index)),
      turnId: "lazy-turn",
    }));
    const items: MessageSegment[] = [
      {
        kind: "thinking",
        id: "closed-thinking",
        seq: 1,
        turnId: "lazy-turn",
        responseId: "lazy-turn",
        content: "思考摘要\n只在展开时挂载的思考长尾",
      },
      ...process,
      { ...text("lazy-final", "最终正文"), turnId: "lazy-turn" },
      {
        kind: "compact-summary",
        taskId: "task-1",
        id: "lazy-compact",
        seq: 9,
        turnId: "compact",
        responseId: null,
        content: "压缩摘要全文",
      },
    ];
    render(<MessageStream items={items} taskId="lazy-task" />);
    expect(parsed).toEqual(["最终正文"]);
    expect(screen.queryByTestId("thinking-content")).toBeNull();
    expect(screen.queryAllByTestId("process-text-content")).toHaveLength(0);

    fireEvent.click(screen.getAllByTestId("process-text-toggle")[0]!);
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByTestId("process-text-content").textContent).toContain(
      "const item23"
    );
    expect(parsed).toHaveLength(2);
    fireEvent.click(screen.getByTestId("compact-summary-toggle"));
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByTestId("compact-summary-content").textContent).toContain(
      "压缩摘要全文"
    );
    expect(parsed).toHaveLength(3);
    fireEvent.click(screen.getByTestId("thinking-toggle"));
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByTestId("thinking-content").textContent).toContain(
      "只在展开时挂载的思考长尾"
    );
  });

  it.each([5, 100])(
    "%i 条历史：纯计时与无关更新零解析，增量只解析活动段",
    (count) => {
      const history = Array.from({ length: count }, (_, index) =>
        text(`history-${index}`, historicalText(index))
      );
      const active = text("active", "首段", true);
      const props = {
        items: [...history, active],
        taskId: "render-budget",
        streaming: true,
        runStartedAt: Date.now(),
      };
      const view = render(<MessageStream {...props} />);
      parsed.length = 0;
      act(() => vi.advanceTimersByTime(1_000));
      const tick = parsed.length;
      expect(screen.getByTestId("running-elapsed").textContent).toBe("1 秒");

      parsed.length = 0;
      view.rerender(<MessageStream {...props} taskTitle="无关标题更新" />);
      const parent = parsed.length;

      parsed.length = 0;
      view.rerender(
        <MessageStream
          {...props}
          items={[...history, { ...active, content: "首段加增量" }]}
        />
      );
      act(() => vi.advanceTimersByTime(100));
      const delta = parsed.length;
      const unchanged = parsed.filter((value) =>
        value.startsWith("# 历史")
      ).length;
      console.info("Markdown 工作量", {
        history: count,
        tick,
        parent,
        delta,
        unchanged,
      });
      expect({ tick, parent, delta, unchanged }).toEqual({
        tick: 0,
        parent: 0,
        delta: 1,
        unchanged: 0,
      });
      expect(
        screen.getAllByTestId("assistant-content").at(-1)?.textContent
      ).toBe("首段加增量");
    },
    20_000
  );
});

describe("/status 报告块（ADR 0031：回消息流带关闭按钮）", () => {
  it("多行报告全文渲染，关闭按钮点击透传段 id", () => {
    const onDismissStatus = vi.fn();
    render(
      <MessageStream
        items={[
          {
            kind: "status",
            id: "status-1",
            seq: 1,
            turnId: "status-1",
            responseId: null,
            content: "任务状态（/status）\n模型：Mock · mock-model",
          },
        ]}
        taskId="status-task"
        onDismissStatus={onDismissStatus}
      />
    );
    const block = screen.getByTestId("message-status");
    expect(block.textContent).toContain("任务状态（/status）");
    expect(block.textContent).toContain("mock-model");
    fireEvent.click(screen.getByTestId("message-status-close"));
    expect(onDismissStatus).toHaveBeenCalledWith("status-1");
  });
});

describe("工具轮次组开合（ADR 0041 票 02）", () => {
  it("默认收起；组头是原生按钮（键盘可操作），点击展开原卡、再次点击收起", () => {
    render(
      <MessageStream
        items={[
          userMessage(),
          tool("rc1", { toolRoundId: "rr-1" }),
          tool("rc2", { toolRoundId: "rr-1" }),
        ]}
        taskId="s1"
      />
    );
    const toggle = screen.getByTestId("tool-call-group-toggle");
    expect(toggle.tagName).toBe("BUTTON");
    expect((toggle as HTMLButtonElement).type).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("tool-call-group-items")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByTestId("tool-call-card")).toHaveLength(2);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("tool-call-group-items")).toBeNull();
  });

  it("手动展开后流式更新保持展开；内层卡开合不收起组", () => {
    const base: MessageSegment[] = [
      userMessage(),
      tool("rc3", { toolRoundId: "rr-2" }),
      tool("rc4", { toolRoundId: "rr-2" }),
    ];
    const view = render(<MessageStream items={base} taskId="s1" />);
    fireEvent.click(screen.getByTestId("tool-call-group-toggle"));

    // 内层卡展开参数/输出：组仍保持展开
    fireEvent.click(screen.getAllByTestId("tool-call-toggle")[0]!);
    expect(screen.getByTestId("tool-call-body")).toBeTruthy();
    expect(
      screen.getByTestId("tool-call-group-toggle").getAttribute("aria-expanded")
    ).toBe("true");
    expect(screen.getByTestId("tool-call-group-items")).toBeTruthy();

    // 后续流式更新（追加正文 delta）：手动展开状态不被重置
    view.rerender(
      <MessageStream
        items={[...base, text("stream-1", "继续输出", true)]}
        taskId="s1"
        streaming
      />
    );
    expect(
      screen.getByTestId("tool-call-group-toggle").getAttribute("aria-expanded")
    ).toBe("true");
    expect(screen.getByTestId("tool-call-group-items")).toBeTruthy();
  });

  it("运行中的轮次逐卡显示；最后一张卡结束后自动成组", () => {
    const running: MessageSegment[] = [
      userMessage(),
      tool("rc5", { toolRoundId: "rr-3" }),
      tool("rc6", { toolRoundId: "rr-3", running: true }),
    ];
    const view = render(
      <MessageStream items={running} taskId="s1" streaming />
    );
    expect(screen.queryByTestId("tool-call-group-toggle")).toBeNull();
    expect(screen.getAllByTestId("tool-call-card")).toHaveLength(2);

    view.rerender(
      <MessageStream
        items={[
          userMessage(),
          tool("rc5", { toolRoundId: "rr-3" }),
          tool("rc6", { toolRoundId: "rr-3" }),
        ]}
        taskId="s1"
        streaming
      />
    );
    expect(
      screen.getByTestId("tool-call-group-toggle").getAttribute("aria-expanded")
    ).toBe("false");
    // 组收起：原卡不再逐张占用过程区
    expect(screen.queryByTestId("tool-call-card")).toBeNull();
  });
});

describe("工具轮次组边界（ADR 0041 票 03）", () => {
  const approval: InteractionRecord = {
    request: {
      id: "approval-boundary",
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

  function interaction(id: string): InteractionSegment {
    return {
      kind: "interaction",
      id,
      seq: 1,
      turnId: "u1",
      responseId: null,
      interaction: approval,
    };
  }

  it("失败卡不在任何轮组内：展开前后两组后仍单列可见、保持原序", () => {
    render(
      <MessageStream
        items={[
          userMessage(),
          tool("b1", { toolRoundId: "rr-bound" }),
          tool("b2", { toolRoundId: "rr-bound" }),
          tool("bad", {
            toolRoundId: "rr-bound",
            isError: true,
            output: "命令执行失败",
          }),
          tool("b3", { toolRoundId: "rr-bound" }),
          tool("b4", { toolRoundId: "rr-bound" }),
        ]}
        taskId="s1"
      />
    );
    // 两组默认收起：只有失败卡以原卡单行常驻
    expect(screen.getAllByTestId("tool-call-card")).toHaveLength(1);
    expect(screen.getByTestId("tool-call-status").textContent).toContain(
      "失败"
    );
    expect(screen.getAllByTestId("tool-call-group-toggle")).toHaveLength(2);
    expect(screen.queryAllByTestId("tool-call-group-items")).toHaveLength(0);

    // 展开前一组：失败卡不属于该组
    fireEvent.click(screen.getAllByTestId("tool-call-group-toggle")[0]!);
    expect(screen.getAllByTestId("tool-call-group-items")).toHaveLength(1);
    let cards = screen.getAllByTestId("tool-call-card");
    expect(cards).toHaveLength(3);
    let failed = cards.find((card) => card.textContent?.includes("失败："));
    expect(failed).toBeTruthy();
    for (const group of screen.getAllByTestId("tool-call-group-items")) {
      expect(group.contains(failed!)).toBe(false);
    }

    // 再展开后一组：失败卡仍单列，且两组展开体都不包含它
    fireEvent.click(screen.getAllByTestId("tool-call-group-toggle")[1]!);
    const groups = screen.getAllByTestId("tool-call-group-items");
    expect(groups).toHaveLength(2);
    cards = screen.getAllByTestId("tool-call-card");
    expect(cards).toHaveLength(5);
    failed = cards.find((card) => card.textContent?.includes("失败："));
    expect(failed).toBeTruthy();
    for (const group of groups) {
      expect(group.contains(failed!)).toBe(false);
    }
  });

  it("交互问答段打断同轮工具组：前后两组各自成组，问答保持独立", () => {
    render(
      <MessageStream
        items={[
          userMessage(),
          tool("i1", { toolRoundId: "rr-ask" }),
          tool("i2", { toolRoundId: "rr-ask" }),
          interaction("ask-1"),
          tool("i3", { toolRoundId: "rr-ask" }),
          tool("i4", { toolRoundId: "rr-ask" }),
        ]}
        taskId="s1"
      />
    );
    const toggles = screen.getAllByTestId("tool-call-group-toggle");
    expect(toggles).toHaveLength(2);
    for (const toggle of toggles) {
      expect(toggle.textContent).toContain("第 1 轮工具调用 · 2 个调用");
    }
    expect(screen.getByTestId("interaction-history")).toBeTruthy();
    // 组默认收起：问答是唯一展开可见的过程内容
    expect(screen.queryAllByTestId("tool-call-card")).toHaveLength(0);
  });
});

describe("思考卡按轮聚合锚点（ADR 0041 二期票 05）", () => {
  function think(
    id: string,
    turnId: string,
    at: number | undefined,
    extra: Partial<ThinkingSegment> = {}
  ): ThinkingSegment {
    return {
      kind: "thinking",
      id,
      seq: 1,
      turnId,
      responseId: turnId,
      content: `思考 ${id}`,
      at,
      ...extra,
    };
  }

  it("同轮两张已完成思考卡收成一个锚点：默认收起、文案含张数与总用时，展开按原序见原卡", () => {
    render(
      <MessageStream
        items={[
          userMessage(),
          think("tf1", "fold-turn-basic", 1_000, {
            endedAt: 2_000,
            content: "第一段思考\n第一段长尾",
          }),
          think("tf2", "fold-turn-basic", 5_000, {
            endedAt: 7_000,
            content: "第二段思考",
          }),
        ]}
        taskId="fold-task"
      />
    );
    // 顶层不再有独立思考卡，只有一个锚点
    expect(screen.queryAllByTestId("thinking-block")).toHaveLength(0);
    const fold = screen.getByTestId("thinking-fold");
    expect(fold.getAttribute("data-count")).toBe("2");
    const toggle = within(fold).getByTestId("thinking-fold-toggle");
    // 组头是原生按钮：键盘可聚焦触发
    expect(toggle.tagName).toBe("BUTTON");
    expect((toggle as HTMLButtonElement).type).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("思考 × 2");
    // 总用时 = 1 秒 + 2 秒，缺打点口径另测
    expect(toggle.textContent).toContain("共 3 秒");
    expect(screen.queryByTestId("thinking-fold-items")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const blocks = screen.getAllByTestId("thinking-block");
    expect(blocks).toHaveLength(2);
    // 展开体按原时序保留原卡：摘要行分别对应两段思考
    expect(blocks[0]?.textContent).toContain("第一段思考");
    expect(blocks[1]?.textContent).toContain("第二段思考");
    // 原卡仍各自可开合，全文按需挂载
    fireEvent.click(within(blocks[0]!).getByTestId("thinking-toggle"));
    // 受控 <details> 的 toggle 事件在原生开合后派发，再 flush 一次渲染
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByTestId("thinking-content").textContent).toContain(
      "第一段长尾"
    );
  });

  it("单张已完成思考卡不渲染锚点，维持现有卡片", () => {
    render(
      <MessageStream
        items={[userMessage(), think("single-t", "fold-turn-single", 0)]}
        taskId="single-task"
      />
    );
    expect(screen.queryByTestId("thinking-fold")).toBeNull();
    expect(screen.getAllByTestId("thinking-block")).toHaveLength(1);
  });

  it("流式思考卡单独实时显示，结束后同轮达到两张才出现锚点", () => {
    const streaming: MessageSegment[] = [
      userMessage(),
      think("st1", "fold-turn-stream", 0, { endedAt: 500 }),
      think("st2", "fold-turn-stream", 1_000, { streaming: true }),
    ];
    const view = render(
      <MessageStream items={streaming} taskId="stream-task" />
    );
    expect(screen.queryByTestId("thinking-fold")).toBeNull();
    const blocks = screen.getAllByTestId("thinking-block");
    expect(blocks).toHaveLength(2);
    // 流式卡保持现有实时展开形态；已完成的单卡收起
    expect(blocks[1]?.hasAttribute("open")).toBe(true);
    expect(blocks[0]?.hasAttribute("open")).toBe(false);

    view.rerender(
      <MessageStream
        items={[
          userMessage(),
          think("st1", "fold-turn-stream", 0, { endedAt: 500 }),
          think("st2", "fold-turn-stream", 1_000, { endedAt: 1_800 }),
        ]}
        taskId="stream-task"
      />
    );
    expect(screen.getByTestId("thinking-fold").getAttribute("data-count")).toBe(
      "2"
    );
    expect(screen.queryAllByTestId("thinking-block")).toHaveLength(0);

    // 锚点已成立时，新起的流式思考卡仍单独实时展开显示
    view.rerender(
      <MessageStream
        items={[
          userMessage(),
          think("st1", "fold-turn-stream", 0, { endedAt: 500 }),
          think("st2", "fold-turn-stream", 1_000, { endedAt: 1_800 }),
          think("st3", "fold-turn-stream", 2_000, { streaming: true }),
        ]}
        taskId="stream-task"
      />
    );
    expect(screen.getByTestId("thinking-fold").getAttribute("data-count")).toBe(
      "2"
    );
    const liveBlocks = screen.getAllByTestId("thinking-block");
    expect(liveBlocks).toHaveLength(1);
    expect(liveBlocks[0]?.hasAttribute("open")).toBe(true);
    expect(liveBlocks[0]?.textContent).toContain("思考中");
  });

  it("手动展开的锚点在流式更新中保持展开（按呈现轮次记忆，不自动回缩）", () => {
    const base: MessageSegment[] = [
      userMessage(),
      think("mf1", "fold-turn-memory", 0, { endedAt: 1_000 }),
      think("mf2", "fold-turn-memory", 2_000, { endedAt: 3_000 }),
    ];
    const view = render(<MessageStream items={base} taskId="memory-task" />);
    const toggle = screen.getByTestId("thinking-fold-toggle");
    fireEvent.click(toggle);
    expect(screen.getByTestId("thinking-fold-items")).toBeTruthy();

    // 流式追加第三段已完成思考卡：锚点数量更新但保持展开
    view.rerender(
      <MessageStream
        items={[
          ...base,
          think("mf3", "fold-turn-memory", 4_000, { endedAt: 5_000 }),
        ]}
        taskId="memory-task"
      />
    );
    expect(screen.getByTestId("thinking-fold").getAttribute("data-count")).toBe(
      "3"
    );
    expect(
      screen.getByTestId("thinking-fold-toggle").getAttribute("aria-expanded")
    ).toBe("true");
    expect(screen.getByTestId("thinking-fold-items")).toBeTruthy();
  });

  it("缺打点的段不计入用时，全部缺打点则不显示用时", () => {
    render(
      <MessageStream
        items={[
          userMessage(),
          think("nt1", "fold-turn-untimed", 0, { endedAt: 900 }),
          think("nt2", "fold-turn-untimed", 1_000),
        ]}
        taskId="untimed-task"
      />
    );
    expect(screen.getByTestId("thinking-fold-duration").textContent).toContain(
      "共 1 秒"
    );
    cleanup();
    render(
      <MessageStream
        items={[
          userMessage(),
          think("nt3", "fold-turn-untimed-all", undefined),
          think("nt4", "fold-turn-untimed-all", undefined),
        ]}
        taskId="untimed-all-task"
      />
    );
    expect(screen.getByTestId("thinking-fold")).toBeTruthy();
    expect(screen.queryByTestId("thinking-fold-duration")).toBeNull();
  });
});

describe("只看正文开关（ADR 0041 二期票 06）", () => {
  function think(
    id: string,
    at: number | undefined,
    extra: Partial<ThinkingSegment> = {}
  ): ThinkingSegment {
    return {
      kind: "thinking",
      id,
      seq: 1,
      turnId: "u1",
      responseId: "u1",
      content: `思考 ${id}`,
      at,
      ...extra,
    };
  }

  function assistant(
    id: string,
    content: string,
    at?: number,
    extra: Partial<AssistantSegment> = {}
  ): AssistantSegment {
    return {
      kind: "assistant",
      id,
      seq: 1,
      turnId: "u1",
      responseId: "u1",
      content,
      at,
      ...extra,
    };
  }

  function interaction(id: string): InteractionSegment {
    return {
      kind: "interaction",
      id,
      seq: 1,
      turnId: "u1",
      responseId: null,
      interaction: {
        request: {
          id: `approval-${id}`,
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
      },
    };
  }

  /**
   * 一轮完整过程：2 张思考卡（折叠锚点）、1 段中间正文、2 张同轮成功卡
   * （轮组）、1 张失败卡（常驻）、1 个交互问答（常驻）、最终正文。
   */
  function baseItems(): MessageSegment[] {
    return [
      userMessage(),
      think("t1", 1_000, { endedAt: 2_000 }),
      think("t2", 2_500, { endedAt: 3_000 }),
      assistant("mid", "中间正文", 3_100, { endedAt: 3_600 }),
      tool("c1", {
        toolRoundId: "r1",
        at: 4_000,
        endedAt: 4_500,
      }),
      tool("c2", {
        toolRoundId: "r1",
        at: 4_500,
        endedAt: 5_000,
      }),
      tool("fail", {
        toolRoundId: "r1",
        at: 5_100,
        endedAt: 5_500,
        isError: true,
        output: "命令执行失败",
      }),
      interaction("ask-1"),
      assistant("final", "最终正文", 6_000),
    ];
  }

  it("开启后过程收成一行摘要：失败卡/交互/最终正文常驻，摘要默认收起且可键盘展开", () => {
    render(
      <MessageStream items={baseItems()} taskId="final-text" finalTextOnly />
    );

    const summary = screen.getByTestId("process-summary");
    // 2 段思考 + 1 段中间正文 + 2 张轮组工具卡 = 5 段；失败卡/交互/最终正文不计
    expect(summary.getAttribute("data-count")).toBe("5");
    const toggle = within(summary).getByTestId("process-summary-toggle");
    expect(toggle.tagName).toBe("BUTTON");
    expect((toggle as HTMLButtonElement).type).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("过程 5 段");
    expect(toggle.textContent).toContain("共 3 秒");
    // 可聚焦（键盘可达）
    toggle.focus();
    expect(document.activeElement).toBe(toggle);

    // 过程段全部收起：思考锚点/中间正文/轮组不挂载；失败卡、交互、最终正文常驻
    expect(screen.queryByTestId("thinking-fold")).toBeNull();
    expect(screen.queryByTestId("process-text-block")).toBeNull();
    expect(screen.queryByTestId("tool-call-group")).toBeNull();
    const failed = screen.getByTestId("tool-call-card");
    expect(failed.textContent).toContain("命令执行失败");
    expect(screen.getByTestId("interaction-history")).toBeTruthy();
    expect(screen.getByTestId("message-assistant").textContent).toContain(
      "最终正文"
    );
    expect(screen.queryByText("中间正文")).toBeNull();

    // 展开摘要：完整过程序列按原样回归；摘要行保留为可再次收起的组头
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("thinking-fold")).toBeTruthy();
    expect(screen.getByTestId("process-text-block")).toBeTruthy();
    expect(screen.getAllByTestId("tool-call-group")).toHaveLength(1);
    expect(screen.getByTestId("interaction-history")).toBeTruthy();
    expect(screen.getByTestId("message-assistant").textContent).toContain(
      "最终正文"
    );
    expect(screen.getByTestId("process-summary")).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("thinking-fold")).toBeNull();
    expect(screen.queryByTestId("process-text-block")).toBeNull();
  });

  it("关闭开关后完全恢复票 02/03/05 的现行呈现", () => {
    const view = render(
      <MessageStream items={baseItems()} taskId="restore" finalTextOnly />
    );
    expect(screen.getByTestId("process-summary")).toBeTruthy();
    expect(screen.queryByTestId("thinking-fold")).toBeNull();

    view.rerender(<MessageStream items={baseItems()} taskId="restore" />);
    expect(screen.queryByTestId("process-summary")).toBeNull();
    expect(screen.getByTestId("thinking-fold")).toBeTruthy();
    expect(screen.getByTestId("process-text-block")).toBeTruthy();
    expect(screen.getAllByTestId("tool-call-group")).toHaveLength(1);
    expect(screen.getByTestId("interaction-history")).toBeTruthy();
    expect(screen.getByText("中间正文")).toBeTruthy();
  });

  it("没有可收起过程段时不渲染摘要（只有最终正文）", () => {
    render(
      <MessageStream
        items={[userMessage(), assistant("final", "只有最终正文", 0)]}
        taskId="final-only"
        finalTextOnly
      />
    );
    expect(screen.queryByTestId("process-summary")).toBeNull();
    expect(screen.getByText("只有最终正文")).toBeTruthy();
  });
});
