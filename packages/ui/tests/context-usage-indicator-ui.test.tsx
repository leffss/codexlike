// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import {
  ContextUsageIndicator,
  type ComposerContextUsage,
} from "../src/components/ContextUsageIndicator";
import { MessageComposer } from "../src/components/MessageComposer";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

function sampleUsage(
  overrides: Partial<ComposerContextUsage> = {}
): ComposerContextUsage {
  return {
    tokens: 45_000,
    contextWindowTokens: 100_000,
    source: "calibrated",
    autoCompactEnabled: true,
    thresholdPercent: 80,
    canCompact: true,
    compactDisabledReason: null,
    ...overrides,
  };
}

describe("ContextUsageIndicator（工作台输入框上下文用量指示与一键压缩）", () => {
  it("按占比与触发水位区分 normal / approaching / high 视觉水位", () => {
    const { rerender } = render(
      <ContextUsageIndicator
        usage={sampleUsage({ tokens: 40_000, contextWindowTokens: 100_000 })}
        onCompact={() => {}}
      />
    );
    const trigger = screen.getByTestId("composer-context-usage");
    expect(trigger.getAttribute("data-level")).toBe("normal");
    expect(trigger.textContent).toContain("40%");

    rerender(
      <ContextUsageIndicator
        usage={sampleUsage({ tokens: 70_000, contextWindowTokens: 100_000 })}
        onCompact={() => {}}
      />
    );
    expect(trigger.getAttribute("data-level")).toBe("approaching");
    expect(trigger.textContent).toContain("70%");

    rerender(
      <ContextUsageIndicator
        usage={sampleUsage({ tokens: 85_000, contextWindowTokens: 100_000 })}
        onCompact={() => {}}
      />
    );
    expect(trigger.getAttribute("data-level")).toBe("high");
    expect(trigger.textContent).toContain("85%");
  });

  it("点击或悬停展开浮层，展示 当前/窗口 tokens（百分比）、自动压缩状态，空闲可点击一键压缩", () => {
    const onCompact = vi.fn();
    render(
      <ContextUsageIndicator
        usage={sampleUsage({
          tokens: 64_500,
          contextWindowTokens: 100_000,
          autoCompactEnabled: true,
          thresholdPercent: 80,
          canCompact: true,
        })}
        onCompact={onCompact}
      />
    );

    expect(screen.queryByTestId("composer-context-usage-popover")).toBeNull();

    // 悬停打开浮层
    fireEvent.mouseEnter(screen.getByTestId("composer-context-usage"));
    const popover = screen.getByTestId("composer-context-usage-popover");
    expect(popover.className).toContain("bg-surface");
    expect(popover.className).toContain("border-line");
    expect(popover.className).toContain("rounded-[10px]");
    expect(popover.className).toContain("shadow-popover");

    expect(
      screen.getByTestId("composer-context-usage-detail").textContent
    ).toContain("64,500 / 100,000 tokens（65%）");
    expect(
      screen.getByTestId("composer-context-usage-autocompact").textContent
    ).toContain("自动压缩：已开启（80% 触发）");

    const compactBtn = screen.getByTestId(
      "composer-compact-button"
    ) as HTMLButtonElement;
    expect(compactBtn.disabled).toBe(false);
    expect(compactBtn.textContent).toContain("立即压缩上下文");
    expect(screen.queryByTestId("composer-compact-disabled-reason")).toBeNull();

    fireEvent.click(compactBtn);
    expect(onCompact).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("composer-context-usage-popover")).toBeNull();
  });

  it("忙时禁用「立即压缩上下文」按钮并展示禁用原因；自动压缩关闭态文案同步", () => {
    const onCompact = vi.fn();
    render(
      <ContextUsageIndicator
        usage={sampleUsage({
          tokens: 82_000,
          contextWindowTokens: 100_000,
          autoCompactEnabled: false,
          thresholdPercent: 80,
          canCompact: false,
          compactDisabledReason: "任务正在回复中，请等待本轮结束后再压缩",
        })}
        onCompact={onCompact}
      />
    );

    fireEvent.click(screen.getByTestId("composer-context-usage"));
    expect(
      screen.getByTestId("composer-context-usage-autocompact").textContent
    ).toContain("自动压缩：已关闭（80% 告警）");

    const compactBtn = screen.getByTestId(
      "composer-compact-button"
    ) as HTMLButtonElement;
    expect(compactBtn.disabled).toBe(true);
    expect(
      screen.getByTestId("composer-compact-disabled-reason").textContent
    ).toContain("任务正在回复中");

    fireEvent.click(compactBtn);
    expect(onCompact).not.toHaveBeenCalled();

    // Escape 关闭浮层
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("composer-context-usage-popover")).toBeNull();
  });

  it("挂载在 MessageComposer 工具栏时可交互触发手动压缩", () => {
    const onCompact = vi.fn();
    render(
      <MessageComposer
        profiles={[
          {
            id: "p1",
            name: "Mock",
            baseURL: "https://example.invalid/v1",
            apiKey: "k",
            models: [{ id: "m1" }],
          },
        ]}
        selectedProfileId="p1"
        selectedModel="m1"
        onSelectModel={() => {}}
        onSend={() => {}}
        workspaceFiles={[]}
        disabled={false}
        hint="输入消息"
        approvalMode="assist"
        onSelectApprovalMode={() => {}}
        thinkingEffort="auto"
        onSelectThinkingEffort={() => {}}
        contextUsage={sampleUsage()}
        onCompactContext={onCompact}
      />
    );

    fireEvent.click(screen.getByTestId("composer-context-usage"));
    fireEvent.click(screen.getByTestId("composer-compact-button"));
    expect(onCompact).toHaveBeenCalledTimes(1);
  });
});
