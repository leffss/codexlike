// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { RailPanel } from "../src/components/RailPanel";
import { TitlebarRailToggle } from "../src/components/TitlebarTaskContext";
import { useInspectionRail } from "../src/lib/inspection-rail";

function Workbench() {
  const rail = useInspectionRail();
  return (
    <>
      <TitlebarRailToggle
        panels={{
          open: rail.open,
          hasTabs: rail.tabs.length > 0,
          disabled: false,
          changesCount: null,
          onToggle: rail.toggle,
          onSelectTab: rail.selectTab,
        }}
      />
      <RailPanel
        open={rail.open}
        activeTab={rail.active}
        openTabs={rail.tabs}
        onSelectTab={rail.selectTab}
        onCloseTab={rail.closeTab}
        taskId={null}
        taskTitle={null}
        selectedProfileId="profile"
        git={{
          status: null,
          files: [],
          loading: false,
          error: null,
          refresh() {},
          version: 0,
        }}
        selectedPath={null}
        onSelectFile={() => {}}
        subagents={[]}
        subagentFocus={null}
        terminalFocus={null}
        restoredTerminals={[]}
      />
    </>
  );
}

afterEach(cleanup);

describe("右栏按需打开", () => {
  it("首次点击标题栏显示面板选择，选中才打开对应标签", () => {
    render(<Workbench />);
    fireEvent.click(screen.getByTestId("resources-toggle"));
    expect(screen.queryByTestId("rail-panel")).toBeNull();
    expect(screen.queryByText("规范与技能")).toBeNull();
    fireEvent.click(screen.getByTestId("titlebar-rail-picker-terminals"));
    expect(screen.getByTestId("terminals-panel")).toBeTruthy();
    expect(screen.queryByTestId("rail-tab-subagents")).toBeNull();
    expect(screen.queryByTestId("rail-tab-changes")).toBeNull();
  });

  it("收起恢复标签与选中项，关闭最后一个标签后回到面板选择", () => {
    render(<Workbench />);
    const toggle = screen.getByTestId("resources-toggle");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId("titlebar-rail-picker-changes"));
    fireEvent.click(screen.getByTestId("rail-tab-menu"));
    fireEvent.click(screen.getByTestId("rail-tab-menu-item-subagents"));
    fireEvent.click(toggle);
    expect(screen.queryByTestId("rail-panel")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByTestId("subagents-panel")).toBeTruthy();
    expect(screen.getByTestId("rail-tab-changes")).toBeTruthy();
    fireEvent.click(screen.getByTestId("rail-tab-close-subagents"));
    expect(screen.getByTestId("changes-panel")).toBeTruthy();
    fireEvent.click(screen.getByTestId("rail-tab-close-changes"));
    expect(screen.queryByTestId("rail-panel")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByTestId("titlebar-rail-picker")).toBeTruthy();
    fireEvent.click(screen.getByTestId("titlebar-rail-picker-subagents"));
    expect(screen.queryByTestId("rail-tab-changes")).toBeNull();
  });
});
