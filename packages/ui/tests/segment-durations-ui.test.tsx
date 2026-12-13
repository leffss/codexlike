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

describe("工具轮次组头（ADR 0041 票 02）", () => {
  it("同轮已完成的卡收成一个默认收起的组头，文案含轮次序号与调用数", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", {
        toolRoundId: "r1",
        startedAt: 2_000,
        endedAt: 5_000,
      }),
      toolSeg("c2", {
        toolRoundId: "r1",
        toolName: "grep",
        startedAt: 6_000,
        endedAt: 9_000,
      }),
    ]);
    expect(html).toContain('data-testid="tool-call-group"');
    expect(html).toContain("第 1 轮工具调用 · 2 个调用");
    // 组内所有卡都有起止时刻：组头跨度 = max(endedAt) - min(startedAt)
    expect(html).toContain('data-testid="tool-call-group-duration"');
    expect(html).toContain("7 秒");
    // 组默认收起：组头可开合，展开体与原卡不在首帧
    expect(html).toContain('data-testid="tool-call-group-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-testid="tool-call-group-items"');
    expect(html).not.toContain('data-testid="tool-call-card"');
  });

  it("恢复形态（无 endedAt）不显示组头用时；缺一张卡的结束时刻也省略", () => {
    const restored = streamOf([
      userSeg(),
      toolSeg("c1", { toolRoundId: "r1", startedAt: 2_000 }),
      toolSeg("c2", { toolRoundId: "r1", startedAt: 3_000 }),
    ]);
    expect(restored).toContain("第 1 轮工具调用 · 2 个调用");
    expect(restored).not.toContain('data-testid="tool-call-group-duration"');

    const partial = streamOf([
      userSeg(),
      toolSeg("c3", { toolRoundId: "r2", startedAt: 2_000, endedAt: 5_000 }),
      toolSeg("c4", { toolRoundId: "r2", startedAt: 6_000 }),
    ]);
    expect(partial).not.toContain('data-testid="tool-call-group-duration"');
  });

  it("组内打点倒挂时组头用时夹 0（不渲染负值）", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", {
        toolRoundId: "r1",
        startedAt: 5_000,
        endedAt: 2_000,
      }),
      toolSeg("c2", {
        toolRoundId: "r1",
        startedAt: 6_000,
        endedAt: 3_000,
      }),
    ]);
    expect(html).toContain("第 1 轮工具调用 · 2 个调用");
    expect(html).toContain('data-testid="tool-call-group-duration"');
    expect(html).toContain(">0 秒</span>");
  });

  it("单调用轮次直接显示原卡，不套组头；旧数据的同类相邻组头不变", () => {
    const singleRound = streamOf([
      userSeg(),
      toolSeg("c1", { toolRoundId: "r1", startedAt: 2_000, endedAt: 5_000 }),
    ]);
    expect(singleRound).not.toContain('data-testid="tool-call-group"');
    expect(singleRound).toContain('data-testid="tool-call-card"');
    expect(singleRound).toContain(">读取文件</span>");
    expect(singleRound).not.toContain("第 1 轮工具调用");

    const legacy = streamOf([
      userSeg(),
      toolSeg("c2", { startedAt: 2_000, endedAt: 5_000 }),
      toolSeg("c3", { startedAt: 6_000, endedAt: 9_000 }),
    ]);
    expect(legacy).toContain('data-testid="tool-call-group-name"');
    expect(legacy).toContain(">读取文件</span>");
    expect(legacy).not.toContain("轮工具调用");
  });

  it("外部 MCP 工具卡保留原名", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("m1", { toolName: "mcp_docs_read_file" }),
    ]);
    expect(html).toContain(">mcp_docs_read_file</span>");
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

/** 轮组组头位置（按出现顺序） */
function roundHeaderPositions(html: string): number[] {
  return [...html.matchAll(/data-testid="tool-call-group"/g)].map(
    (match) => match.index ?? 0
  );
}

/** 两个轮组组头之间夹着一个边界段（时序原位） */
function expectBetweenHeaders(html: string, boundaryTestId: string): void {
  const headers = roundHeaderPositions(html);
  expect(headers).toHaveLength(2);
  const boundary = html.indexOf(`data-testid="${boundaryTestId}"`);
  expect(boundary).toBeGreaterThan(headers[0] ?? 0);
  expect(boundary).toBeLessThan(headers[1] ?? 0);
}

