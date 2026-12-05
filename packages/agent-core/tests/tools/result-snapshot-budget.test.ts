import { describe, expect, it } from "vitest";
import {
  TOOL_RESULT_TEXT_BUDGET,
  captureToolResult,
  projectToolResult,
  readToolResultPage,
} from "../../src/tools/result-snapshot";
import type {
  ToolCallRecord,
  ToolResultSnapshot,
} from "../../src/tools/types";

describe("工具结果投影的完整 UTF-8 预算", () => {
  it("长错误结果在较低预算中仍保留位于正文中间的中文失败原因", () => {
    const output = `开头\n${"正文🙂".repeat(10000)}\n错误：来源拒绝访问，当前证据不足\n${"尾部🙂".repeat(10000)}\n结束`;
    const projected = projectToolResult(
      output,
      {
        ref: "00000000-0000-0000-0000-000000000001",
        outputBytes: Buffer.byteLength(output),
        argumentBytes: 0,
        completeness: "complete",
      },
      4000,
      { toolName: "browser_read", arguments: "{}", isError: true }
    );
    expect(Buffer.byteLength(projected)).toBeLessThanOrEqual(4000);
    expect(projected).toContain("错误：来源拒绝访问，当前证据不足");
    expect(projected).toContain("返回错误");
  });
  it.each([4000, 8192])(
    "多条证据、错误、来源和身份同时存在仍符合 %i 字节",
    (budget) => {
      const output = Array.from(
        { length: 12 },
        (_, index) => `${index + 1}\terror ${"evidence".repeat(1000)}`
      ).join("\n");
      const ref = "00000000-0000-0000-0000-000000000001";
      for (let sourceLength = 500; sourceLength <= 512; sourceLength++) {
        const projected = projectToolResult(
          output,
          {
            ref,
            outputBytes: Buffer.byteLength(output),
            argumentBytes: 0,
            completeness: "source-limited",
            sourceNote: "s".repeat(sourceLength),
          },
          budget,
          {
            toolName: "read_file",
            arguments: JSON.stringify({ path: "p".repeat(512) }),
            isError: true,
          }
        );
        expect(Buffer.byteLength(projected)).toBeLessThanOrEqual(budget);
        expect(projected).toContain(ref);
        expect(projected).toContain("返回错误");
        expect(projected).toContain("1\terror");
      }
    }
  );
});

const READ_FILE_REF = "00000000-0000-0000-0000-0000000000ff";

function projectReadFile(output: string): string {
  return projectToolResult(
    output,
    {
      ref: READ_FILE_REF,
      outputBytes: Buffer.byteLength(output),
      argumentBytes: 0,
      completeness: "complete",
    },
    TOOL_RESULT_TEXT_BUDGET,
    {
      toolName: "read_file",
      arguments: JSON.stringify({ path: "src/big.ts" }),
    }
  );
}

function numberedLines(projected: string): string[] {
  return projected.split("\n").filter((line) => /^\d+\t/.test(line));
}

