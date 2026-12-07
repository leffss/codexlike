import type { ProviderProfile } from "./provider-profile";

/** auto 是省略控制参数，on 是显式开启；二者不是同一种模式。 */
export const THINKING_EFFORTS = [
  "auto",
  "off",
  "on",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingEffort = (typeof THINKING_EFFORTS)[number];

export const THINKING_PROVIDERS = [
  "auto",
  "openai",
  "glm",
  "deepseek",
  "qwen",
  "kimi",
  "gemini",
  "claude",
  "legacy",
] as const;
export type ThinkingProvider = (typeof THINKING_PROVIDERS)[number];

export function parseThinkingEffort(value: unknown): ThinkingEffort {
  if (value === undefined) return "auto";
  if (
    typeof value === "string" &&
    THINKING_EFFORTS.includes(value as ThinkingEffort)
  )
    return value as ThinkingEffort;
  throw new Error(`无效的思考档位：${String(value)}`);
}

export function parseThinkingProvider(value: unknown): ThinkingProvider {
  if (value === undefined) return "auto";
  if (
    typeof value === "string" &&
    THINKING_PROVIDERS.includes(value as ThinkingProvider)
  )
    return value as ThinkingProvider;
  throw new Error(`无效的思考参数格式：${String(value)}`);
}

export interface ThinkingCapability {
  provider: Exclude<ThinkingProvider, "auto">;
  efforts: readonly ThinkingEffort[];
  /** 所选端点/模型的能力说明；UI 与请求投影共用同一份判断。 */
  description: string;
  /** 这些协议的工具续轮必须回传 SDK 返回的 reasoning part。 */
  replayReasoning: boolean;
}

type ThinkingTarget = Pick<ProviderProfile, "baseURL" | "thinkingProvider">;

function providerOf(profile: ThinkingTarget): ThinkingCapability["provider"] {
  const configured = parseThinkingProvider(profile.thinkingProvider);
  if (configured !== "auto") return configured;
  let host: string;
  try {
    host = new URL(profile.baseURL).hostname.toLowerCase();
  } catch {
    return "legacy";
  }
  // 只识别官方域名，不从名称、URL 子串或第三方托管模型名猜协议。
  const domains: [string, ThinkingCapability["provider"]][] = [
    ["api.openai.com", "openai"],
    ["open.bigmodel.cn", "glm"],
    ["api.z.ai", "glm"],
    ["api.deepseek.com", "deepseek"],
    ["dashscope.aliyuncs.com", "qwen"],
    ["dashscope-intl.aliyuncs.com", "qwen"],
    ["dashscope-us.aliyuncs.com", "qwen"],
    ["api.moonshot.cn", "kimi"],
    ["api.moonshot.ai", "kimi"],
    ["api.kimi.com", "kimi"],
    ["generativelanguage.googleapis.com", "gemini"],
    ["api.anthropic.com", "claude"],
  ];
  return domains.find(([domain]) => host === domain)?.[1] ?? "legacy";
}

/** 已核对的官方模型能力，来源和兼容边界见 ADR 0044。未知变体不继承较近型号的能力。 */
export function thinkingCapability(
  profile: ThinkingTarget,
  model: string
): ThinkingCapability {
  const provider = providerOf(profile);
  const id = model.toLowerCase();
  let efforts: readonly ThinkingEffort[] = ["auto"];
  let description = "未确认此模型的思考选项，采用服务端默认";
  let replayReasoning = false;
  switch (provider) {
    case "legacy":
      efforts = ["auto", "low", "medium", "high", "off"];
      description =
        "通用兼容：支持情况未确认；可在提供商设置中指定思考参数格式";
      break;
    case "openai":
      // 日期快照沿用同一精确型号的契约，其他后缀（如 pro/codex）须单独核对。
      if (/^gpt-5(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/.test(id))
        efforts = ["auto", "minimal", "low", "medium", "high"];
      else if (/^gpt-5\.1(?:-\d{4}-\d{2}-\d{2})?$/.test(id))
        efforts = ["auto", "off", "low", "medium", "high"];
      else if (/^gpt-5\.(?:2|4|5)(?:-\d{4}-\d{2}-\d{2})?$/.test(id))
        efforts = ["auto", "off", "low", "medium", "high", "xhigh"];
      else if (
        /^(?:gpt-6\.2-(?:astra|sol)|gpt-6-astra|gpt-6\.1-sol)(?:-\d{4}-\d{2}-\d{2})?$/.test(
          id
        )
      )
        efforts = ["auto", "low", "medium", "high", "xhigh", "max"];
      else if (
        /^(?:gpt-6\.1-terra|gpt-6-luna)(?:-\d{4}-\d{2}-\d{2})?$/.test(id)
      )
        efforts = ["auto", "off", "low", "medium", "high", "xhigh", "max"];
      else if (/^(?:o1|o3|o3-mini|o4-mini)(?:-\d{4}-\d{2}-\d{2})?$/.test(id))
        efforts = ["auto", "low", "medium", "high"];
      description =
        efforts.length > 1 ? "OpenAI 官方推理等级；关对应 none" : description;
      if (id.startsWith("gpt-6") && efforts.length > 1)
        description += id.startsWith("gpt-6-luna")
          ? "；此型号在 Chat Completions 中仅关闭思考时支持工具调用"
          : "；此型号的思考工具调用需要 Responses API，当前仅兼容等级参数";
      break;
    case "glm":
      if (
        /^glm-(?:4\.[567](?:v|-flash|-flashx)?|5(?:\.1)?(?:-turbo)?|5v-turbo)$/.test(
          id
        )
      ) {
        efforts = ["auto", "on", "off"];
        description =
          "GLM 思考开关；部分型号由模型动态判断是否思考，不支持独立等级";
      } else if (id === "glm-5.2") {
        efforts = ["auto", "on", "high", "max", "off"];
        description = "GLM-5.2 思考开关与官方推理等级";
      } else if (/^glm-(?:5\.3(?:-flash|-flashx)?|5\.4)$/.test(id)) {
        efforts = [
          "auto",
          "on",
          "low",
          "high",
          "max",
          ...(id.endsWith("-flashx") ? ["off" as const] : []),
        ];
        description = "GLM 官方推理等级；强制思考型号不提供关闭";
      }
      break;
    case "deepseek":
      if (["deepseek-flash", "deepseek-v4-pro"].includes(id)) {
        efforts = ["auto", "on", "low", "high", "max", "off"];
        replayReasoning = true;
        description = "DeepSeek 思考开关与官方等级；工具续轮保留思考内容";
      }
      break;
    case "qwen":
      if (
        [
          "qwen4-max",
          "qwen3.8-max",
          "qwen3.8-flash",
          "qwen3.8-27b",
          "qwen3.7-plus",
          "qwen3.7-flash",
          "qwen3.6-plus",
          "qwen3.6-flash",
          "qwen3.5-plus",
          "qwen3.5-flash",
          "qwen-plus",
          "qwen-flash",
        ].includes(id)
      ) {
        efforts = ["auto", "on", "off"];
        description =
          "百炼混合思考模型：使用 enable_thinking 开关，不虚构强度等级";
      } else if (["qwen3.8-2.4t-a95b", "qwen3.7-max-preview"].includes(id)) {
        description = "此百炼模型固定开启思考，不支持关闭或独立等级";
      }
      break;
    case "kimi":
      if (["kimi-k3", "kimi-k3.1-pro"].includes(id)) {
        efforts = ["auto", "low", "high", "max"];
        replayReasoning = true;
        description =
          "Kimi 强制思考模型，只发送 reasoning_effort；工具续轮保留思考内容";
      }
      break;
    case "gemini":
      if (
        /^gemini-2\.5-(?:pro|flash|flash-lite)(?:-preview(?:-\d{2}-\d{2})?)?$/.test(
          id
        )
      ) {
        efforts = [
          "auto",
          "minimal",
          "low",
          "medium",
          "high",
          ...(id.includes("-pro") ? [] : ["off" as const]),
        ];
        description = "Gemini 2.5 兼容等级映射到思考预算；Pro 不支持关闭";
      } else if (/^gemini-3-pro(?:-preview)?$/.test(id)) {
        efforts = ["auto", "low", "high"];
        description = "Gemini Pro 支持低/高思考，不支持关闭";
      } else if (
        /^gemini-(?:3-flash|3\.1-flash-lite|3\.5-flash-lite|3\.6-flash)(?:-preview)?$/.test(
          id
        )
      ) {
        efforts = ["auto", "minimal", "low", "medium", "high"];
        description = "Gemini 思考等级；极低仍可能思考，不等于关闭";
      } else if (["gemini-4-neon", "gemini-4-hydrogen"].includes(id)) {
        efforts = ["auto", "low", "medium", "high", "xhigh"];
        description = "Gemini 4 官方兼容等级，不支持关闭";
      } else if (
        [
          "gemini-4-carbon",
          "gemini-4-argon",
          "gemini-3.8-flash",
          "gemini-3.1-pro-preview",
        ].includes(id)
      ) {
        efforts = ["auto", "low", "medium", "high"];
        description = "Gemini 官方思考等级，不支持关闭";
      }
      break;
    case "claude":
      description =
        "Claude 官方兼容接口忽略推理等级；自适应思考需要原生 Messages API";
      break;
  }
  return { provider, efforts, description, replayReasoning };
}

/** 旧偏好/跨模型子代理不支持的档位回到服务端默认；不将等级猜映射到另一等级。 */
export function effectiveThinkingEffort(
  capability: ThinkingCapability,
  effort: ThinkingEffort
): ThinkingEffort {
  return capability.efforts.includes(effort) ? effort : "auto";
}

export function thinkingRequestOptions(
  capability: ThinkingCapability,
  requested: ThinkingEffort
) {
  const effort = effectiveThinkingEffort(capability, requested);
  if (effort === "auto") return {};
  switch (capability.provider) {
    case "openai":
    case "gemini":
      return { reasoning_effort: effort === "off" ? "none" : effort };
    case "kimi":
      return { reasoning_effort: effort };
    case "qwen":
      return { enable_thinking: effort === "on" };
    case "glm":
    case "deepseek":
    case "legacy":
      return {
        thinking: { type: effort === "off" ? "disabled" : "enabled" },
        ...(effort === "on" || effort === "off"
          ? {}
          : { reasoning_effort: effort }),
      };
    case "claude":
      return {};
  }
}
