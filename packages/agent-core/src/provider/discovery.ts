import { findPresetModelWindow } from "./presets";

export interface RemoteModelCandidate {
  id: string;
  ownedBy?: string;
  contextWindowTokens?: number;
  isChatModel: boolean;
}

export type FetchRemoteModelsErrorKind =
  | "invalid_url"
  | "auth"
  | "unsupported"
  | "timeout"
  | "network"
  | "invalid_response";

export type FetchRemoteModelsResult =
  | {
      ok: true;
      latencyMs: number;
      models: RemoteModelCandidate[];
    }
  | {
      ok: false;
      kind: FetchRemoteModelsErrorKind;
      latencyMs: number;
      status?: number;
      message: string;
    };

export type ConnectionProbeErrorKind =
  | "invalid_url"
  | "auth"
  | "not_found"
  | "rate_limit"
  | "timeout"
  | "network"
  | "unknown";

export type ConnectionProbeResult =
  | {
      ok: true;
      model: string;
      latencyMs: number;
      message: string;
    }
  | {
      ok: false;
      model: string;
      kind: ConnectionProbeErrorKind;
      latencyMs: number;
      status?: number;
      message: string;
    };

export interface FetchRemoteModelsInput {
  baseURL: string;
  apiKey?: string;
}

export interface TestModelConnectionInput {
  baseURL: string;
  apiKey?: string;
  model: string;
}

export interface ProviderProbeOptions {
  /** 自定义 fetch（测试注入 seam，默认使用 globalThis.fetch） */
  fetch?: typeof globalThis.fetch;
  /** 超时时间（毫秒） */
  timeoutMs?: number;
}

const DEFAULT_FETCH_MODELS_TIMEOUT_MS = 10_000;
const DEFAULT_TEST_CONNECTION_TIMEOUT_MS = 15_000;

/** 常见非对话模型（向量、语音、图像、审核、重排等）命名特征，供 UI 过滤开关使用 */
const NON_CHAT_MODEL_PATTERN =
  /(?:^|[-_/.:])(embedding|embed|whisper|tts|dall-?e|moderation|omni-moderation|rerank|reranker|bge|transcribe|speech|audio|sora|imagen|veo|cogview|cogvideo|wanx|flux|stable-diffusion|sdxl|text-similarity|text-search|code-search|davinci-002|babbage-002)(?:$|[-_/.:\d])/i;

export function isLikelyChatModel(modelId: string): boolean {
  return !NON_CHAT_MODEL_PATTERN.test(modelId.trim());
}

/** 校验并规范化 OpenAI 兼容端点 baseURL（去除结尾多余斜杠） */
function normalizeEndpointBaseURL(baseURL: string): string | null {
  const trimmed = baseURL.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return trimmed.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** 清理错误消息，绝不回显 API Key 并限制长度 */
function sanitizeDetail(text: string, apiKey?: string): string {
  let clean = text.replace(/\s+/g, " ").trim();
  const key = apiKey?.trim();
  if (key && key.length >= 4) {
    clean = clean.split(key).join("[REDACTED]");
  }
  if (clean.length > 160) {
    clean = `${clean.slice(0, 157)}...`;
  }
  return clean;
}

function extractErrorMessage(bodyText: string, apiKey?: string): string {
  if (!bodyText.trim()) return "";
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: unknown; code?: unknown } | string;
      message?: unknown;
    };
    if (typeof parsed.error === "string") {
      return sanitizeDetail(parsed.error, apiKey);
    }
    if (
      parsed.error &&
      typeof parsed.error === "object" &&
      typeof parsed.error.message === "string"
    ) {
      return sanitizeDetail(parsed.error.message, apiKey);
    }
    if (typeof parsed.message === "string") {
      return sanitizeDetail(parsed.message, apiKey);
    }
  } catch {
    // 非 JSON 错误体直接截断清洗
  }
  return sanitizeDetail(bodyText, apiKey);
}

