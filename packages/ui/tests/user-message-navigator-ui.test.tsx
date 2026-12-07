// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { UserMessageNavigator } from "../src/components/UserMessageNavigator";
import type { UserSegment } from "../src/lib/task-view";

afterEach(cleanup);

const first: UserSegment = {
  kind: "user",
  id: "u1",
  seq: 1,
  turnId: "u1",
  responseId: null,
  content: "第一条输入",
};

it("只有一条输入时不显示导航或预览，增加到两条后可预览和跳转", () => {
  const onJump = vi.fn();
  const view = render(
    <UserMessageNavigator messages={[first]} onJump={onJump} />
  );
  expect(screen.queryByRole("navigation")).toBeNull();
  expect(screen.queryByTestId("user-message-preview")).toBeNull();

  view.rerender(
    <UserMessageNavigator
      messages={[
        first,
        { ...first, id: "u2", turnId: "u2", content: "第二条输入" },
      ]}
      onJump={onJump}
    />
  );
  const button = screen.getByRole("button", { name: /第 2 条用户消息/ });
  fireEvent.pointerEnter(button, { pointerType: "mouse" });
  expect(screen.getByTestId("user-message-preview").textContent).toBe(
    "第二条输入"
  );
  fireEvent.click(button);
  expect(onJump).toHaveBeenCalledWith("u2");

  view.rerender(<UserMessageNavigator messages={[first]} onJump={onJump} />);
  expect(screen.queryByRole("navigation")).toBeNull();
  expect(screen.queryByTestId("user-message-preview")).toBeNull();
});
