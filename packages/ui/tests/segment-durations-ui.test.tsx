import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MessageStream } from "../src/components/MessageStream";
import type {
  AssistantSegment,
  MessageSegment,
  SubagentSegment,
  ThinkingSegment,
  ToolCallSegment,
  UserSegment,
} from "../src/lib/task-view";

/**
 * 过程段耗时呈现（spec 用户故事 26「实时跳动 + 最终定格」）：
 * 工具卡 / 子代理卡 / 思考块 / 中间正文卡 / 工具组组头的耗时标记，
 * 以及活动段默认展开、完成自动收起的开合默认值（ADR 0015）。
 * Seam：renderToStaticMarkup（定格值与标记存在性；跳动节拍由
 * useTickingNow 的 interval 驱动，静态渲染只断言首帧）。
 */

let nextSeq = 0;

function userSeg(): UserSegment {
  return {
    kind: "user",
    id: "u1",
    seq: ++nextSeq,
    turnId: "u1",
    responseId: null,
    content: "跑一下",
    at: 1_000,
  };
}

function toolSeg(
  id: string,
  overrides: Partial<ToolCallSegment> = {}
): ToolCallSegment {
  return {
    kind: "tool-call",
    id,
    seq: ++nextSeq,
    turnId: "u1",
    responseId: null,
    at: 2_000,
    taskId: "s1",
    toolName: "read_file",
    arguments: '{"path":"a.txt"}',
    output: "输出",
    isError: false,
    running: false,
    ...overrides,
  };
}

function thinkingSeg(
  overrides: Partial<ThinkingSegment> = {}
): ThinkingSegment {
  return {
    kind: "thinking",
    id: "thinking-m1-1",
    seq: ++nextSeq,
    turnId: "u1",
    responseId: "m1",
    at: 1_500,
    content: "先看配置",
    ...overrides,
  };
}

function textSeg(
  id: string,
  overrides: Partial<AssistantSegment> = {}
): AssistantSegment {
  return {
    kind: "assistant",
    id,
    seq: ++nextSeq,
    turnId: "u1",
    responseId: "m1",
    at: 3_000,
    content: `正文 ${id}`,
    ...overrides,
  };
}

function subagentSeg(
  overrides: Partial<SubagentSegment> = {}
): SubagentSegment {
  return {
    kind: "subagent",
    id: "sa-1",
    seq: ++nextSeq,
    turnId: "u1",
    responseId: null,
    toolCallId: "delegate-1",
    task: "调研",
    state: "done",
    startedAt: "2026-11-12T08:00:00.000Z",
    endedAt: "2026-11-12T08:00:30.000Z",
    report: "报告",
    ok: true,
    tools: [],
    ...overrides,
  };
}

function streamOf(items: MessageSegment[]): string {
  return renderToStaticMarkup(
    createElement(MessageStream, { items, taskId: "s1" })
  );
}

describe("工具卡耗时：运行中跳动、完成定格、无打点省略", () => {
  it("完成态显示定格耗时（endedAt - startedAt）", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { startedAt: 2_000, endedAt: 14_000 }),
    ]);
    expect(html).toContain('data-testid="tool-call-duration"');
    expect(html).toContain("12.0 秒");
  });

  it("运行中显示实时耗时（startedAt 起，首帧即有数字）", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { running: true, startedAt: Date.now() - 3_000 }),
    ]);
    expect(html).toContain('data-testid="tool-call-duration"');
    expect(html).toMatch(/data-testid="tool-call-duration"[^<]*>[\d.]+ 秒/);
  });

  it("恢复的历史卡无 endedAt 打点：不显示耗时", () => {
    const html = streamOf([userSeg(), toolSeg("c1", { startedAt: 2_000 })]);
    expect(html).not.toContain('data-testid="tool-call-duration"');
  });
});

describe("思考块与中间正文段耗时：收敛定格", () => {
  it("思考收敛后摘要行显示定格耗时", () => {
    const html = streamOf([userSeg(), thinkingSeg({ endedAt: 4_500 })]);
    expect(html).toContain('data-testid="thinking-duration"');
    expect(html).toContain("3 秒");
  });

  it("中间正文卡（过程段）摘要行显示定格耗时，最终正文不显示", () => {
    const html = streamOf([
      userSeg(),
      textSeg("text-m1-1", { endedAt: 6_000 }),
      textSeg("text-m1-2", { completedAt: 9_000 }),
    ]);
    expect(html).toContain('data-testid="process-text-duration"');
    expect(html.match(/process-text-duration/g)?.length).toBe(1);
    expect(html).toContain("3 秒");
  });
});

