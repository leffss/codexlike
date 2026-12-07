import type { ThinkingProvider } from "./thinking";

export type ProviderPresetCategory =
  "official" | "local_or_aggregator" | "custom";

export type ProviderPresetId =
  | "openai"
  | "glm"
  | "deepseek"
  | "qwen"
  | "kimi"
  | "gemini"
  | "claude"
  | "ollama"
  | "openrouter"
  | "custom";

export interface RecommendedModel {
  /** 真实请求模型 ID */
  id: string;
  /** 推荐默认显示名 */
  displayName?: string;
  /** 已知默认上下文窗口（tokens） */
  contextWindowTokens?: number;
  /** 补充说明 */
  note?: string;
}

export interface ProviderPresetEndpoint {
  label: string;
  url: string;
}

export interface ProviderPreset {
  id: ProviderPresetId;
  name: string;
  shortTag: string;
  category: ProviderPresetCategory;
  description: string;
  defaultBaseURL: string;
  altEndpoints?: readonly ProviderPresetEndpoint[];
  defaultThinkingProvider: ThinkingProvider;
  requiresApiKey: boolean;
  recommendedModels: readonly RecommendedModel[];
}

/**
 * 10 项内置提供商预设目录（ADR 0045）：
 * 7 家官方直连 + 2 家本地/聚合路由 + 1 项自定义兼容端点。
 * 端点域名与官方推荐模型清单与 thinking.ts（ADR 0044）保持一致。
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    name: "OpenAI",
    shortTag: "OA",
    category: "official",
    description: "官方 GPT-5 / GPT-6 / o 系列推理模型",
    defaultBaseURL: "https://api.openai.com/v1",
    defaultThinkingProvider: "auto",
    requiresApiKey: true,
    recommendedModels: [
      { id: "gpt-5.4", displayName: "GPT-5.4", contextWindowTokens: 1_000_000 },
      { id: "gpt-5.2", displayName: "GPT-5.2", contextWindowTokens: 400_000 },
      {
        id: "gpt-5-mini",
        displayName: "GPT-5 mini",
        contextWindowTokens: 400_000,
      },
      { id: "o4-mini", displayName: "o4-mini", contextWindowTokens: 200_000 },
    ],
  },
  {
    id: "glm",
    name: "GLM / 智谱",
    shortTag: "智谱",
    category: "official",
    description: "智谱开放平台与海外 Z.AI 官方端点",
    defaultBaseURL: "https://open.bigmodel.cn/api/paas/v4",
    altEndpoints: [
      { label: "国内站", url: "https://open.bigmodel.cn/api/paas/v4" },
      { label: "海外 Z.AI", url: "https://api.z.ai/api/paas/v4" },
    ],
    defaultThinkingProvider: "auto",
    requiresApiKey: true,
    recommendedModels: [
      { id: "glm-5.4", displayName: "GLM-5.4", contextWindowTokens: 200_000 },
      {
        id: "glm-5.3-flash",
        displayName: "GLM-5.3 Flash",
        contextWindowTokens: 128_000,
      },
      { id: "glm-5.2", displayName: "GLM-5.2", contextWindowTokens: 200_000 },
      { id: "glm-4.7", displayName: "GLM-4.7", contextWindowTokens: 200_000 },
    ],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    shortTag: "DS",
    category: "official",
    description: "DeepSeek 官方推理与高速对话模型",
    defaultBaseURL: "https://api.deepseek.com/v1",
    defaultThinkingProvider: "auto",
    requiresApiKey: true,
    recommendedModels: [
      {
        id: "deepseek-v4-pro",
        displayName: "DeepSeek V4 Pro",
        contextWindowTokens: 128_000,
      },
      {
        id: "deepseek-flash",
        displayName: "DeepSeek Flash",
        contextWindowTokens: 128_000,
      },
    ],
  },
  {
    id: "qwen",
    name: "Qwen / 百炼",
    shortTag: "千问",
    category: "official",
    description: "阿里云百炼 OpenAI 兼容端点（国内 / 国际）",
    defaultBaseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    altEndpoints: [
      {
        label: "国内（北京）",
        url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      },
      {
        label: "国际（新加坡）",
        url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      },
    ],
    defaultThinkingProvider: "auto",
    requiresApiKey: true,
    recommendedModels: [
      {
        id: "qwen4-max",
        displayName: "Qwen4 Max",
        contextWindowTokens: 256_000,
      },
      {
        id: "qwen3.8-max",
        displayName: "Qwen3.8 Max",
        contextWindowTokens: 1_000_000,
      },
      {
        id: "qwen3.8-flash",
        displayName: "Qwen3.8 Flash",
        contextWindowTokens: 1_000_000,
      },
      {
        id: "qwen-plus",
        displayName: "Qwen Plus",
        contextWindowTokens: 128_000,
      },
    ],
  },
  {
    id: "kimi",
    name: "Kimi / 月之暗面",
    shortTag: "Kimi",
    category: "official",
    description: "Moonshot / Kimi 官方长上下文与 K3 推理系列",
    defaultBaseURL: "https://api.moonshot.cn/v1",
    altEndpoints: [
      { label: "国内站", url: "https://api.moonshot.cn/v1" },
      { label: "国际站", url: "https://api.moonshot.ai/v1" },
    ],
    defaultThinkingProvider: "auto",
    requiresApiKey: true,
    recommendedModels: [
      {
        id: "kimi-k3.1-pro",
        displayName: "Kimi K3.1 Pro",
        contextWindowTokens: 256_000,
      },
      {
        id: "kimi-k3",
        displayName: "Kimi K3",
        contextWindowTokens: 256_000,
      },
    ],
  },
  {
    id: "gemini",
    name: "Gemini",
    shortTag: "GM",
    category: "official",
    description: "Google Gemini 官方 OpenAI 兼容层",
    defaultBaseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultThinkingProvider: "auto",
    requiresApiKey: true,
    recommendedModels: [
      {
        id: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        contextWindowTokens: 1_000_000,
      },
      {
        id: "gemini-4-carbon",
        displayName: "Gemini 4 Carbon",
        contextWindowTokens: 1_000_000,
      },
      {
        id: "gemini-3.8-flash",
        displayName: "Gemini 3.8 Flash",
        contextWindowTokens: 1_000_000,
      },
      {
        id: "gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
        contextWindowTokens: 1_000_000,
      },
    ],
  },
  {
    id: "claude",
    name: "Claude 官方兼容",
    shortTag: "CL",
    category: "official",
    description: "Anthropic OpenAI 兼容接口（思考默认由服务端控制）",
    defaultBaseURL: "https://api.anthropic.com/v1",
    defaultThinkingProvider: "auto",
    requiresApiKey: true,
    recommendedModels: [
      {
        id: "claude-opus-4-6",
        displayName: "Claude Opus 4.6",
        contextWindowTokens: 200_000,
      },
      {
        id: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        contextWindowTokens: 200_000,
      },
    ],
  },
  {
    id: "ollama",
    name: "Ollama（本机）",
    shortTag: "OL",
    category: "local_or_aggregator",
    description: "本地运行的开源模型服务，API Key 可留空",
    defaultBaseURL: "http://localhost:11434/v1",
    defaultThinkingProvider: "legacy",
    requiresApiKey: false,
    recommendedModels: [
      {
        id: "qwen3-coder:32b",
        displayName: "Qwen3 Coder 32B",
        contextWindowTokens: 128_000,
      },
      {
        id: "deepseek-r1:32b",
        displayName: "DeepSeek R1 32B",
        contextWindowTokens: 128_000,
      },
      {
        id: "llama3.3:70b",
        displayName: "Llama 3.3 70B",
        contextWindowTokens: 128_000,
      },
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    shortTag: "OR",
    category: "local_or_aggregator",
    description: "多厂商聚合路由网关，支持远端拉取数百模型",
    defaultBaseURL: "https://openrouter.ai/api/v1",
    defaultThinkingProvider: "legacy",
    requiresApiKey: true,
    recommendedModels: [
      {
        id: "openai/gpt-5.2",
        displayName: "GPT-5.2 (OR)",
        contextWindowTokens: 400_000,
      },
      {
        id: "anthropic/claude-opus-4-6",
        displayName: "Claude Opus 4.6",
        contextWindowTokens: 200_000,
      },
      {
        id: "google/gemini-4-neon",
        displayName: "Gemini 4 Neon",
        contextWindowTokens: 1_000_000,
      },
      {
        id: "deepseek/deepseek-v4-pro",
        displayName: "DeepSeek V4 Pro",
        contextWindowTokens: 128_000,
      },
    ],
  },
  {
    id: "custom",
    name: "自定义兼容端点",
    shortTag: "自定",
    category: "custom",
    description: "第三方中转站、公司内部网关、vLLM / LiteLLM 等",
    defaultBaseURL: "",
    defaultThinkingProvider: "legacy",
    requiresApiKey: true,
    recommendedModels: [],
  },
];

const CUSTOM_PRESET: ProviderPreset =
  PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1]!;

const HOST_TO_PRESET: ReadonlyArray<readonly [string, ProviderPresetId]> = [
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
  ["openrouter.ai", "openrouter"],
];

export function findProviderPreset(
  id?: string | null
): ProviderPreset | undefined {
  if (!id) return undefined;
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}

/** 按 baseURL 域名推导存量配置的预设 ID（无匹配时归为 custom） */
export function inferPresetIdFromBaseURL(baseURL?: string): ProviderPresetId {
  if (!baseURL) return "custom";
  try {
    const parsed = new URL(baseURL);
    const host = parsed.hostname.toLowerCase();
    const matched = HOST_TO_PRESET.find(([domain]) => host === domain);
    if (matched) return matched[1];
    if (
      (host === "localhost" || host === "127.0.0.1") &&
      parsed.port === "11434"
    ) {
      return "ollama";
    }
  } catch {
    return "custom";
  }
  return "custom";
}

