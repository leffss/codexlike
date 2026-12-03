import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type {
  TaskEvent,
  StoredMessage,
  ToolCallRecord,
  TranscriptItem,
} from "@codexlike/agent-core";

import { applyTaskEvent, initialTranscript } from "../src/lib/task-view";
import { summarizeToolCall } from "../src/lib/tool-summary";
import { ToolCallCard } from "../src/components/ToolCallCard";

it("正常输出恰好提及保存故障文案时卡片仍显示完成", () => {
  const html = renderToStaticMarkup(
    createElement(ToolCallCard, {
      call: call({
        output: "操作已执行但详情保存失败是文档中的示例句",
        resultSaveStatus: "saved",
      }),
    })
  );
  expect(html).toContain("完成</span>");
  expect(html).not.toContain('text-warn-fg">操作已执行但详情保存失败');
});

it("有界参数预览的写入与补丁摘要使用原次计数", () => {
  expect(
    summarizeToolCall(
      "write_file",
      JSON.stringify({
        path: "target.txt",
        content: "部分…",
        _preview: { contentCharacters: 50000 },
      })
    )
  ).toBe("target.txt（50000 字符）");
  expect(
    summarizeToolCall(
      "apply_patch",
      JSON.stringify({
        patch: "*** Begin Patch\n*** Update File: target.txt\n-old\n+部…",
        _preview: { patchChangedLines: 2000 },
      })
    )
  ).toBe("target.txt 的补丁（2000 行变更）");
});

function stored(overrides: Partial<StoredMessage> = {}): StoredMessage {
  return {
    id: "m1",
    taskId: "s1",
    role: "user",
    content: "你好",
    createdAt: "2026-11-10T08:00:00.000Z",
    ...overrides,
  };
}

function call(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: "c1",
    taskId: "s1",
    toolName: "read_file",
    arguments: '{"path":"a.txt"}',
    output: "1\taaa",
    isError: false,
    createdAt: "2026-11-10T08:00:01.000Z",
    ...overrides,
  };
}

describe("initialTranscript（时间线 → 消息流初始状态）", () => {
  it("消息与工具卡片按时间顺序交错渲染", () => {
    const items: TranscriptItem[] = [
      { kind: "message", message: stored({ id: "m1", role: "user" }) },
      { kind: "tool-call", call: call() },
      {
        kind: "message",
        message: stored({
          id: "m2",
          role: "assistant",
          createdAt: "2026-11-10T08:00:02.000Z",
        }),
      },
    ];

    const view = initialTranscript(items);
    expect(view).toHaveLength(3);
    const tool = view.find((item) => item.kind === "tool-call");
    expect(tool).toMatchObject({
      kind: "tool-call",
      toolName: "read_file",
      output: "1\taaa",
      running: false,
    });
  });

  it("重启恢复：被中断的助手消息保留中断点标记（aborted → interrupted）", () => {
    const items: TranscriptItem[] = [
      {
        kind: "message",
        message: stored({ id: "m1", role: "user", content: "慢慢说" }),
      },
      {
        kind: "message",
        message: stored({
          id: "m2",
          role: "assistant",
          content: "被打断的部分",
          aborted: true,
          createdAt: "2026-11-10T08:00:02.000Z",
        }),
      },
    ];

    const view = initialTranscript(items);
    expect(view.at(-1)).toMatchObject({ id: "m2", interrupted: true });
  });
});

describe("applyTaskEvent（工具事件归并）", () => {
  it("tool-call 后卡片显示运行中，tool-result 填充输出并结束运行", () => {
    let state = applyTaskEvent([], {
      type: "user-message",
      message: stored({ role: "user" }),
    } satisfies TaskEvent);
    state = applyTaskEvent(state, {
      type: "assistant-start",
      messageId: "a1",
    });
    state = applyTaskEvent(state, {
      type: "tool-call",
      call: call({ output: "" }),
    });
    // 运行中：卡片排在最后，无输出
    const running = state.at(-1);
    expect(running).toMatchObject({
      kind: "tool-call",
      running: true,
      output: "",
    });

    state = applyTaskEvent(state, {
      type: "tool-result",
      call: call({ output: "已读 3 行" }),
    });
    const done = state.at(-1);
    expect(done).toMatchObject({
      kind: "tool-call",
      running: false,
      output: "已读 3 行",
    });
  });

  it("当前执行错过 tool-call 时由 tool-result 补齐卡片；旧执行由信封层隔离", () => {
    const state = applyTaskEvent([], {
      type: "tool-result",
      call: call({ id: "restored", output: "已读内容" }),
    });
    expect(state).toMatchObject([
      { kind: "tool-call", id: "restored", running: false, output: "已读内容" },
    ]);
  });
});

