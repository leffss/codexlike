import type { WorkbenchTarget } from "@codexlike/agent-core";

export type Direction = "back" | "forward";

function same(a: WorkbenchTarget | undefined, b: WorkbenchTarget) {
  return b.kind === "task"
    ? a?.kind === "task" && a.taskId === b.taskId
    : a?.kind === "new" && a.projectId === b.projectId;
}

export function createWorkbenchHistory() {
  const stacks: Record<Direction, WorkbenchTarget[]> = {
    back: [],
    forward: [],
  };
  let current: WorkbenchTarget | undefined;

  return {
    get back() {
      return stacks.back.at(-1);
    },
    get forward() {
      return stacks.forward.at(-1);
    },
    remove(taskIds: readonly string[], projectId?: string) {
      const ids = new Set(taskIds);
      const keep = (target: WorkbenchTarget) =>
        target.kind === "task"
          ? !ids.has(target.taskId)
          : target.projectId !== projectId;
      if (current && !keep(current)) current = undefined;
      for (const key of ["back", "forward"] as const) {
        const stack = stacks[key].filter(keep);
        stacks[key] = stack.filter(
          (item, i) => !same(stack[i + 1] ?? current, item)
        );
      }
    },
    visit(target: WorkbenchTarget, direction?: Direction) {
      if (same(current, target)) return;
      if (direction && same(stacks[direction].at(-1), target)) {
        stacks[direction].pop();
      } else {
        stacks.forward.length = 0;
      }
      if (current)
        stacks[direction === "back" ? "forward" : "back"].push(current);
      if (same(stacks.back.at(-1), target)) stacks.back.pop();
      current = target;
    },
  };
}
