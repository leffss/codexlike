// @vitest-environment jsdom
import { createElement } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TaskDeletionDialog } from "../src/components/TaskDeletionDialog";

/** 只装 tasks.remove；对话框之外的 API 不在本用例范围内。 */
function installRemove(
  remove: (taskId: string, confirmed: boolean) => Promise<string | null>
) {
  window.codexlike = {
    ...window.codexlike,
    tasks: { ...window.codexlike?.tasks, remove },
  } as unknown as typeof window.codexlike;
}

function renderDialog(options: {
  remove: (taskId: string, confirmed: boolean) => Promise<string | null>;
  onDeleted?: (taskId: string) => Promise<void>;
}) {
  installRemove(options.remove);
  const onClose = vi.fn();
  const onDeleted = options.onDeleted ?? (async () => {});
  render(
    createElement(TaskDeletionDialog, {
      taskId: "task-1",
      taskTitle: "演示任务",
      onClose,
      onDeleted,
    })
  );
  return { onClose, onDeleted };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("永久删除确认卡（ADR 0040）", () => {
  it("确认后调用任务删除并回调刷新，完成后关闭", async () => {
    const remove = vi.fn(async () => "task-1");
    const onDeleted = vi.fn(async () => {});
    const { onClose } = renderDialog({ remove, onDeleted });
    fireEvent.click(screen.getByTestId("task-deletion-confirm"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    // 确认参数显式为 true：宿主侧同样要求明确确认
    expect(remove).toHaveBeenCalledWith("task-1", true);
    expect(onDeleted).toHaveBeenCalledWith("task-1");
  });

  it("取消不发删除请求", () => {
    const remove = vi.fn(async () => "task-1");
    const { onClose } = renderDialog({ remove });
    fireEvent.click(screen.getByTestId("task-deletion-cancel"));
    expect(remove).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("宿主拒绝时展示原始原因且不关闭", async () => {
    const remove = vi.fn(async () => {
      throw new Error("任务正在执行或等待用户回应，请先停止再整理");
    });
    const onDeleted = vi.fn(async () => {});
    const { onClose } = renderDialog({ remove, onDeleted });
    fireEvent.click(screen.getByTestId("task-deletion-confirm"));
    const alert = await screen.findByTestId("task-deletion-error");
    expect(alert.textContent).toContain("请先停止再整理");
    expect(onClose).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("宿主返回 null（未确认路径）时不触发刷新回调", async () => {
    const remove = vi.fn(async () => null);
    const onDeleted = vi.fn(async () => {});
    const { onClose } = renderDialog({ remove, onDeleted });
    fireEvent.click(screen.getByTestId("task-deletion-confirm"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onDeleted).not.toHaveBeenCalled();
  });
});
