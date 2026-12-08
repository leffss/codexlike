import { describe, expect, it } from "vitest";

import {
  CONTEXT_WARNING_THRESHOLD_RATIO,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  evaluateContextWarning,
} from "../../src/context/context-warning";
import { estimateTokens } from "../../src/context/tokens";

/**
 * 上下文告警（code review 修复 2，spec 验收场景 4）：
 * 估算 → 阈值触发的纯逻辑——窗口（Profile 可配，默认 128k）× 80% 占比。
 */
describe("evaluateContextWarning", () => {
  it("低于阈值（窗口 × 80%）不告警", () => {
    expect(evaluateContextWarning(0, 128_000)).toBeNull();
    expect(evaluateContextWarning(101_999, 128_000)).toBeNull();
    // 阈值以下一丝也不触发（101_999.2 → false）
    expect(evaluateContextWarning(101_999, 128_000)).toBeNull();
  });

  it("达到阈值（≥ 80%）触发中文告警，含用量与 /compact 建议", () => {
    const warning = evaluateContextWarning(102_400, 128_000);
    expect(warning).not.toBeNull();
    expect(warning!.estimatedTokens).toBe(102_400);
    expect(warning!.contextWindowTokens).toBe(128_000);
    expect(warning!.ratio).toBeCloseTo(0.8, 5);
    expect(warning!.message).toContain("上下文即将耗尽");
    expect(warning!.message).toContain("102400");
    expect(warning!.message).toContain("/compact");
  });

  it("远超阈值持续告警（文案含百分比）", () => {
    const warning = evaluateContextWarning(120_000, 128_000);
    expect(warning).not.toBeNull();
    expect(warning!.message).toContain("94%");
  });

  it("未配置窗口（undefined）按默认 128k 估算", () => {
    expect(evaluateContextWarning(90_000, undefined)).toBeNull();
    const warning = evaluateContextWarning(104_000, undefined);
    expect(warning!.contextWindowTokens).toBe(DEFAULT_CONTEXT_WINDOW_TOKENS);
    expect(warning!.message).toContain("128000");
  });

  it("Profile 配置小窗口时按配置触发（阈值 = 窗口 × 占比）", () => {
    // 8k 窗口：6400 = 80% 即触发
    expect(evaluateContextWarning(6_399, 8_000)).toBeNull();
    const warning = evaluateContextWarning(6_400, 8_000);
    expect(warning).not.toBeNull();
    expect(warning!.contextWindowTokens).toBe(8_000);
  });

  it("非法窗口值（≤0 / NaN）按默认处理", () => {
    expect(evaluateContextWarning(104_000, 0)).not.toBeNull();
    expect(evaluateContextWarning(104_000, Number.NaN)).not.toBeNull();
    expect(evaluateContextWarning(104_000, -5)?.contextWindowTokens).toBe(
      DEFAULT_CONTEXT_WINDOW_TOKENS
    );
  });

  it("常量口径：默认 128k、阈值 0.8", () => {
    expect(DEFAULT_CONTEXT_WINDOW_TOKENS).toBe(128_000);
    expect(CONTEXT_WARNING_THRESHOLD_RATIO).toBe(0.8);
  });
});

/**
 * 执行设置票 03（ADR 0017，GLOSSARY「执行设置」）：告警阈值为注入值——
 * 纯函数第三参（占比），调用方每次评估传入当时设置（逐次读取，无快照语义）。
 * 阈值是占比，与 Provider Profile 的逐模型 contextWindowTokens 叠加：
 * 告警线 = 窗口 × 阈值。未传/非法回退默认 0.8（既有断言即默认值回归守护）。
 */
