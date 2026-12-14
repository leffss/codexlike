import { expect, it } from "vitest";
import { createWorkbenchHistory } from "../src/lib/workbench-history";

it("按访问顺序回到项目草稿，重复打开不入栈，另选任务后清空前进记录", () => {
  const history = createWorkbenchHistory();
  const task = { kind: "task", taskId: "A" } as const;
  const draft = { kind: "new", projectId: "P" } as const;
  history.visit(task);
  history.visit(draft);
  history.visit({ ...draft });
  expect(history.back).toEqual(task);
  history.visit(task, "back");
  expect(history.back).toBeUndefined();
  expect(history.forward).toEqual(draft);
  history.visit(draft, "forward");
  expect(history.back).toEqual(task);
  history.visit(task, "back");
  history.visit({ kind: "task", taskId: "B" });
  expect(history.forward).toBeUndefined();
  expect(history.back).toEqual(task);
});

it("删除项目后跳过项目草稿和已删除任务", () => {
  const history = createWorkbenchHistory();
  history.visit({ kind: "new", projectId: null });
  history.visit({ kind: "task", taskId: "A" });
  history.visit({ kind: "new", projectId: "P" });
  history.visit({ kind: "task", taskId: "B" });
  history.remove(["A"], "P");
  expect(history.back).toEqual({ kind: "new", projectId: null });
});
