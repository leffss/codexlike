// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RailPanel } from "../src/components/RailPanel";

const baseProps = {
  open: true,
  onClose() {},
  taskId: null,
  taskTitle: null,
  selectedProfileId: "profile",
  changesRevision: 0,
  resources: null,
  resourcesLoading: false,
  resourcesError: null,
  onRefreshResources() {},
  onChangesCount() {},
  subagents: [],
  subagentFocus: null,
  terminalFocus: null,
  restoredTerminals: [],
};

afterEach(cleanup);

describe("右栏 tab 关闭", () => {
  it("关闭当前 tab 后切到下一个，菜单可重新打开已关闭的 tab", () => {
    render(<RailPanel {...baseProps} />);
    fireEvent.click(screen.getByTestId("rail-tab-close-changes"));
    expect(screen.queryByTestId("rail-tab-changes")).toBeNull();
    expect(
      screen.getByTestId("rail-tab-resources").getAttribute("aria-selected")
    ).toBe("true");
    fireEvent.click(screen.getByTestId("rail-tab-menu"));
    fireEvent.click(screen.getByTestId("rail-tab-menu-item-changes"));
    expect(
      screen.getByTestId("rail-tab-changes").getAttribute("aria-selected")
    ).toBe("true");
  });

  it("关闭未选中的 tab 不切换面板；关闭最后一个 tab 收起右栏", () => {
    const onClose = vi.fn();
    render(<RailPanel {...baseProps} onClose={onClose} />);
    fireEvent.click(screen.getByTestId("rail-tab-close-terminals"));
    expect(screen.getByTestId("changes-panel")).toBeTruthy();
    for (const key of ["resources", "subagents", "changes"]) {
      fireEvent.click(screen.getByTestId(`rail-tab-close-${key}`));
    }
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("整栏收起再展开时恢复 tab，定位信号能重新打开已关闭的子代理 tab", () => {
    const view = render(<RailPanel {...baseProps} />);
    fireEvent.click(screen.getByTestId("rail-tab-close-subagents"));
    view.rerender(
      <RailPanel {...baseProps} subagentFocus={{ id: "sa-1", seq: 1 }} />
    );
    expect(
      screen.getByTestId("rail-tab-subagents").getAttribute("aria-selected")
    ).toBe("true");
    fireEvent.click(screen.getByTestId("rail-tab-close-resources"));
    view.rerender(
      <RailPanel {...baseProps} open={false} subagentFocus={null} />
    );
    view.rerender(<RailPanel {...baseProps} subagentFocus={null} />);
    expect(screen.getByTestId("rail-tab-resources")).toBeTruthy();
  });
});
