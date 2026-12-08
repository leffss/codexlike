// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import type {
  CompactCheckpointRecord,
  StoredMessage,
  ToolCallRecord,
  TranscriptItem,
} from "@codexlike/agent-core";

import { MessageStream } from "../src/components/MessageStream";
import {
  applyTaskEvent,
  initialTranscript,
  type MessageSegment,
} from "../src/lib/task-view";
import { groupTurns, isHideableProcessItem } from "../src/lib/turn-view";
import { taskExportFileName, taskExportMarkdown } from "../src/lib/task-export";

afterEach(cleanup);

function makeCheckpoint(
  overrides: Partial<CompactCheckpointRecord> = {}
): CompactCheckpointRecord {
  return {
    id: "cp-1",
    taskId: "t1",
    trigger: "manual",
    focus: "重点保留鉴权排查结论",
    summary: [
      "## 目标与用户约束",
      "- 修复登录 401 问题",
      "",
      "## 已完成工作与关键产物",
      "- 已排查 `src/auth.ts`",
      "",
      "## 关键决策与已排除路径",
      "- 排除 cookie 过期假说",
      "",
      "## 未决事项与下一步",
      "- 补写 token 刷新单测",
    ].join("\n"),
    retainedFrom: { boundary: "turn", messageId: "u2" },
    afterMessageId: "a2",
    messagesCompacted: 2,
    toolRoundsCompacted: 1,
    keptRounds: 1,
    contextTokensBefore: 12_400,
    contextTokensAfter: 3_100,
    createdAt: "2026-12-08T08:05:00.000Z",
    ...overrides,
  };
}

function makeMessage(
  overrides: Partial<StoredMessage> &
    Pick<StoredMessage, "id" | "role" | "content">
): StoredMessage {
  return {
    taskId: "t1",
    createdAt: "2026-12-08T08:00:00.000Z",
    ...overrides,
  };
}

function makeToolCall(
  overrides: Partial<ToolCallRecord> & Pick<ToolCallRecord, "id" | "toolName">
): ToolCallRecord {
  return {
    taskId: "t1",
    arguments: '{"path":"src/auth.ts"}',
    output: "ok",
    isError: false,
    createdAt: "2026-12-08T08:00:02.000Z",
    ...overrides,
  };
}

