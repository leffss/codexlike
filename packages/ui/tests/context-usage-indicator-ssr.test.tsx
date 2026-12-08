import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ContextUsageIndicator } from "../src/components/ContextUsageIndicator";
import { MessageComposer } from "../src/components/MessageComposer";

/**
 * 无 window 环境静态渲染降级守护（Node SSR）：
 * 确保 ContextUsageIndicator 与挂载它的 MessageComposer 顶层渲染不访问 window/document。
 */
describe("ContextUsageIndicator 无 window 静态渲染", () => {
  it("已有任务态静态渲染紧凑指示器，不依赖 window", () => {
    const html = renderToStaticMarkup(
      createElement(ContextUsageIndicator, {
        usage: {
          tokens: 32_000,
          contextWindowTokens: 128_000,
          source: "calibrated",
          autoCompactEnabled: true,
          thresholdPercent: 80,
          canCompact: true,
          compactDisabledReason: null,
        },
        onCompact: () => {},
      })
    );
    expect(html).toContain('data-testid="composer-context-usage"');
    expect(html).toContain('data-level="normal"');
    expect(html).toContain("25%");
  });

  it("MessageComposer 未传 contextUsage 时不挂载容量指示器（不干扰无任务/起始态）", () => {
    const html = renderToStaticMarkup(
      createElement(MessageComposer, {
        profiles: [],
        selectedProfileId: "",
        onSelectModel: () => {},
        onSend: () => {},
        workspaceFiles: [],
        disabled: true,
        hint: "输入消息",
        approvalMode: null,
        onSelectApprovalMode: () => {},
        thinkingEffort: null,
        onSelectThinkingEffort: () => {},
      })
    );
    expect(html).not.toContain('data-testid="composer-context-usage"');
  });
});