function isAbortLikeError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof Error) {
    return error.name === "AbortError" || error.name === "TimeoutError";
  }
  return false;
}

function extractPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  return undefined;
}

/**
 * 远端模型发现（免费 `GET <baseURL>/models`）：
 * 适用于草稿态连接检查与拉取候选池，失败返回结构化中文分类错误、绝不抛未捕获异常。
 */
export async function fetchRemoteModels(
  input: FetchRemoteModelsInput,
  options: ProviderProbeOptions = {}
): Promise<FetchRemoteModelsResult> {
  const baseURL = normalizeEndpointBaseURL(input.baseURL ?? "");
  if (baseURL === null) {
    return {
      ok: false,
      kind: "invalid_url",
      latencyMs: 0,
      message: "baseURL 不是合法的 http(s) 地址，无法拉取远端模型",
    };
  }

  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_FETCH_MODELS_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  const trimmedKey = input.apiKey?.trim();
  if (trimmedKey) {
    headers["Authorization"] = `Bearer ${trimmedKey}`;
  }

  try {
    const response = await fetchFn(`${baseURL}/models`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        kind: "auth",
        latencyMs,
        status: response.status,
        message: `鉴权失败（${response.status}）：API Key 无效、已过期或权限不足`,
      };
    }
    if (response.status === 404 || response.status === 405) {
      return {
        ok: false,
        kind: "unsupported",
        latencyMs,
        status: response.status,
        message: `该端点未实现 GET /models（${response.status}），可直接使用推荐模型或手动输入模型 ID`,
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        kind: "network",
        latencyMs,
        status: response.status,
        message: `拉取远端模型失败（HTTP ${response.status}）`,
      };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        kind: "invalid_response",
        latencyMs,
        status: response.status,
        message: "远端 /models 返回了非 JSON 响应，无法解析模型列表",
      };
    }

    const rawList =
      payload !== null &&
      typeof payload === "object" &&
      Array.isArray((payload as { data?: unknown }).data)
        ? (payload as { data: unknown[] }).data
        : null;

    if (rawList === null) {
      return {
        ok: false,
        kind: "invalid_response",
        latencyMs,
        status: response.status,
        message:
          "远端 /models 响应格式不符合 OpenAI 兼容约定（缺少 data 数组）",
      };
    }

    const seen = new Set<string>();
    const models: RemoteModelCandidate[] = [];
    for (const item of rawList) {
      if (item === null || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj["id"] === "string" ? obj["id"].trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const ownedBy =
        typeof obj["owned_by"] === "string" && obj["owned_by"].trim() !== ""
          ? obj["owned_by"].trim()
          : undefined;
      const contextWindowTokens =
        extractPositiveInt(obj["context_length"]) ??
        extractPositiveInt(obj["context_window"]) ??
        extractPositiveInt(obj["contextWindowTokens"]) ??
        findPresetModelWindow(id);
      models.push({
        id,
        ...(ownedBy !== undefined ? { ownedBy } : {}),
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
        isChatModel: isLikelyChatModel(id),
      });
    }

    return {
      ok: true,
      latencyMs,
      models,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (isAbortLikeError(error, controller.signal)) {
      return {
        ok: false,
        kind: "timeout",
        latencyMs,
        message: `拉取远端模型超时（${Math.max(1, Math.round(timeoutMs / 1000))}s），请检查网络或代理设置`,
      };
    }
    return {
      ok: false,
      kind: "network",
      latencyMs,
      message: "无法连接到远端端点，请检查地址、网络或代理配置",
    };
  } finally {
    clearTimeout(timer);
  }
}

const MODEL_NOT_FOUND_PATTERN =
  /model.*(not found|does not exist|invalid|unknown|unavailable)|no such model|unknown model|model_not_found/i;

/**
 * 单模型极简探针测连（`POST <baseURL>/chat/completions`，`max_tokens: 1`，`stream: false`）：
 * 零重试、默认 15s 超时、不经任务循环也不落盘；错误消息绝不回显 API Key。
 */
