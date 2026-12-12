import { DEFAULT_CONTEXT_WINDOW_TOKENS } from "../context/context-warning";
import { findPresetModelWindow, inferPresetIdFromBaseURL } from "./presets";
import { parseThinkingProvider, type ThinkingProvider } from "./thinking";

/**
 * Provider Profile：一份 LLM 接入配置（见 GLOSSARY.md）。
 * 全部走 OpenAI 兼容协议（baseURL + apiKey + 结构化模型项列表），可在界面中配置多份并切换。
 */

/** 单个模型项（ADR 0045）：真实请求 ID 与可选展示名/单模型上下文窗口 */
export interface ModelEntry {
  /** User-confirmed endpoint/model support; unknown models never receive binary inputs. */
  imageInput?: boolean;
  /** 真实请求模型 ID（同 Provider Profile 内唯一，任务与子代理持久化外键） */
  id: string;
  /** 可选展示名（仅展示层，留空显示 id） */
  displayName?: string;
  /** 可选单模型上下文窗口（tokens，正整数） */
  contextWindowTokens?: number;
}

/** 宽容输入形态：兼容存量 string 与新结构化 ModelEntry */
export type ModelEntryInput = string | ModelEntry;

/** 一份完整的 Provider Profile（`apiKey` 仅存在于内存与加密落盘形态） */
export interface ProviderProfile {
  /** 稳定标识（存储层生成） */
  id: string;
  /** 可选提供商预设标识（用于徽标、区域端点提示与推荐模型回溯；存量缺省按域名推导） */
  presetId?: string;
  /** 显示名称，如「GLM」「DeepSeek」 */
  name: string;
  /** OpenAI 兼容端点地址，如 `https://open.bigmodel.cn/api/paas/v4` */
  baseURL: string;
  /** API key；本地端点（如 Ollama）允许为空 */
  apiKey: string;
  /**
   * 模型项列表（ADR 0024 / ADR 0045：一份接入配置挂 N 个模型项）。
   * 第一项是新建任务与未显式选模型任务的回退项（无「默认模型」概念）。
   */
  models: ModelEntry[];
  /**
   * 旧版 Profile 级上下文窗口（tokens，可选；存量兼容回退用）。
   * 实际生效窗口由 `resolveContextWindowOf` 按四级优先级解析。
   */
  contextWindowTokens?: number;
  /** 自动识别官方端点；代理/第三方网关可显式指定其思考控制格式。 */
  thinkingProvider?: ThinkingProvider;
}

/** 设置页表单与存储层写入输入（无 `id`，`models` 宽容接受 `string | ModelEntry`） */
export interface ProviderProfileInput {
  presetId?: string;
  name: string;
  baseURL: string;
  apiKey: string;
  models: ModelEntryInput[];
  contextWindowTokens?: number;
  thinkingProvider?: ThinkingProvider;
}

/**
 * 解析后的模型二元组（ADR 0024：任务/子代理的模型选择粒度）：
 * profile 为完整 Provider Profile，model 为该 Profile 模型列表内的具体
 * 真实模型 ID（经 resolveModelOf 归一）——主任务 sendMessage/compact 与子代理
 * SubagentsConfig.resolveModel 均以此形状流转，消费点不再各自内联。
 */
export interface ResolvedModel {
  profile: ProviderProfile;
  model: string;
}

/** 按字段给出中文错误消息；空对象表示校验通过 */
export type ProviderProfileErrors = Partial<
  Record<
    | "name"
    | "baseURL"
    | "apiKey"
    | "models"
    | "contextWindowTokens"
    | "thinkingProvider",
    string
  >
>;

/** 提取模型项的真实请求 ID */
export function modelIdOf(entry: ModelEntryInput): string {
  return typeof entry === "string" ? entry : entry.id;
}

/** 提取模型项的界面展示名（displayName trim 非空则取之，否则回退真实 id） */
export function modelDisplayNameOf(entry: ModelEntryInput): string {
  if (typeof entry === "string") return entry;
  const displayName = entry.displayName?.trim();
  return displayName ? displayName : entry.id;
}

