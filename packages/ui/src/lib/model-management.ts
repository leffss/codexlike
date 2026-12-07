import {
  thinkingCapability,
  type ConnectionProbeResult,
  type ThinkingCapability,
  type ThinkingProvider,
} from "@codexlike/agent-core";

export const THINKING_PROVIDER_LABELS: Record<ThinkingProvider, string> = {
  auto: "自动识别官方端点",
  openai: "OpenAI",
  glm: "GLM / 智谱",
  deepseek: "DeepSeek",
  qwen: "Qwen / 百炼",
  kimi: "Kimi / 月之暗面",
  gemini: "Gemini",
  claude: "Claude 官方兼容",
  legacy: "通用兼容（未确认）",
};

export function formatContextWindow(tokens?: number): string {
  if (!tokens || tokens <= 0) return "128K";
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

export function extractHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.trim() || "未填写地址";
  }
}

/** 解析手动批量输入（支持换行、英文逗号、中文逗号，自动去空白与去重） */
export function parseManualModelInput(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\r\n,，]+/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

export interface ModelThinkingSummary {
  capability: ThinkingCapability;
  badgeText: string;
  tone: "info" | "warn" | "neutral";
}

export function getModelThinkingSummary(
  baseURL: string,
  thinkingProvider: ThinkingProvider,
  modelId: string
): ModelThinkingSummary {
  const capability = thinkingCapability({ baseURL, thinkingProvider }, modelId);
  if (capability.provider === "legacy") {
    return {
      capability,
      badgeText: "通用兼容（未确认）",
      tone: "warn",
    };
  }
  if (capability.efforts.length <= 1) {
    return {
      capability,
      badgeText: `${THINKING_PROVIDER_LABELS[capability.provider]} · 仅默认`,
      tone: "neutral",
    };
  }
  const hasLevels = capability.efforts.some((effort) =>
    ["minimal", "low", "medium", "high", "xhigh", "max"].includes(effort)
  );
  return {
    capability,
    badgeText: hasLevels
      ? `${THINKING_PROVIDER_LABELS[capability.provider]} · ${capability.efforts.length} 档`
      : `${THINKING_PROVIDER_LABELS[capability.provider]} · 开关`,
    tone: "info",
  };
}

export function formatProbeBadgeText(result: ConnectionProbeResult): string {
  if (result.ok) {
    return `✓ ${result.latencyMs}ms`;
  }
  switch (result.kind) {
    case "auth":
      return "✕ 鉴权失败";
    case "not_found":
      return "✕ 模型不可用";
    case "rate_limit":
      return "✕ 限流";
    case "timeout":
      return "✕ 超时";
    case "invalid_url":
      return "✕ 地址无效";
    case "network":
      return "✕ 网络失败";
    default:
      return "✕ 连接异常";
  }
}