export async function testModelConnection(
  input: TestModelConnectionInput,
  options: ProviderProbeOptions = {}
): Promise<ConnectionProbeResult> {
  const model = (input.model ?? "").trim();
  const baseURL = normalizeEndpointBaseURL(input.baseURL ?? "");
  if (baseURL === null) {
    return {
      ok: false,
      model,
      kind: "invalid_url",
      latencyMs: 0,
      message: "baseURL 不是合法的 http(s) 地址，无法发起连接探针",
    };
  }
  if (!model) {
    return {
      ok: false,
      model: "",
      kind: "not_found",
      latencyMs: 0,
      message: "请先指定要测试的模型 ID",
    };
  }

  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TEST_CONNECTION_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const trimmedKey = input.apiKey?.trim();
  if (trimmedKey) {
    headers["Authorization"] = `Bearer ${trimmedKey}`;
  }

  try {
    const response = await fetchFn(`${baseURL}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        stream: false,
      }),
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (response.ok) {
      let bodyText = "";
      try {
        bodyText = await response.text();
      } catch {
        // 忽略正文读取异常，2xx 视为可用
      }
      if (bodyText.trim()) {
        try {
          const parsed = JSON.parse(bodyText) as {
            error?: unknown;
            choices?: unknown;
          };
          if (parsed && parsed.error && !Array.isArray(parsed.choices)) {
            const detail = extractErrorMessage(bodyText, trimmedKey);
            const isNotFound = MODEL_NOT_FOUND_PATTERN.test(detail);
            return {
              ok: false,
              model,
              kind: isNotFound ? "not_found" : "unknown",
              latencyMs,
              status: response.status,
              message: isNotFound
                ? `模型不可用：服务端未找到「${model}」`
                : detail
                  ? `探针失败：${detail}`
                  : "探针失败：服务端返回了错误响应",
            };
          }
        } catch {
          // 非 JSON 2xx（如某些兼容层空响应或流片段）仍视为可达
        }
      }
      return {
        ok: true,
        model,
        latencyMs,
        message: `探针正常 · ${latencyMs} ms`,
      };
    }

    let bodyText = "";
    try {
      bodyText = await response.text();
    } catch {
      bodyText = "";
    }
    const detail = extractErrorMessage(bodyText, trimmedKey);

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        model,
        kind: "auth",
        latencyMs,
        status: response.status,
        message: `鉴权失败（${response.status}）：API Key 无效或权限不足`,
      };
    }
    if (response.status === 429) {
      return {
        ok: false,
        model,
        kind: "rate_limit",
        latencyMs,
        status: response.status,
        message: "请求限流或额度不足（429），请稍后重试或检查配额",
      };
    }
    if (
      response.status === 404 ||
      ((response.status === 400 || response.status === 422) &&
        MODEL_NOT_FOUND_PATTERN.test(detail))
    ) {
      return {
        ok: false,
        model,
        kind: "not_found",
        latencyMs,
        status: response.status,
        message: `模型不可用（${response.status}）：服务端未找到「${model}」`,
      };
    }
    return {
      ok: false,
      model,
      kind: "unknown",
      latencyMs,
      status: response.status,
      message: detail
        ? `探针失败（HTTP ${response.status}）：${detail}`
        : `探针失败（HTTP ${response.status}）`,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (isAbortLikeError(error, controller.signal)) {
      return {
        ok: false,
        model,
        kind: "timeout",
        latencyMs,
        message: `探针超时（${Math.max(1, Math.round(timeoutMs / 1000))}s）：端点未在规定时间内响应`,
      };
    }
    return {
      ok: false,
      model,
      kind: "network",
      latencyMs,
      message: "连接失败：无法到达目标端点，请检查地址与网络",
    };
  } finally {
    clearTimeout(timer);
  }
}
