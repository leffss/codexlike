// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
afterEach(cleanup);
import type { StoredMessage, TaskEvent } from "@codexlike/agent-core";
import { MessageStream } from "../src/components/MessageStream";
import {
  applyTaskEvent,
  initialTranscript,
  type MessageSegment,
} from "../src/lib/task-view";

const user: StoredMessage = {
  id: "u1",
  taskId: "t1",
  role: "user",
  content: "设计方案",
  createdAt: "2026-12-02T00:00:00Z",
  collaborationMode: "plan",
};
const call = {
  id: "c1",
  taskId: "t1",
  toolName: "read_file",
  arguments: '{"path":"a.txt"}',
  output: "结果",
  isError: false,
  createdAt: "2026-12-02T00:00:01Z",
};
function html(items: MessageSegment[], streaming = false) {
  return renderToStaticMarkup(
    createElement(MessageStream, {
      items,
      streaming,
      canImplementPlan: true,
      onImplementPlan: () => {},
    })
  );
}
function start() {
  const events: TaskEvent[] = [
    { type: "user-message", message: user },
    { type: "assistant-start", messageId: "a1", collaborationMode: "plan" },
  ];
  const items: MessageSegment[] = [];
  return events.reduce((items, event) => applyTaskEvent(items, event), items);
}