describe("read_file 超大结果的连续投影（ADR 0042）", () => {
  it("超过 8 KiB 时回灌连续前缀行窗口，而不是前 12 条碎片", () => {
    const sourceLines = Array.from(
      { length: 1000 },
      (_, index) => `${index + 1}\t${`第${index + 1}行 `.padEnd(40, "内")}`
    );
    const source = sourceLines.join("\n") + "\n";

    const projected = projectReadFile(source);

    expect(Buffer.byteLength(projected)).toBeLessThanOrEqual(
      TOOL_RESULT_TEXT_BUDGET
    );
    expect(projected).toContain("[工具 read_file · 返回成功：src/big.ts]");
    const shown = numberedLines(projected);
    expect(shown.length).toBeGreaterThan(12);
    // 窗口是原输出的连续前缀：行号连续、每行完整、内容逐字一致。
    expect(shown).toEqual(sourceLines.slice(0, shown.length));
    expect(projected).toContain(
      `本次读取共 1000 行，已显示 1–${shown.length} 行；续读用 read_file offset=${shown.length + 1}`
    );
    expect(projected).toContain("本次结果完整内容可用 read_tool_result 分页补读");
    expect(projected).toContain(READ_FILE_REF);
  });

  it("调用方传入 offset 时按输出自身的行号计算已显示范围与下一 offset", () => {
    const sourceLines = Array.from(
      { length: 200 },
      (_, index) => `${500 + index}\t${"内容".repeat(20)}`
    );
    const source = sourceLines.join("\n") + "\n";

    const projected = projectReadFile(source);
    const shown = numberedLines(projected);

    expect(shown.length).toBeGreaterThan(12);
    expect(shown).toEqual(sourceLines.slice(0, shown.length));
    const last = 500 + shown.length - 1;
    expect(projected).toContain(
      `本次读取共 200 行，已显示 500–${last} 行；续读用 read_file offset=${last + 1}`
    );
  });

  it("窗口按完整行截取，UTF-8 多字节字符与 emoji 不产生半个字符", () => {
    const sourceLines = Array.from(
      { length: 300 },
      (_, index) => `${index + 1}\t${"汉🙂".repeat(20)}`
    );
    const source = sourceLines.join("\n") + "\n";

    const projected = projectReadFile(source);
    const shown = numberedLines(projected);

    expect(projected).not.toContain("\uFFFD");
    expect(shown.length).toBeGreaterThan(12);
    // 逐行完全一致即可证明既不断行也不切半个字符。
    expect(shown).toEqual(sourceLines.slice(0, shown.length));
    expect(shown.at(-1)).toMatch(/🙂$/u);
    const bodyBytes = Buffer.byteLength(shown.join("\n") + "\n");
    expect(bodyBytes).toBeGreaterThan(6000);
    expect(bodyBytes).toBeLessThanOrEqual(TOOL_RESULT_TEXT_BUDGET);
  });

  it("带行数上限标记的 read_file 输出仍连续投影，并保留来源提示", () => {
    const sourceLines = Array.from(
      { length: 600 },
      (_, index) => `${index + 1}\t${"x".repeat(30)}`
    );
    const source =
      sourceLines.join("\n") +
      "\n[已截断：达到行数上限，当前显示第 1-600 行；可用 offset 继续读取]\n";
    const projected = projectToolResult(
      source,
      {
        ref: READ_FILE_REF,
        outputBytes: Buffer.byteLength(source),
        argumentBytes: 0,
        completeness: "source-limited",
        sourceNote: "达到单次行数上限，剩余文件行未采集；快照仅包含本次行段",
      },
      TOOL_RESULT_TEXT_BUDGET,
      {
        toolName: "read_file",
        arguments: JSON.stringify({ path: "src/big.ts" }),
      }
    );

    const shown = numberedLines(projected);
    expect(shown.length).toBeGreaterThan(12);
    expect(shown).toEqual(sourceLines.slice(0, shown.length));
    expect(projected).toContain("本次读取共 600 行");
    expect(projected).toContain("来源未完整采集");
  });

  it("read_file 的未编号输出（如错误信息）退回通用投影", () => {
    const output = `文件不存在：${"x".repeat(9000)}`;
    const projected = projectReadFile(output);

    expect(Buffer.byteLength(projected)).toBeLessThanOrEqual(
      TOOL_RESULT_TEXT_BUDGET
    );
    expect(projected).toContain("投影已省略");
    expect(projected).toContain(READ_FILE_REF);
    expect(projected).not.toContain("续读用 read_file offset=");
  });

  it("首行本身超过窗口：退回通用头尾投影（完整行约束的明确取舍）", () => {
    // minified 单行文件：一行就超 8 KiB，完整行约束下无法给出连续窗口
    const longLine = `1\tSTART ${"x".repeat(9000)} END`;

    const projected = projectReadFile(longLine);

    expect(Buffer.byteLength(projected)).toBeLessThanOrEqual(
      TOOL_RESULT_TEXT_BUDGET
    );
    expect(projected).not.toContain("续读用 read_file offset=");
    expect(projected).toContain("投影已省略");
    // 头尾都在：单行内容仍可辨认；不是 12 条碎片拼接
    expect(projected).toContain("START");
    expect(projected).toContain("END");
    expect(numberedLines(projected).length).toBeLessThan(12);
  });

  it.each(["grep", "glob", "apply_patch"])(
    "%s 的投影保持前 12 条裁切，不出现 read_file 续读提示",
    (toolName) => {
      const output = Array.from(
        { length: 20 },
        (_, index) => `file${index + 1}.ts:1:${"x".repeat(800)}`
      ).join("\n");
      const projected = projectToolResult(
        output,
        {
          ref: READ_FILE_REF,
          outputBytes: Buffer.byteLength(output),
          argumentBytes: 0,
          completeness: "complete",
        },
        TOOL_RESULT_TEXT_BUDGET,
        { toolName, arguments: JSON.stringify({ pattern: "x" }) }
      );

      expect(Buffer.byteLength(projected)).toBeLessThanOrEqual(
        TOOL_RESULT_TEXT_BUDGET
      );
      expect(projected).toContain("file1.ts:1:");
      expect(projected).toContain("file12.ts:1:");
      expect(projected).not.toContain("file13.ts:1:");
      expect(projected).not.toContain("续读用 read_file offset=");
      expect(projected).toContain("read_tool_result");
    }
  );

  it("快照保存完整内容，read_tool_result 可分页还原原次输出", () => {
    const sourceLines = Array.from(
      { length: 400 },
      (_, index) => `${index + 1}\t${"内容🙂".repeat(10)}`
    );
    const source = sourceLines.join("\n") + "\n";
    const saved: ToolResultSnapshot[] = [];
    const call: ToolCallRecord = {
      id: "call-1",
      taskId: "task-1",
      toolName: "read_file",
      arguments: JSON.stringify({ path: "src/big.ts" }),
      output: "",
      isError: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const completed = captureToolResult(
      {
        insertToolResultSnapshot: (snapshot) => {
          saved.push(snapshot);
        },
      },
      call,
      { output: source, isError: false }
    );

    expect(Buffer.byteLength(completed.output)).toBeLessThanOrEqual(
      TOOL_RESULT_TEXT_BUDGET
    );
    expect(completed.output).toContain("续读用 read_file offset=");
    expect(saved).toHaveLength(1);
    expect(saved[0]!.output).toBe(source);
    expect(saved[0]!.outputBytes).toBe(Buffer.byteLength(source));

    const snapshot = saved[0]!;
    let offset = 0;
    let restored = "";
    for (;;) {
      const page = readToolResultPage(snapshot, offset);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
        TOOL_RESULT_TEXT_BUDGET
      );
      restored += page.text;
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    }
    expect(restored).toBe(source);
  });
});