describe("summarizeToolCall（工具卡片参数摘要）", () => {
  it("各工具给出人可读摘要", () => {
    expect(summarizeToolCall("read_file", '{"path":"src/app.ts"}')).toBe(
      "src/app.ts"
    );
    expect(
      summarizeToolCall("write_file", '{"path":"a.txt","content":"hello"}')
    ).toBe("a.txt（5 字符）");
    expect(
      summarizeToolCall(
        "apply_patch",
        '{"patch":"*** Begin Patch\\n*** Update File: a\\n-x\\n+y\\n*** End Patch"}'
      )
    ).toBe("a 的补丁（2 行变更）");
    expect(summarizeToolCall("glob", '{"pattern":"**/*.ts"}')).toBe("**/*.ts");
    expect(summarizeToolCall("grep", '{"pattern":"TODO","path":"src"}')).toBe(
      "src 中搜 TODO"
    );
    expect(
      summarizeToolCall("run_terminal_command", '{"command":"pnpm test"}')
    ).toBe("$ pnpm test");
    expect(summarizeToolCall("web_search", '{"query":"tavily api 定价"}')).toBe(
      "搜「tavily api 定价」"
    );
  });

  it("超长命令截断；未知工具回退 JSON 摘要；坏 JSON 不抛错", () => {
    const long = summarizeToolCall(
      "run_terminal_command",
      `{"command":"${"x".repeat(100)}"}`
    );
    expect(long.length).toBeLessThanOrEqual(63);
    expect(long.endsWith("…")).toBe(true);

    expect(summarizeToolCall("mcp_tool", '{"a":1}')).toContain("a");
    expect(summarizeToolCall("read_file", "不是 json")).toBe("不是 json");

    // MCP 工具摘要（工单 12）：text 类字段优先，否则压缩 JSON
    expect(summarizeToolCall("mcp_fake_echo", '{"text":"你好"}')).toBe(
      "MCP mcp_fake_echo：你好"
    );
    expect(summarizeToolCall("mcp_fake_x", '{"n":1}')).toBe(
      'MCP mcp_fake_x {"n":1}'
    );
  });

  it("update_plan：中文统计摘要与工具执行输出同口径（票 03）", () => {
    // 期望值 = agent-core update-plan 工具执行输出的确切措辞（同口径）
    expect(
      summarizeToolCall(
        "update_plan",
        JSON.stringify({
          steps: [
            { content: "调研现有布局", status: "completed" },
            { content: "实现摘要分支", status: "in_progress" },
            { content: "补导出终态段", status: "pending" },
          ],
        })
      )
    ).toBe("工作计划已更新（共 3 项：1 已完成、1 进行中、1 待办）");
    // 全部完成 / 空桶组合照常统计
    expect(
      summarizeToolCall(
        "update_plan",
        JSON.stringify({
          steps: [{ content: "唯一一步", status: "completed" }],
        })
      )
    ).toBe("工作计划已更新（共 1 项：1 已完成、0 进行中、0 待办）");
  });

  it("update_plan：steps 含非法 status 项时 N = 三态之和（与 agent-core 防御口径一致）", () => {
    // 非法 status 项不计入 N：不随 steps.length 虚高（口径收口 plan-view）
    expect(
      summarizeToolCall(
        "update_plan",
        JSON.stringify({
          steps: [
            { content: "合法项", status: "completed" },
            { content: "非法状态项", status: "done" },
          ],
        })
      )
    ).toBe("工作计划已更新（共 1 项：1 已完成、0 进行中、0 待办）");
  });

  it("update_plan：steps 非数组时回退压缩 JSON 摘要（不输出误导统计）", () => {
    expect(summarizeToolCall("update_plan", '{"steps":"x"}')).toBe(
      '{"steps":"x"}'
    );
  });

  it("浏览器五件工具给出人可读摘要", () => {
    expect(
      summarizeToolCall(
        "browser_navigate",
        '{"url":"https://example.com/docs"}'
      )
    ).toBe("https://example.com/docs");
    expect(summarizeToolCall("browser_click", '{"selector":"#submit"}')).toBe(
      "点击 #submit"
    );
    expect(
      summarizeToolCall("browser_type", '{"selector":"#q","text":"playwright"}')
    ).toBe("在 #q 输入 playwright");
    expect(summarizeToolCall("browser_screenshot", "{}")).toBe("整页截图");
    expect(summarizeToolCall("browser_read", "{}")).toBe("提取页面正文");
  });

  it("终端五件工具：command 原文或 sessionId / list 动作（ADR 0033 票 06）", () => {
    // spawn_terminal：参数只有可选初始命令（sessionId 在结果里）——
    // 有命令取 command 原文（与 run_terminal_command 同款 $ 形态），
    // 无命令（只启动空闲 shell）给动作摘要
    expect(summarizeToolCall("spawn_terminal", '{"command":"pnpm test"}')).toBe(
      "$ pnpm test"
    );
    expect(summarizeToolCall("spawn_terminal", "{}")).toBe("启动终端会话");
    // write：命令原文 + sessionId 关联（05 票 Comments：command 原文 +
    // sessionId 串起后续调用）
    expect(
      summarizeToolCall(
        "terminal_write",
        '{"sessionId":"ts-1","command":"y\\n"}'
      )
    ).toBe("写入 ts-1：$ y");
    // read：sessionId 动作；wait=true 标注阻塞等待
    expect(summarizeToolCall("terminal_read", '{"sessionId":"ts-1"}')).toBe(
      "读取 ts-1 的新输出"
    );
    expect(
      summarizeToolCall("terminal_read", '{"sessionId":"ts-1","wait":true}')
    ).toBe("读取 ts-1（等待新输出）");
    // kill：sessionId 动作
    expect(summarizeToolCall("terminal_kill", '{"sessionId":"ts-1"}')).toBe(
      "终止 ts-1"
    );
    // list：无参数动作；includeExited 标注回看范围
    expect(summarizeToolCall("terminal_list", "{}")).toBe("查看终端会话");
    expect(summarizeToolCall("terminal_list", '{"includeExited":true}')).toBe(
      "查看终端会话（含已退出）"
    );
  });
});
