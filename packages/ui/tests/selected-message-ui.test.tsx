// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GitActions } from "../src/components/GitActions";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup() {
  const generateCommitMessage =
    vi.fn<(...args: unknown[]) => Promise<string>>();
  const commit = vi.fn(async () => ({
    committed: true,
    commitHash: "abcdefg",
  }));
  Object.defineProperty(window, "codexlike", {
    configurable: true,
    value: { git: { generateCommitMessage, commit } },
  });
  const props = {
    taskId: "a",
    taskTitle: "修改",
    selectedProfileId: "profile",
    paths: ["selected.ts"],
    checkToken: "checked",
    selectionVersion: 1,
    onInvalidate: vi.fn(),
    onSelectAll: vi.fn(),
    onSuccess: vi.fn(),
    onCommitted: vi.fn(),
  };
  return { props, generateCommitMessage, commit };
}
afterEach(cleanup);
it("无选择不能生成，所选可信版本进入 IPC；范围变化保留草稿并要求编辑确认", async () => {
  const { props, generateCommitMessage, commit } = setup();
  generateCommitMessage.mockResolvedValue("更新所选内容");
  const view = render(<GitActions {...props} paths={[]} />);
  expect(
    (screen.getByTestId("changes-generate-message") as HTMLButtonElement)
      .disabled
  ).toBe(true);
  view.rerender(<GitActions {...props} />);
  await act(async () =>
    fireEvent.click(screen.getByTestId("changes-generate-message"))
  );
  expect(generateCommitMessage).toHaveBeenCalledWith(
    "a",
    "profile",
    ["selected.ts"],
    "checked"
  );
  expect(
    (screen.getByTestId("changes-commit-message") as HTMLTextAreaElement).value
  ).toBe("更新所选内容");
  view.rerender(<GitActions {...props} selectionVersion={2} />);
  expect(screen.getByTestId("changes-draft-review")).toBeTruthy();
  expect(
    (screen.getByTestId("changes-commit") as HTMLButtonElement).disabled
  ).toBe(true);
  fireEvent.change(screen.getByTestId("changes-commit-message"), {
    target: { value: "人工核对" },
  });
  expect(screen.queryByTestId("changes-draft-review")).toBeNull();
  await act(async () => fireEvent.click(screen.getByTestId("changes-commit")));
  expect(commit).toHaveBeenCalledWith(
    "a",
    "人工核对",
    ["selected.ts"],
    "checked"
  );
});

it("同一范围重新生成时迟到结果和失败不覆盖新请求或清除其忙态", async () => {
  const { props, generateCommitMessage } = setup();
  const first = deferred<string>(),
    second = deferred<string>(),
    third = deferred<string>();
  generateCommitMessage
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(third.promise);
  render(<GitActions {...props} />);
  fireEvent.click(screen.getByTestId("changes-generate-message"));
  fireEvent.click(screen.getByTestId("changes-generate-message"));
  expect(generateCommitMessage).toHaveBeenCalledTimes(2);
  await act(async () => first.resolve("过时草稿"));
  expect(
    (screen.getByTestId("changes-commit-message") as HTMLTextAreaElement).value
  ).toBe("");
  expect(screen.getByTestId("changes-generate-message").textContent).toContain(
    "生成中"
  );
  fireEvent.click(screen.getByTestId("changes-generate-message"));
  await act(async () => second.reject(new Error("迟到错误")));
  expect(screen.queryByTestId("changes-commit-feedback")).toBeNull();
  await act(async () => third.resolve("最新草稿"));
  expect(
    (screen.getByTestId("changes-commit-message") as HTMLTextAreaElement).value
  ).toBe("最新草稿");
});
it("生成期间范围或手动编辑变化后，迟到请求保留草稿和失效提示", async () => {
  const { props, generateCommitMessage } = setup();
  const first = deferred<string>(),
    second = deferred<string>();
  generateCommitMessage
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const view = render(<GitActions {...props} />);
  fireEvent.change(screen.getByTestId("changes-commit-message"), {
    target: { value: "原草稿" },
  });
  fireEvent.click(screen.getByTestId("changes-generate-message"));
  view.rerender(
    <GitActions {...props} selectionVersion={2} paths={["other.ts"]} />
  );
  await act(async () => first.resolve("旧范围草稿"));
  expect(
    (screen.getByTestId("changes-commit-message") as HTMLTextAreaElement).value
  ).toBe("原草稿");
  expect(screen.getByTestId("changes-draft-review")).toBeTruthy();
  fireEvent.click(screen.getByTestId("changes-generate-message"));
  fireEvent.change(screen.getByTestId("changes-commit-message"), {
    target: { value: "手写新草稿" },
  });
  await act(async () => second.resolve("覆盖手写"));
  expect(
    (screen.getByTestId("changes-commit-message") as HTMLTextAreaElement).value
  ).toBe("手写新草稿");
  expect(screen.queryByTestId("changes-draft-review")).toBeNull();
});

it("切换任务并返回后旧请求不覆盖保存的草稿，失败可手写且不会自动重试", async () => {
  const { props, generateCommitMessage } = setup();
  const late = deferred<string>();
  generateCommitMessage
    .mockReturnValueOnce(late.promise)
    .mockRejectedValueOnce(new Error("模型离线"));
  const view = render(<GitActions key="a" {...props} />);
  fireEvent.change(screen.getByTestId("changes-commit-message"), {
    target: { value: "任务 A 草稿" },
  });
  fireEvent.click(screen.getByTestId("changes-generate-message"));
  view.rerender(<GitActions key="b" {...props} taskId="b" />);
  fireEvent.change(screen.getByTestId("changes-commit-message"), {
    target: { value: "任务 B 草稿" },
  });
  await act(async () => late.resolve("任务 A 迟到"));
  expect(
    (screen.getByTestId("changes-commit-message") as HTMLTextAreaElement).value
  ).toBe("任务 B 草稿");
  view.rerender(<GitActions key="a" {...props} />);
  expect(
    (screen.getByTestId("changes-commit-message") as HTMLTextAreaElement).value
  ).toBe("任务 A 草稿");
  await act(async () =>
    fireEvent.click(screen.getByTestId("changes-generate-message"))
  );
  expect(screen.getByTestId("changes-commit-feedback").textContent).toContain(
    "模型离线"
  );
  expect(generateCommitMessage).toHaveBeenCalledTimes(2);
  fireEvent.change(screen.getByTestId("changes-commit-message"), {
    target: { value: "离线手写" },
  });
  expect(
    (screen.getByTestId("changes-commit") as HTMLButtonElement).disabled
  ).toBe(false);
});
