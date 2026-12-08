import { describe, expect, it, vi } from "vitest";

import type { AgentSettings, CodexLikeApi } from "@codexlike/desktop/ipc";

import { contextWarningMessage } from "../src/lib/context-warning";

/**
 * 上下文告警与自动压缩联动（ADR 0017 / ADR 0047）：
 * - 用户关闭自动压缩且当前上下文用量 ≥ 设定水位：提示高水位告警；
 * - 用户开启自动压缩且正常工作期间：不弹出冗余手动压缩提示；
 * - 刚完成压缩后（postCompact=true）上下文用量仍 > 设定水位：即便开启自动压缩也提示高水位风险；
 * - 每次评估逐次读取设置（无快照），设置读取失败回退默认（autoCompactEnabled=true，threshold=80%）。
 */

function status(
  estimatedContextTokens: number,
  contextWindowTokens: number | null = 128_000
) {
  return { estimatedContextTokens, contextWindowTokens };
}

function settingsOf(
  percent: number,
  autoCompactEnabled = false
): AgentSettings {
  return {
    maxToolRounds: 200,
    maxSubagentToolRounds: 200,
    compactKeepRounds: 3,
    autoCompactEnabled,
    contextWarningThresholdPercent: percent,
    mcpCallTimeoutSeconds: 30,
    mcpConnectTimeoutSeconds: 15,
    taskConcurrencyLimit: 3,
    modelMaxRetries: 2,
  };
}

function apiWith(
  settings:
    | { contextWarningThresholdPercent: number; autoCompactEnabled?: boolean }
    | "throw"
): Pick<CodexLikeApi, "agentSettings"> {
  return {
    agentSettings: {
      get: vi.fn(async () =>
        settings === "throw"
          ? Promise.reject(new Error("boom"))
          : settingsOf(
              settings.contextWarningThresholdPercent,
              settings.autoCompactEnabled ?? false
            )
      ),
      set: vi.fn(async (input: AgentSettings) => input),
    },
  };
}

describe("contextWarningMessage（自动压缩协同与水位逐次读取）", () => {
  it("关闭自动压缩时，阈值来自设置：50% 时 64k/128k 即告警", async () => {
    const api = apiWith({
      contextWarningThresholdPercent: 50,
      autoCompactEnabled: false,
    });
    const message = await contextWarningMessage(api, status(64_000));
    expect(message).not.toBeNull();
    expect(message).toContain("/compact");
  });

  it("关闭自动压缩时，95% 阈值下 80% 用量不告警、95% 用量告警", async () => {
    const api = apiWith({
      contextWarningThresholdPercent: 95,
      autoCompactEnabled: false,
    });
    expect(await contextWarningMessage(api, status(102_400))).toBeNull();
    expect(await contextWarningMessage(api, status(121_600))).not.toBeNull();
  });

  it("开启自动压缩且正常工作期间：即使达到或超过设定水位也不弹出冗余手动压缩提示", async () => {
    const api = apiWith({
      contextWarningThresholdPercent: 80,
      autoCompactEnabled: true,
    });
    expect(await contextWarningMessage(api, status(102_400))).toBeNull();
    expect(await contextWarningMessage(api, status(120_000))).toBeNull();
  });

  it("开启自动压缩但刚完成压缩后（postCompact=true）仍高于设定水位：弹出高水位风险提示", async () => {
    const api = apiWith({
      contextWarningThresholdPercent: 80,
      autoCompactEnabled: true,
    });
    // 压缩后回落到水位线以内不弹
    expect(
      await contextWarningMessage(api, status(102_400), { postCompact: true })
    ).toBeNull();
    // 压缩后仍严格高于设定水位：弹出提示
    const warning = await contextWarningMessage(api, status(105_000), {
      postCompact: true,
    });
    expect(warning).not.toBeNull();
    expect(warning).toContain("压缩后");
  });

  it("每次调用重新读取设置（逐次读取，无快照）：关闭自动压缩与改阈值即时生效", async () => {
    let percent = 95;
    let autoCompactEnabled = true;
    const api = {
      agentSettings: {
        get: vi.fn(async () => settingsOf(percent, autoCompactEnabled)),
        set: vi.fn(async (input: AgentSettings) => input),
      },
    } satisfies Pick<CodexLikeApi, "agentSettings">;
    expect(await contextWarningMessage(api, status(102_400))).toBeNull();
    autoCompactEnabled = false;
    percent = 50;
    expect(await contextWarningMessage(api, status(102_400))).not.toBeNull();
    expect(api.agentSettings.get).toHaveBeenCalledTimes(2);
  });

  it("设置读取失败：按默认配置（自动压缩开启、80% 水位）评估，不抛错", async () => {
    const api = apiWith("throw");
    expect(await contextWarningMessage(api, status(102_400))).toBeNull();
    expect(
      await contextWarningMessage(api, status(110_000), { postCompact: true })
    ).not.toBeNull();
  });

  it("status 无窗口（contextWindowTokens null）：按默认 128k 与注入阈值评估", async () => {
    const api = apiWith({
      contextWarningThresholdPercent: 50,
      autoCompactEnabled: false,
    });
    expect(await contextWarningMessage(api, status(63_999, null))).toBeNull();
    expect(
      await contextWarningMessage(api, status(64_000, null))
    ).not.toBeNull();
  });
});
