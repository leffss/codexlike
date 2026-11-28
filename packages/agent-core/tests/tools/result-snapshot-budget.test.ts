import { describe, expect, it } from "vitest";
import { projectToolResult } from "../../src/tools/result-snapshot";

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
