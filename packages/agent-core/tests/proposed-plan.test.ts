import { expect, it } from "vitest";
import { parseProposedPlan } from "../src/index";
it("方案解析遵守代码边界并只隐藏当前状态期待的未完成标记", () => {
  expect(parseProposedPlan("    <proposed_plan>")).toEqual([
    { kind: "text", content: "    <proposed_plan>", complete: true },
  ]);
  expect(parseProposedPlan("</proposed_plan>")).toEqual([
    { kind: "text", content: "</proposed_plan>", complete: true },
  ]);
  expect(parseProposedPlan("说明\n<proposed_")).toEqual([
    { kind: "text", content: "说明\n", complete: true },
    { kind: "plan", content: "", complete: false },
  ]);
  expect(parseProposedPlan("<proposed_plan>\n方案\n</proposed_")).toEqual([
    { kind: "plan", content: "方案\n", complete: false },
  ]);
  expect(
    parseProposedPlan("~~~xml\n<proposed_plan>\n示例\n</proposed_plan>\n~~~")
  ).toEqual([
    {
      kind: "text",
      content: "~~~xml\n<proposed_plan>\n示例\n</proposed_plan>\n~~~",
      complete: true,
    },
  ]);
});