describe("压缩检查点内联呈现、只看正文可见性、计划模式保留与旧归档兼容（ADR 0047，票 01）", () => {
  it("跨轮检查点在真实发生位置单行收起渲染，上方历史轮次与工具过程段原样保留，点击展开显示四栏摘要与重点保留标签并记忆开合", () => {
    const checkpoint = makeCheckpoint({ id: "cp-manual-mem" });
    const history: TranscriptItem[] = [
      {
        kind: "message",
        message: makeMessage({
          id: "u1",
          role: "user",
          content: "第1轮排查问题",
          createdAt: "2026-12-08T08:00:01.000Z",
        }),
      },
      {
        kind: "tool-call",
        call: makeToolCall({
          id: "tc-1",
          toolName: "read_file",
          toolRoundId: "r-1",
        }),
      },
      {
        kind: "message",
        message: makeMessage({
          id: "a1",
          role: "assistant",
          content: "第1轮排查回复",
          reasoning: "先看 auth.ts 逻辑",
          createdAt: "2026-12-08T08:00:03.000Z",
        }),
      },
      { kind: "compact-checkpoint", checkpoint },
      {
        kind: "message",
        message: makeMessage({
          id: "u2",
          role: "user",
          content: "检查点后第2轮问题",
          createdAt: "2026-12-08T08:06:00.000Z",
        }),
      },
      {
        kind: "message",
        message: makeMessage({
          id: "a2",
          role: "assistant",
          content: "检查点后第2轮回复",
          createdAt: "2026-12-08T08:06:01.000Z",
        }),
      },
    ];
    const items = initialTranscript(history);
    const { unmount } = render(
      createElement(MessageStream, { items, taskId: "t1" })
    );

    // 原始两轮消息与工具卡/思考块全部保留在时间线中
    expect(
      screen.getAllByTestId("message-user").map((n) => n.textContent)
    ).toEqual(["第1轮排查问题", "检查点后第2轮问题"]);
    expect(screen.getByTestId("tool-call-card")).toBeTruthy();
    expect(screen.getByTestId("thinking-block")).toBeTruthy();

    // 检查点默认单行折叠，展示触发方式、归纳范围与前后 token 变化，绝不渲染旧版原文加载钮
    const card = screen.getByTestId("compact-checkpoint");
    expect(card.getAttribute("data-trigger")).toBe("manual");
    expect(screen.getByTestId("compact-checkpoint-trigger").textContent).toBe(
      "手动压缩"
    );
    expect(
      screen.getByTestId("compact-checkpoint-scope").textContent
    ).toContain("已归纳 2 条消息");
    expect(
      screen.getByTestId("compact-checkpoint-tokens").textContent
    ).toContain("12,400 → 3,100 tokens");
    expect(screen.queryByTestId("compact-checkpoint-content")).toBeNull();
    expect(screen.queryByTestId("compact-load-originals")).toBeNull();

    // 点击展开：显示重点保留说明与四栏摘要 Markdown
    fireEvent.click(screen.getByTestId("compact-checkpoint-toggle"));
    expect(
      screen.getByTestId("compact-checkpoint-focus").textContent
    ).toContain("重点保留鉴权排查结论");
    expect(
      screen.getByTestId("compact-checkpoint-content").textContent
    ).toContain("修复登录 401 问题");

    // 切换任务后重新挂载：手动展开状态被记忆
    unmount();
    render(createElement(MessageStream, { items, taskId: "t1" }));
    expect(screen.getByTestId("compact-checkpoint-content")).toBeTruthy();
  });

  it("「只看正文」模式下压缩检查点常驻可见（不被折进过程摘要），且回合内检查点保留在工具轮次之间", () => {
    const intraCheckpoint = makeCheckpoint({
      id: "cp-intra-1",
      trigger: "auto",
      focus: undefined,
      turnId: "u1",
      afterToolRoundId: "r-1",
      retainedFrom: {
        boundary: "intra-turn",
        turnMessageId: "u1",
        fromToolRoundId: "r-2",
      },
      toolRoundsCompacted: 3,
    });
    const history: TranscriptItem[] = [
      {
        kind: "message",
        message: makeMessage({
          id: "u1",
          role: "user",
          content: "执行长调查",
          createdAt: "2026-12-08T08:00:01.000Z",
        }),
      },
      {
        kind: "tool-call",
        call: makeToolCall({
          id: "tc-1",
          toolName: "read_file",
          toolRoundId: "r-1",
          createdAt: "2026-12-08T08:00:02.000Z",
        }),
      },
      { kind: "compact-checkpoint", checkpoint: intraCheckpoint },
      {
        kind: "tool-call",
        call: makeToolCall({
          id: "tc-2",
          toolName: "read_file",
          toolRoundId: "r-2",
          createdAt: "2026-12-08T08:00:04.000Z",
        }),
      },
      {
        kind: "message",
        message: makeMessage({
          id: "a1",
          role: "assistant",
          content: "调查完毕最终结论",
          createdAt: "2026-12-08T08:00:05.000Z",
        }),
      },
    ];
    const items = initialTranscript(history);
    // 回合内检查点归属 u1 同一轮
    const turns = groupTurns(items);
    expect(turns).toHaveLength(1);
    const cpSeg = items.find((seg) => seg.kind === "compact-checkpoint")!;
    expect(
      isHideableProcessItem({ kind: "passthrough", segment: cpSeg }, "a1")
    ).toBe(false);

    render(
      createElement(MessageStream, {
        items,
        taskId: "t1",
        finalTextOnly: true,
      })
    );
    // 过程工具卡已收进过程摘要行，但压缩检查点与最终正文常驻可见
    expect(screen.getByTestId("process-summary")).toBeTruthy();
    expect(screen.queryByTestId("tool-call-card")).toBeNull();
    expect(screen.getByTestId("compact-checkpoint")).toBeTruthy();
    expect(screen.getByTestId("compact-checkpoint-trigger").textContent).toBe(
      "自动压缩"
    );
    expect(
      screen.getByTestId("compact-checkpoint-scope").textContent
    ).toContain("回合内压缩");
    expect(screen.getByTestId("assistant-content").textContent).toContain(
      "调查完毕最终结论"
    );
  });

  it("计划模式完整方案后发生压缩检查点不作废「实施计划」按钮；旧版 compact-summary 保持只读分页兼容", async () => {
    const onImplementPlan = vi.fn();
    const items = initialTranscript([
      {
        kind: "message",
        message: makeMessage({
          id: "plan-u1",
          role: "user",
          content: "制定方案",
          collaborationMode: "plan",
        }),
      },
      {
        kind: "message",
        message: makeMessage({
          id: "plan-a1",
          role: "assistant",
          content: "<proposed_plan>\n第一步：加检查点表\n</proposed_plan>",
          collaborationMode: "plan",
          createdAt: "2026-12-08T08:00:02.000Z",
        }),
      },
      {
        kind: "compact-checkpoint",
        checkpoint: makeCheckpoint({
          id: "cp-after-plan",
          retainedFrom: { boundary: "turn", messageId: null },
        }),
      },
    ]);

    render(
      createElement(MessageStream, {
        items,
        taskId: "t1",
        canImplementPlan: true,
        onImplementPlan,
      })
    );
    const btn = screen.getByTestId("implement-plan");
    fireEvent.click(btn);
    expect(onImplementPlan).toHaveBeenCalledExactlyOnceWith("plan-a1");

    // 实时 compact-checkpoint 事件幂等追加
    const afterEvent = applyTaskEvent(items, {
      type: "compact-checkpoint",
      checkpoint: makeCheckpoint({ id: "cp-after-plan" }),
    });
    expect(
      afterEvent.filter((s) => s.kind === "compact-checkpoint")
    ).toHaveLength(1);

    // 存量旧任务 compact-summary 仍支持「查看压缩前原文」只读分页按钮
    cleanup();
    const legacyItems: MessageSegment[] = initialTranscript([
      {
        kind: "message",
        message: makeMessage({
          id: "legacy-sum-1",
          role: "compact-summary",
          content: "旧版归档摘要正文",
        }),
      },
    ]);
    render(createElement(MessageStream, { items: legacyItems, taskId: "t1" }));
    fireEvent.click(screen.getByTestId("compact-summary-toggle"));
    expect(
      (await screen.findByTestId("compact-summary-content")).textContent
    ).toContain("旧版归档摘要正文");
    expect(screen.getByTestId("compact-load-originals")).toBeTruthy();
  });

  it("taskExportMarkdown 按时间线完整导出检查点前后的轮次、过程段与检查点摘要，忽略临时 /status", () => {
    const items: MessageSegment[] = [
      ...initialTranscript([
        {
          kind: "message",
          message: makeMessage({
            id: "u1",
            role: "user",
            content: "第1轮排查",
            createdAt: "2026-12-08T08:00:01.000Z",
          }),
        },
        {
          kind: "tool-call",
          call: makeToolCall({
            id: "tc-1",
            toolName: "run_terminal_command",
            arguments: '{"command":"pnpm test"}',
            output: "FAIL auth.test.ts",
            isError: true,
            createdAt: "2026-12-08T08:00:02.000Z",
          }),
        },
        {
          kind: "message",
          message: makeMessage({
            id: "a1",
            role: "assistant",
            content: "定位到 401",
            reasoning: "思考 token 校验",
            createdAt: "2026-12-08T08:00:03.000Z",
          }),
        },
        {
          kind: "compact-checkpoint",
          checkpoint: makeCheckpoint({ id: "cp-exp-1" }),
        },
        {
          kind: "message",
          message: makeMessage({
            id: "u2",
            role: "user",
            content: "检查点后继续",
            createdAt: "2026-12-08T08:06:00.000Z",
          }),
        },
        {
          kind: "message",
          message: makeMessage({
            id: "a2",
            role: "assistant",
            content: "已修复并验证通过",
            createdAt: "2026-12-08T08:06:01.000Z",
          }),
        },
      ]),
      {
        kind: "status",
        id: "local-status-1",
        seq: 99,
        turnId: "u2",
        responseId: null,
        content: "本地临时状态不导出",
      },
    ];

    const md = taskExportMarkdown({ title: "登录 401 修复", items });
    expect(taskExportFileName("登录:401/修复")).toBe("登录-401-修复.md");
    expect(md).toContain("# 登录 401 修复");
    expect(md).toContain("第1轮排查");
    expect(md).toContain("run_terminal_command（失败）");
    expect(md).toContain("FAIL auth.test.ts");
    expect(md).toContain("思考 token 校验");
    expect(md).toContain("压缩检查点（手动压缩）");
    expect(md).toContain("重点保留：重点保留鉴权排查结论");
    expect(md).toContain("12400 → 3100 tokens");
    expect(md).toContain("已修复并验证通过");
    expect(md).not.toContain("本地临时状态不导出");
    // 严格保持时间线顺序：第1轮 < 检查点 < 第2轮
    expect(md.indexOf("第1轮排查")).toBeLessThan(
      md.indexOf("压缩检查点（手动压缩）")
    );
    expect(md.indexOf("压缩检查点（手动压缩）")).toBeLessThan(
      md.indexOf("已修复并验证通过")
    );
  });

  it("taskExportMarkdown 在 user 轮次包含文件引用路径（mentions）与已提交问答结果（questionAnswers）", () => {
    const items = initialTranscript([
      {
        kind: "message",
        message: makeMessage({
          id: "u-meta",
          role: "user",
          content: "请结合这两个文件核对方案",
          mentions: [
            { path: "src/auth.ts", content: "export const auth = true;" },
            { path: "docs/adr/0047.md", content: "# ADR" },
          ],
          questionAnswers: [
            {
              interactionId: "int-1",
              source: { kind: "main" },
              answers: [
                {
                  questionId: "q1",
                  question: "是否需要保留旧表只读兼容？",
                  status: "answered",
                  selectedOptions: ["保留只读兼容"],
                  text: "仅支持老任务分页回查",
                },
                {
                  questionId: "q2",
                  question: "是否同步迁移草稿？",
                  status: "skipped",
                  selectedOptions: [],
                  text: "",
                },
              ],
            },
          ],
          createdAt: "2026-12-08T08:00:01.000Z",
        }),
      },
    ]);

    const liveItems = applyTaskEvent(items, {
      type: "user-message",
      message: makeMessage({
        id: "u-live-meta",
        role: "user",
        content: "再看下配置文件",
        mentions: [{ path: "package.json", content: "{}" }],
        createdAt: "2026-12-08T08:02:00.000Z",
      }),
    });

    const md = taskExportMarkdown({
      title: "带元数据的任务",
      items: liveItems,
    });
    expect(md).toContain("文件引用：`src/auth.ts`、`docs/adr/0047.md`");
    expect(md).toContain("### 已提交问答");
    expect(md).toContain(
      "- 是否需要保留旧表只读兼容？：保留只读兼容 — 仅支持老任务分页回查"
    );
    expect(md).toContain("- 是否同步迁移草稿？：已跳过");
    expect(md).toContain("文件引用：`package.json`");
  });
});
