import {
  DEFAULT_AUTO_COMPACT_ENABLED,
  evaluateContextWarning,
  type EvaluateContextWarningOptions,
} from "@codexlike/agent-core";
import type { CodexLikeApi } from "@codexlike/desktop/ipc";

/**
 * 上下文告警与自动压缩联动消费（ADR 0017 / ADR 0047，GLOSSARY「执行设置」「上下文用量」）：
 * - 每次评估逐次读取执行设置（autoCompactEnabled 与 contextWarningThresholdPercent，无快照）；
 * - 自动压缩开启且正常工作期间不弹出冗余手动压缩提示；
 * - 仅在「关闭自动压缩且达到设定水位」或「刚完成压缩后（postCompact=true）仍高于设定水位」时返回告警文案；
 * - 设置读取失败回退默认（autoCompactEnabled=true，threshold=80%），静默不打扰。
 */

/** /status 中告警评估所需字段（WorkspacePage 消费的形状） */
export type ContextWarningStatus = {
  estimatedContextTokens: number;
  contextWindowTokens: number | null;
};

export async function contextWarningMessage(
  api: Pick<CodexLikeApi, "agentSettings">,
  status: ContextWarningStatus,
  options?: Pick<EvaluateContextWarningOptions, "postCompact">
): Promise<string | null> {
  let thresholdPercent: number | undefined;
  let autoCompactEnabled: boolean;
  try {
    const settings = await api.agentSettings.get();
    thresholdPercent = settings.contextWarningThresholdPercent;
    autoCompactEnabled = settings.autoCompactEnabled;
  } catch {
    thresholdPercent = undefined;
    autoCompactEnabled = DEFAULT_AUTO_COMPACT_ENABLED;
  }
  return (
    evaluateContextWarning(
      status.estimatedContextTokens,
      status.contextWindowTokens ?? undefined,
      thresholdPercent === undefined ? undefined : thresholdPercent / 100,
      {
        autoCompactEnabled,
        postCompact: options?.postCompact,
      }
    )?.message ?? null
  );
}