/** 优先按 presetId 查预设，缺省按 baseURL 域名推导，最终回退 custom */
export function resolveProviderPreset(profile: {
  presetId?: string;
  baseURL?: string;
}): ProviderPreset {
  const byId = findProviderPreset(profile.presetId);
  if (byId) return byId;
  const inferred = inferPresetIdFromBaseURL(profile.baseURL);
  return findProviderPreset(inferred) ?? CUSTOM_PRESET;
}

/**
 * 查询已知预设模型的默认上下文窗口（tokens）。
 * 若提供 presetId，优先匹配该预设推荐清单，未命中再查全部预设目录。
 */
export function findPresetModelWindow(
  modelId: string,
  presetId?: string
): number | undefined {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return undefined;
  const preferred = findProviderPreset(presetId);
  if (preferred) {
    const hit = preferred.recommendedModels.find(
      (model) => model.id.toLowerCase() === normalized
    );
    if (hit?.contextWindowTokens !== undefined) return hit.contextWindowTokens;
  }
  for (const preset of PROVIDER_PRESETS) {
    const hit = preset.recommendedModels.find(
      (model) => model.id.toLowerCase() === normalized
    );
    if (hit?.contextWindowTokens !== undefined) return hit.contextWindowTokens;
  }
  return undefined;
}