describe("工具卡默认单行与中间正文卡开合（ADR 0015/0036）", () => {
  it("运行中的工具卡默认收起（参数与输出详情不挂载）", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { running: true, startedAt: Date.now() - 1_000 }),
    ]);
    expect(html).not.toContain('data-testid="tool-call-output"');
    expect(html).not.toContain('data-testid="tool-call-arguments"');
    expect(html).toContain('aria-expanded="false"');
  });

  it("完成的工具卡默认收起（输出区不在 HTML 中）", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { startedAt: 2_000, endedAt: 3_000 }),
    ]);
    expect(html).not.toContain('data-testid="tool-call-output"');
  });

  it("被隔断的中间正文以折叠卡呈现：默认收起，摘要行带定格耗时", () => {
    const html = streamOf([
      userSeg(),
      textSeg("text-m1-1", { endedAt: 6_000 }),
      toolSeg("c1", { startedAt: 7_000, endedAt: 9_000 }),
      textSeg("text-m1-2", { completedAt: 12_000 }),
    ]);
    const block = html.match(
      /<details[^>]*data-testid="process-text-block"[^>]*>/
    )?.[0];
    expect(block).toBeDefined();
    expect(block).not.toContain('open=""');
    expect(html).toContain('data-testid="process-text-summary"');
    expect(html).toContain('data-testid="process-text-duration"');
    expect(html).toContain("正文 text-m1-1");
  });

  it("流式中的正文仍是气泡（隔断前它是轮内最后一段正文），不渲染过程卡", () => {
    const html = streamOf([
      userSeg(),
      textSeg("text-m1-1", { streaming: true }),
    ]);
    expect(html).not.toContain('data-testid="process-text-block"');
    expect(html).toContain('data-testid="assistant-content"');
  });
});

describe("工具组与子代理卡耗时", () => {
  it("同名连续工具组组头显示跨度汇总（首段开始 → 末段结束）", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { startedAt: 2_000, endedAt: 5_000 }),
      toolSeg("c2", { startedAt: 6_000, endedAt: 9_000 }),
    ]);
    expect(html).toContain('data-testid="tool-call-group"');
    expect(html).toContain('data-testid="tool-call-group-duration"');
    expect(html).toContain("7 秒");
  });

  it("子代理卡完成态显示定格总耗时（startedAt → endedAt）", () => {
    const html = streamOf([userSeg(), subagentSeg()]);
    expect(html).toContain('data-testid="subagent-elapsed"');
    expect(html).toContain("00:30");
  });

  it("恢复的完成态子代理卡无起止对：不显示耗时", () => {
    const html = streamOf([
      userSeg(),
      subagentSeg({ startedAt: null, endedAt: null }),
    ]);
    expect(html).not.toContain('data-testid="subagent-elapsed"');
  });
});

describe("流式指示唯一性（多转圈回归的呈现侧）", () => {
  it("已收敛的思考/正文段不再渲染 spinner，流式段不再内联转圈（统一到底部运行行）", () => {
    const html = streamOf([
      userSeg(),
      thinkingSeg({ endedAt: 2_500 }),
      textSeg("text-m1-1", { endedAt: 4_000 }),
      toolSeg("c1", { startedAt: 4_000, endedAt: 6_000, running: false }),
      textSeg("text-m1-2", { streaming: true }),
    ]);
    // 流内（气泡/思考内容）零 generating-spinner；宿主执行态的唯一转圈
    // 在消息流底部「运行中」行（下一用例）
    expect(html).not.toContain('data-testid="running-indicator"');
    expect(html.match(/generating-spinner/g)?.length ?? 0).toBe(0);
  });

  it("底部运行行：宿主执行态显示唯一 spinner + 运行中 + 工时（模型未输出也显示）", () => {
    const html = renderToStaticMarkup(
      createElement(MessageStream, {
        items: [userSeg()],
        taskId: "s1",
        streaming: true,
        runStartedAt: Date.now() - 65_000,
      })
    );
    expect(html).toContain('data-testid="running-indicator"');
    expect(html).toContain('data-testid="running-label"');
    expect(html.match(/generating-spinner/g)?.length).toBe(1);
    // 工时取整有渲染延迟容差，只断言「1 分 N 秒」形态
    expect(html).toMatch(/data-testid="running-elapsed"[^<]*>1 分 \d+ 秒/);
  });

  it("底部运行行：runStartedAt 缺位时只显示状态不显示工时", () => {
    const html = renderToStaticMarkup(
      createElement(MessageStream, {
        items: [userSeg()],
        taskId: "s1",
        streaming: true,
      })
    );
    expect(html).toContain("运行中");
    expect(html).not.toContain('data-testid="running-elapsed"');
  });

  it("底部运行行：/compact 压缩期间由压缩指示表达进行中，不重复显示", () => {
    const html = renderToStaticMarkup(
      createElement(MessageStream, {
        items: [userSeg()],
        taskId: "s1",
        streaming: true,
        runStartedAt: Date.now(),
        compacting: true,
      })
    );
    expect(html).not.toContain('data-testid="running-indicator"');
    expect(html).toContain('data-testid="compacting-indicator"');
  });
});

describe("拟议方案的审阅入口", () => {
  it("同一响应的多个正文段保留历史方案，只给最后完整方案实施入口", () => {
    const markup = renderToStaticMarkup(
      createElement(MessageStream, {
        items: [
          userSeg(),
          textSeg("old-plan", {
            collaborationMode: "plan",
            content: "<proposed_plan>\n早期方案\n</proposed_plan>\n",
          }),
          toolSeg("investigate"),
          textSeg("latest-plan", {
            collaborationMode: "plan",
            content: "<proposed_plan>\n最终方案\n</proposed_plan>",
            completedAt: 4000,
          }),
        ],
        canImplementPlan: true,
        onImplementPlan: () => {},
      })
    );
    expect(markup.match(/data-testid="proposed-plan"/g)).toHaveLength(2);
    expect(markup.match(/data-testid="implement-plan"/g)).toHaveLength(1);
    expect(markup.indexOf('data-testid="implement-plan"')).toBeGreaterThan(
      markup.indexOf("最终方案")
    );
  });
});