describe("公开任务事件到方案审阅", () => {
  it.each(["tool", "reasoning"])(
    "方案跨 %s 段时，流式和完成后保持正文时序并给出唯一实施入口",
    (separator) => {
      let items = start();
      const prefix = "<proposed_plan>\n第一部分\n";
      const suffix = "第二部分\n</proposed_plan>";
      items = applyTaskEvent(items, {
        type: "assistant-delta",
        messageId: "a1",
        delta: prefix,
      });
      expect(html(items, true)).toContain("正在拟定方案");
      items =
        separator === "tool"
          ? applyTaskEvent(applyTaskEvent(items, { type: "tool-call", call }), {
              type: "tool-result",
              call,
            })
          : applyTaskEvent(items, {
              type: "assistant-reasoning",
              messageId: "a1",
              delta: "继续调查",
            });
      items = applyTaskEvent(items, {
        type: "assistant-delta",
        messageId: "a1",
        delta: suffix,
      });
      const running = html(items, true);
      expect(running).not.toContain("implement-plan");
      expect(running).not.toContain("&lt;/proposed_plan&gt;");
      const message: StoredMessage = {
        ...user,
        id: "a1",
        role: "assistant",
        content: prefix + suffix,
      };
      items = applyTaskEvent(items, { type: "assistant-done", message });
      const onImplementPlan = vi.fn();
      const view = render(
        createElement(MessageStream, {
          items,
          canImplementPlan: true,
          onImplementPlan,
        })
      );
      fireEvent.click(view.getByTestId("implement-plan"));
      expect(onImplementPlan).toHaveBeenCalledExactlyOnceWith("a1");
      const done = html(items);
      expect(done.match(/data-testid="implement-plan"/g)).toHaveLength(1);
      const marker =
        separator === "tool"
          ? 'data-testid="tool-call-card"'
          : 'data-testid="thinking-block"';
      // 正文仍在事件发生的位置，方案没有挪到工具/思考的另一侧。
      expect(done.indexOf("第一部分")).toBeLessThan(done.indexOf(marker));
      expect(done.indexOf(marker)).toBeLessThan(done.indexOf("第二部分"));
      expect(done).not.toContain("&lt;/proposed_plan&gt;");
      const restored = html(
        initialTranscript([
          { kind: "message", message: user },
          { kind: "message", message },
        ])
      );
      expect(restored.match(/data-testid="implement-plan"/g)).toHaveLength(1);
      expect(restored).toContain("第一部分");
      expect(restored).toContain("第二部分");
    }
  );

  it("块内 Markdown 围栏跨工具段时保留语言和标签示例，实施入口仅绑定真正闭合的最新方案", () => {
    let items = start();
    const prefix = "<proposed_plan>\n```xml\n示例开始\n";
    const suffix = "</proposed_plan>\n```\n方案结尾\n</proposed_plan>";
    items = applyTaskEvent(items, {
      type: "assistant-delta",
      messageId: "a1",
      delta: prefix,
    });
    items = applyTaskEvent(items, { type: "tool-call", call });
    items = applyTaskEvent(items, { type: "tool-result", call });
    items = applyTaskEvent(items, {
      type: "assistant-delta",
      messageId: "a1",
      delta: suffix,
    });
    items = applyTaskEvent(items, {
      type: "assistant-done",
      message: {
        ...user,
        id: "a1",
        role: "assistant",
        content: prefix + suffix,
      },
    });
    const markup = html(items);
    expect(markup.match(/data-testid="implement-plan"/g)).toHaveLength(1);
    expect(markup).toContain("方案结尾");
    expect(markup.match(/language-xml/g)).toHaveLength(2);
    const restored = html(
      initialTranscript([
        { kind: "message", message: user },
        {
          kind: "message",
          message: {
            ...user,
            id: "a1",
            role: "assistant",
            content: prefix + suffix,
          },
        },
      ])
    );
    expect(restored.match(/data-testid="implement-plan"/g)).toHaveLength(1);
    expect(restored).toContain("language-xml");
    expect(markup).toContain("proposed_plan");
    expect(markup.indexOf("implement-plan")).toBeGreaterThan(
      markup.indexOf("方案结尾")
    );
  });

  it("开闭标签本身跨段时不泄漏标记，闭合段提供实施入口，后续未完成方案使旧入口失效", () => {
    let items = start();
    const chunks = ["<proposed_", "plan>\n完整方案\n</proposed_", "plan>"];
    for (const [index, delta] of chunks.entries()) {
      if (index)
        items = applyTaskEvent(items, {
          type: "assistant-reasoning",
          messageId: "a1",
          delta: "想一想",
        });
      items = applyTaskEvent(items, {
        type: "assistant-delta",
        messageId: "a1",
        delta,
      });
      expect(html(items, true)).not.toContain("&lt;");
    }
    items = applyTaskEvent(items, {
      type: "assistant-done",
      message: {
        ...user,
        id: "a1",
        role: "assistant",
        content: chunks.join(""),
      },
    });
    expect(html(items).match(/data-testid="implement-plan"/g)).toHaveLength(1);
    items = applyTaskEvent(items, {
      type: "assistant-start",
      messageId: "a2",
      collaborationMode: "plan",
    });
    items = applyTaskEvent(items, {
      type: "assistant-delta",
      messageId: "a2",
      delta: "<proposed_plan>\n修订中",
    });
    expect(html(items)).not.toContain("implement-plan");
  });

  it("普通代码示例的围栏跨段时不把标签示例误认作方案", () => {
    let items = start();
    const prefix = "```xml\n";
    const suffix = "<proposed_plan>\n示例\n</proposed_plan>\n```";
    items = applyTaskEvent(items, {
      type: "assistant-delta",
      messageId: "a1",
      delta: prefix,
    });
    items = applyTaskEvent(items, { type: "tool-call", call });
    items = applyTaskEvent(items, { type: "tool-result", call });
    items = applyTaskEvent(items, {
      type: "assistant-delta",
      messageId: "a1",
      delta: suffix,
    });
    items = applyTaskEvent(items, {
      type: "assistant-done",
      message: {
        ...user,
        id: "a1",
        role: "assistant",
        content: prefix + suffix,
      },
    });
    expect(html(items)).not.toContain('data-testid="proposed-plan"');
    expect(html(items)).not.toContain("implement-plan");
  });
  it("Markdown 围栏行本身跨段时不丢语言、不把闭合围栏后的正文显示为代码", () => {
    let items = start();
    const chunks = [
      "<proposed_plan>\n```xm",
      "l\n示例正文\n``",
      "`\n方案结尾\n</proposed_plan>",
    ];
    for (const [index, delta] of chunks.entries()) {
      if (index)
        items = applyTaskEvent(items, {
          type: "assistant-reasoning",
          messageId: "a1",
          delta: "继续",
        });
      items = applyTaskEvent(items, {
        type: "assistant-delta",
        messageId: "a1",
        delta,
      });
    }
    items = applyTaskEvent(items, {
      type: "assistant-done",
      message: {
        ...user,
        id: "a1",
        role: "assistant",
        content: chunks.join(""),
      },
    });
    const markup = html(items);
    expect(markup).toContain('class="hljs language-xml"');
    expect(markup).toContain("<p>方案结尾</p>");
    expect(markup).not.toContain("``");
    expect(markup.match(/data-testid="implement-plan"/g)).toHaveLength(1);
  });
});
