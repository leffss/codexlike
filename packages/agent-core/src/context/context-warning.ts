/**
 * 上下文告警（code review 修复 2，spec 验收场景 4「长任务触发上下文告警」）。
 * 在 /status 的 token 估算（./tokens）基础上，超过阈值时给出中文告警——
 * 阈值 = 模型上下文窗口（Provider Profile 可配，默认 128k）× 占比
 * （执行设置可调，默认 80%，见 evaluateContextWarning 第三参）。
 * 纯函数（浏览器安全）：估算 → 是否告警的决策与文案都在这里，UI 只负责展示。
 */

import { DEFAULT_CONTEXT_WARNING_PERCENT } from "../task/execution-settings";

/** 模型上下文窗口默认值（Provider Profile 未配置 contextWindowTokens 时使用） */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;

/**
 * 告警阈值占上下文窗口的比例（≥80% 即告警）：执行设置票 03 起默认值以整数
 * 百分比落 execution-settings.ts 单一来源（用户可调 50–95），此处换算为占比
 * 保持既有口径（0.8）不变。
 */
export const CONTEXT_WARNING_THRESHOLD_RATIO =
  DEFAULT_CONTEXT_WARNING_PERCENT / 100;

export interface ContextUsageWarning {
  /** 触发告警时的上下文用量估算（tokens） */
  estimatedTokens: number;
  /** 生效的上下文窗口大小（tokens） */
  contextWindowTokens: number;
  /** 用量占窗口的比例（0-1，≥阈值） */
  ratio: number;
  /** 中文告警文案（含用量与建议） */
  message: string;
}

export interface EvaluateContextWarningOptions {
  /**
   * 是否开启了自动压缩（ADR 0047）：
   * - true（自动压缩开启）：正常工作期间不弹出冗余手动压缩提示；
   *   仅当 postCompact=true 且压缩后用量仍严格高于设定水位时提示高水位风险；
   * - false（自动压缩关闭）：用量达到或超过设定水位时提示手动压缩。
   * - undefined（兼容旧 2/3 参调用）：沿用用量 ≥ 阈值即告警的纯阈值语义。
   */
  autoCompactEnabled?: boolean;
  /** 是否刚刚完成一次压缩（手动或自动）后的复评 */
  postCompact?: boolean;
}

/**
 * 评估上下文用量是否触发告警（ADR 0017 / ADR 0047）：
 * - autoCompactEnabled=true 且 !postCompact：返回 null（交由自动压缩无感减负）；
 * - postCompact=true：仅当用量严格高于设定水位（ratio > threshold）时返回压缩后高水位提示；
 * - autoCompactEnabled=false（或未传 options 兼容旧调用）：用量达到或超过设定水位即告警；
 * - contextWindowTokens 缺省或非法（≤0）时按默认 128k 处理；
 * - thresholdRatio 缺省或非法（非有限/≤0）回退默认 0.8。
 */
export function evaluateContextWarning(
  estimatedTokens: number,
  contextWindowTokens?: number,
  thresholdRatio?: number,
  options?: EvaluateContextWarningOptions
): ContextUsageWarning | null {
  const windowTokens =
    contextWindowTokens !== undefined &&
    Number.isFinite(contextWindowTokens) &&
    contextWindowTokens > 0
      ? contextWindowTokens
      : DEFAULT_CONTEXT_WINDOW_TOKENS;
  const threshold =
    thresholdRatio !== undefined &&
    Number.isFinite(thresholdRatio) &&
    thresholdRatio > 0
      ? thresholdRatio
      : CONTEXT_WARNING_THRESHOLD_RATIO;
  const ratio = estimatedTokens / windowTokens;
  const percent = Math.round(ratio * 100);
  const autoCompactEnabled = options?.autoCompactEnabled;
  const postCompact = options?.postCompact === true;

  if (autoCompactEnabled === true) {
    if (!postCompact || ratio <= threshold) {
      return null;
    }
    return {
      estimatedTokens,
      contextWindowTokens: windowTokens,
      ratio,
      message:
        `压缩后上下文用量仍高于设定水位：约 ${estimatedTokens} / ${windowTokens} tokens（${percent}%），` +
        "当前保留内容或单轮输入较大，可减少保留轮数、开启新任务或切换更大窗口模型",
    };
  }

  if (postCompact && ratio > threshold) {
    return {
      estimatedTokens,
      contextWindowTokens: windowTokens,
      ratio,
      message:
        `压缩后上下文用量仍高于设定水位：约 ${estimatedTokens} / ${windowTokens} tokens（${percent}%），` +
        "当前保留内容或单轮输入较大，可减少保留轮数、开启新任务或切换更大窗口模型",
    };
  }

  if (ratio < threshold) {
    return null;
  }

  return {
    estimatedTokens,
    contextWindowTokens: windowTokens,
    ratio,
    message:
      `上下文即将耗尽：约 ${estimatedTokens} / ${windowTokens} tokens（${percent}%），` +
      "建议执行 /compact 或点击输入框容量指示器压缩上下文后继续",
  };
}