describe("工具轮次组的边界段呈现（ADR 0041 票 03）", () => {
  it("失败卡单行常驻可见，夹在同轮前后两组之间，组头序号重复", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { toolRoundId: "r1" }),
      toolSeg("c2", { toolRoundId: "r1" }),
      toolSeg("fail", {
        toolRoundId: "r1",
        isError: true,
        output: "命令执行失败",
      }),
      toolSeg("c3", { toolRoundId: "r1" }),
      toolSeg("c4", { toolRoundId: "r1" }),
    ]);
    // 同一工具轮次被失败卡切成的两组同号
    expect(html.match(/第 1 轮工具调用 · 2 个调用/g)).toHaveLength(2);
    expect(html.match(/data-round-number="1"/g)).toHaveLength(2);
    // 组默认收起：只有失败卡以原卡单行呈现，且带失败状态
    expect(html.match(/data-testid="tool-call-card"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="tool-call-status"');
    expect(html).toContain("失败：");
    expect(html).not.toContain('data-testid="tool-call-group-items"');
    // 失败卡时序原位：在两个组头之间
    expectBetweenHeaders(html, "tool-call-card");
  });

  it("terminal_read 锚点独立可展开，夹在同轮前后两组之间且自身不出现轮组头", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { toolRoundId: "r1" }),
      toolSeg("c2", { toolRoundId: "r1" }),
      toolSeg("rd1", {
        toolName: "terminal_read",
        arguments: JSON.stringify({ sessionId: "s-a" }),
        toolRoundId: "r1",
      }),
      toolSeg("c3", { toolRoundId: "r1" }),
      toolSeg("c4", { toolRoundId: "r1" }),
    ]);
    expect(html.match(/第 1 轮工具调用 · 2 个调用/g)).toHaveLength(2);
    expect(html).toContain('data-testid="terminal-read-marker"');
    expect(html).toContain("读取终端「s-a」· 1 次");
    expect(html).not.toContain('data-testid="tool-call-card"');
    expectBetweenHeaders(html, "terminal-read-marker");
  });

  it("update_plan 每次更新独立标记行，夹在同轮前后两组之间", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { toolRoundId: "r1" }),
      toolSeg("c2", { toolRoundId: "r1" }),
      toolSeg("p1", {
        toolName: "update_plan",
        arguments: JSON.stringify([{ content: "一步", status: "in_progress" }]),
        toolRoundId: "r1",
      }),
      toolSeg("c3", { toolRoundId: "r1" }),
      toolSeg("c4", { toolRoundId: "r1" }),
    ]);
    expect(html.match(/第 1 轮工具调用 · 2 个调用/g)).toHaveLength(2);
    expect(html.match(/data-testid="plan-marker-row"/g)).toHaveLength(1);
    expect(html).not.toContain('data-testid="tool-call-card"');
    expectBetweenHeaders(html, "plan-marker-row");
  });

  it("子代理标记行夹在同轮前后两组之间", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { toolRoundId: "r1" }),
      toolSeg("c2", { toolRoundId: "r1" }),
      subagentSeg(),
      toolSeg("c3", { toolRoundId: "r1" }),
      toolSeg("c4", { toolRoundId: "r1" }),
    ]);
    expect(html.match(/第 1 轮工具调用 · 2 个调用/g)).toHaveLength(2);
    expect(html).toContain('data-testid="subagent-stream-marker"');
    expect(html).not.toContain('data-testid="tool-call-card"');
    expectBetweenHeaders(html, "subagent-stream-marker");
  });

  it("思考段夹在同轮前后两组之间", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { toolRoundId: "r1" }),
      toolSeg("c2", { toolRoundId: "r1" }),
      thinkingSeg(),
      toolSeg("c3", { toolRoundId: "r1" }),
      toolSeg("c4", { toolRoundId: "r1" }),
    ]);
    expect(html.match(/第 1 轮工具调用 · 2 个调用/g)).toHaveLength(2);
    expect(html).toContain('data-testid="thinking-block"');
    expect(html).not.toContain('data-testid="tool-call-card"');
    expectBetweenHeaders(html, "thinking-block");
  });

  it("普通终端工具（spawn_terminal / terminal_write）照常收成轮组", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1", { toolName: "spawn_terminal", toolRoundId: "r1" }),
      toolSeg("c2", { toolName: "terminal_write", toolRoundId: "r1" }),
    ]);
    expect(html).toContain("第 1 轮工具调用 · 2 个调用");
    expect(html.match(/data-testid="tool-call-group"/g)).toHaveLength(1);
  });

  it("旧数据同类组的失败卡保持旧组形态（含失败提示），不按新规则析出", () => {
    const html = streamOf([
      userSeg(),
      toolSeg("c1"),
      toolSeg("c2", { isError: true }),
      toolSeg("c3"),
    ]);
    expect(html).toContain('data-testid="tool-call-group"');
    expect(html).toContain('data-testid="tool-call-group-name"');
    expect(html).toContain('data-testid="tool-call-group-error"');
    expect(html).not.toContain("轮工具调用");
    expect(html).not.toContain('data-testid="tool-call-card"');
  });
});