/** 归一化单个模型项（trim id、空白 displayName 归一为 undefined、剥离未定义可选字段） */
export function normalizeModelEntry(entry: ModelEntryInput): ModelEntry {
  if (typeof entry === "string") {
    return { id: entry.trim() };
  }
  const id = entry.id.trim();
  const displayName =
    typeof entry.displayName === "string" && entry.displayName.trim() !== ""
      ? entry.displayName.trim()
      : undefined;
  const contextWindowTokens = entry.contextWindowTokens;
  return {
    id,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(entry.imageInput === true ? { imageInput: true } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
  };
}

/** 归一化模型项列表 */
export function normalizeModelEntries(
  models: readonly ModelEntryInput[]
): ModelEntry[] {
  return models.map(normalizeModelEntry);
}

/** 按真实模型 ID 查找对应 ModelEntry（兼容宽容数组） */
export function findModelEntryOf(
  profile: { models: readonly ModelEntryInput[] },
  modelId?: string | null
): ModelEntry | undefined {
  if (modelId === null || modelId === undefined) return undefined;
  const found = profile.models.find((entry) => modelIdOf(entry) === modelId);
  if (found === undefined) return undefined;
  return typeof found === "string" ? { id: found } : found;
}

/** 判断 Profile 是否包含指定真实模型 ID */
export function hasModelOf(
  profile: { models: readonly ModelEntryInput[] },
  modelId: string
): boolean {
  return profile.models.some((entry) => modelIdOf(entry) === modelId);
}

/**
 * Profile 模型列表第一项的真实请求 ID（ADR 0024：新建任务与未显式选模型任务的回退项）。
 * 校验层保证列表非空；空列表属非法状态，兜底返回空串防崩溃。
 */
export function firstModelOf(profile: {
  models: readonly ModelEntryInput[];
}): string {
  const first = profile.models[0];
  return first !== undefined ? modelIdOf(first) : "";
}

/**
 * 任务级模型解析（ADR 0024）：把 (Profile, model) 二元组里的 model
 * 归一为该 Profile 列表内的有效真实模型 ID——在列表内原样返回；缺省
 * （新建任务未显式选择 / 存量任务无 model 记录）或已从列表删除（记录失效）
 * 一律回退列表第一项。
 */
export function resolveModelOf(
  profile: { models: readonly ModelEntryInput[] },
  model?: string | null
): string {
  return model !== null && model !== undefined && hasModelOf(profile, model)
    ? model
    : firstModelOf(profile);
}

/** 解析指定模型在 Profile 中的展示名（命中模型项则返回其 displayName 或 id，否则回退原 modelId） */
export function resolveModelDisplayNameOf(
  profile: { models: readonly ModelEntryInput[] },
  modelId?: string | null
): string {
  if (!modelId) return "";
  const entry = findModelEntryOf(profile, modelId);
  return entry ? modelDisplayNameOf(entry) : modelId;
}

/**
 * 单模型上下文窗口四级解析（ADR 0045）：
 * 1. 单模型 `ModelEntry.contextWindowTokens`（正整数）
 * 2. 已知预设模型默认窗口（`findPresetModelWindow`）
 * 3. 旧 Profile 级 `contextWindowTokens`（正整数）
 * 4. 全局默认 `DEFAULT_CONTEXT_WINDOW_TOKENS`（128k）
 */
export function resolveContextWindowOf(
  profile: {
    models: readonly ModelEntryInput[];
    contextWindowTokens?: number;
    presetId?: string;
    baseURL?: string;
  },
  modelId?: string | null
): number {
  const resolvedId = resolveModelOf(profile, modelId);
  const entry = findModelEntryOf(profile, resolvedId);
  if (
    entry?.contextWindowTokens !== undefined &&
    Number.isInteger(entry.contextWindowTokens) &&
    entry.contextWindowTokens > 0
  ) {
    return entry.contextWindowTokens;
  }

  const effectivePresetId =
    profile.presetId ??
    (profile.baseURL ? inferPresetIdFromBaseURL(profile.baseURL) : undefined);
  if (resolvedId) {
    const presetWindow = findPresetModelWindow(resolvedId, effectivePresetId);
    if (presetWindow !== undefined && presetWindow > 0) {
      return presetWindow;
    }
  }

  if (
    profile.contextWindowTokens !== undefined &&
    Number.isInteger(profile.contextWindowTokens) &&
    profile.contextWindowTokens > 0
  ) {
    return profile.contextWindowTokens;
  }

  return DEFAULT_CONTEXT_WINDOW_TOKENS;
}

/** 校验 Provider Profile 表单输入（URL 合法、name 非空、模型列表非空/逐项非空/去重、上下文窗口为正整数），供 UI 与存储层共用 */
export function validateProviderProfile(
  input: ProviderProfileInput
): ProviderProfileErrors {
  const errors: ProviderProfileErrors = {};
  try {
    parseThinkingProvider(input.thinkingProvider);
  } catch {
    errors.thinkingProvider = "请选择有效的思考参数格式";
  }

  if (input.name.trim() === "") {
    errors.name = "请填写名称";
  }

  // OpenAI 兼容端点必须是合法 URL（http/https），本地端点如 `http://localhost:11434/v1` 也合法
  try {
    const url = new URL(input.baseURL);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      errors.baseURL = "baseURL 不是合法的 URL";
    }
  } catch {
    errors.baseURL = "baseURL 不是合法的 URL";
  }

  const models = input.models ?? [];
  if (models.length === 0) {
    errors.models = "请至少添加一个模型";
  } else {
    const ids = models.map((item) => modelIdOf(item).trim());
    if (ids.some((id) => id === "")) {
      errors.models = "模型名称不能为空";
    } else if (new Set(ids).size !== models.length) {
      errors.models = "模型名称不能重复";
    }
    for (const item of models) {
      if (
        typeof item === "object" &&
        item !== null &&
        item.contextWindowTokens !== undefined &&
        (!Number.isInteger(item.contextWindowTokens) ||
          item.contextWindowTokens <= 0)
      ) {
        errors.contextWindowTokens = "上下文窗口必须是正整数（tokens）";
        break;
      }
    }
  }

  if (
    errors.contextWindowTokens === undefined &&
    input.contextWindowTokens !== undefined &&
    (!Number.isInteger(input.contextWindowTokens) ||
      input.contextWindowTokens <= 0)
  ) {
    errors.contextWindowTokens = "上下文窗口必须是正整数（tokens）";
  }

  return errors;
}