describe("evaluateContextWarning 阈值注入（执行设置票 03）", () => {
  it("注入低阈值提前告警：50% 时 64k/128k 即触发", () => {
    expect(evaluateContextWarning(63_999, 128_000, 0.5)).toBeNull();
    const warning = evaluateContextWarning(64_000, 128_000, 0.5);
    expect(warning).not.toBeNull();
    expect(warning!.ratio).toBeCloseTo(0.5, 5);
    expect(warning!.message).toContain("/compact");
  });

  it("注入高阈值延后告警：95% 时 80% 用量不再触发", () => {
    expect(evaluateContextWarning(102_400, 128_000, 0.95)).toBeNull();
    const warning = evaluateContextWarning(121_600, 128_000, 0.95);
    expect(warning).not.toBeNull();
  });

  it("阈值与 Profile 窗口叠加：同一阈值下小窗口更早触发", () => {
    // 8k 窗口 × 90% = 7200；与 128k 窗口同占比下触发点随窗口缩小前移
    expect(evaluateContextWarning(7_199, 8_000, 0.9)).toBeNull();
    const warning = evaluateContextWarning(7_200, 8_000, 0.9);
    expect(warning).not.toBeNull();
    expect(warning!.contextWindowTokens).toBe(8_000);
  });

  it("非法阈值（非有限/≤0）回退默认 0.8", () => {
    for (const bad of [Number.NaN, 0, -0.5]) {
      expect(evaluateContextWarning(101_999, 128_000, bad)).toBeNull();
      expect(evaluateContextWarning(102_400, 128_000, bad)).not.toBeNull();
    }
  });
});

describe("估算 → 告警 的端到端纯逻辑（estimateTokens 喂给告警）", () => {
  it("长任务文本估算达到阈值触发；未达阈值不触发", () => {
    // 每条消息 400 CJK 字 → ceil(400/1.5) = 267 tokens/条（CJK 1.5 字符/token）
    const longMessage = "长".repeat(400);
    const perMessage = estimateTokens(longMessage);
    expect(perMessage).toBe(267);

    // 380 条 ≈ 101,460 tokens < 102,400（128k × 80%）：不告警
    const underThreshold = perMessage * 380;
    expect(underThreshold).toBeLessThan(128_000 * 0.8);
    expect(evaluateContextWarning(underThreshold, 128_000)).toBeNull();

    // 翻倍后超过 102_400 触发
    const doubled = perMessage * 760;
    const warning = evaluateContextWarning(doubled, 128_000);
    expect(warning).not.toBeNull();
    expect(warning!.estimatedTokens).toBe(doubled);
    expect(warning!.message).toContain("/compact");
  });
});

describe("evaluateContextWarning 自动压缩协同策略（ADR 0047）", () => {
  it("自动压缩开启且正常工作期间：达到或超过设定水位不弹出冗余手动压缩提示", () => {
    expect(
      evaluateContextWarning(110_000, 128_000, 0.8, {
        autoCompactEnabled: true,
        postCompact: false,
      })
    ).toBeNull();
    expect(
      evaluateContextWarning(125_000, 128_000, 0.8, {
        autoCompactEnabled: true,
      })
    ).toBeNull();
  });

  it("自动压缩关闭且用量达到设定水位：弹出高水位告警", () => {
    expect(
      evaluateContextWarning(102_399, 128_000, 0.8, {
        autoCompactEnabled: false,
      })
    ).toBeNull();
    const warning = evaluateContextWarning(102_400, 128_000, 0.8, {
      autoCompactEnabled: false,
    });
    expect(warning).not.toBeNull();
    expect(warning!.message).toContain("/compact");
  });

  it("刚完成压缩后（postCompact=true）用量仍高于设定水位：即便开启自动压缩也提示高水位风险", () => {
    // 恰好等于阈值（80%）或低于阈值不弹
    expect(
      evaluateContextWarning(102_400, 128_000, 0.8, {
        autoCompactEnabled: true,
        postCompact: true,
      })
    ).toBeNull();
    // 严格高于设定水位（> 80%）弹压缩后高水位提示
    const warning = evaluateContextWarning(102_401, 128_000, 0.8, {
      autoCompactEnabled: true,
      postCompact: true,
    });
    expect(warning).not.toBeNull();
    expect(warning!.message).toContain("压缩后");
    expect(warning!.message).toContain("102401");
  });
});
