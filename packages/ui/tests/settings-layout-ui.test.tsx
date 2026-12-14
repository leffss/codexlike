// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SettingsLayout } from "../src/pages/SettingsLayout";

const sections = {
  appearance: <div>appearance</div>,
  startup: <div>startup</div>,
  notifications: <div>notifications</div>,
  models: <div>models</div>,
  subagents: <div>subagents</div>,
  execution: <div>execution</div>,
  terminal: <div>terminal</div>,
  search: <div>search</div>,
  mcp: <div>mcp</div>,
};

afterEach(() => {
  cleanup();
});

function contentContainer() {
  const header = screen.getByTestId("window-titlebar");
  expect(header.contains(screen.getByRole("heading", { level: 2 }))).toBe(true);
  const container = header.nextElementSibling?.firstElementChild;
  expect(container).toBeTruthy();
  return container!;
}

describe("SettingsLayout 内容区宽度", () => {
  it("所有设置分类与搜索结果视图都与模型页保持相同的 max-w-5xl 宽度", () => {
    render(<SettingsLayout sections={sections} />);

    for (const id of ["models", "app", "execution", "integrations"] as const) {
      fireEvent.click(screen.getByTestId(`settings-category-${id}`));
      const container = contentContainer();
      expect(container.className).toContain("max-w-5xl");
      expect(container.className).not.toContain("max-w-4xl");
    }

    fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), {
      target: { value: "模型" },
    });
    const searchContainer = contentContainer();
    expect(searchContainer.className).toContain("max-w-5xl");
    expect(searchContainer.className).not.toContain("max-w-4xl");
  });
});
