import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import {
  THINKING_PROVIDERS,
  findPresetModelWindow,
  modelDisplayNameOf,
  parseThinkingProvider,
  resolveContextWindowOf,
  resolveProviderPreset,
  validateProviderProfile,
  type ConnectionProbeResult,
  type FetchRemoteModelsResult,
  type ModelEntry,
  type ProviderPreset,
  type ProviderProfile,
  type ProviderProfileInput,
  type ThinkingProvider,
} from "@codexlike/agent-core";

import {
  THINKING_PROVIDER_LABELS,
  formatContextWindow,
  getModelThinkingSummary,
  parseManualModelInput,
} from "../lib/model-management";

export type ProviderDrawerMode =
  | { kind: "new"; preset: ProviderPreset; existingCount: number }
  | { kind: "edit"; profile: ProviderProfile; initialStep: 1 | 2 };

interface DraftModelItem {
  imageInput?: boolean;
  id: string;
  displayName: string;
  /** 以原始字符串保存输入，以便非法值（0/负数/小数/非数字）能被明确拦截提示 */
  windowText: string;
}

interface DrawerDraft {
  mode: "new" | "edit";
  id?: string;
  presetId: string;
  name: string;
  baseURL: string;
  apiKey: string;
  thinkingProvider: ThinkingProvider;
  legacyContextWindowTokens?: number;
  models: DraftModelItem[];
}

function buildInitialDraft(target: ProviderDrawerMode): DrawerDraft {
  if (target.kind === "new") {
    const { preset, existingCount } = target;
    const defaultName =
      preset.id === "custom"
        ? existingCount > 0
          ? `自定义端点 ${existingCount + 1}`
          : "自定义端点"
        : existingCount > 0
          ? `${preset.name}（${existingCount + 1}）`
          : preset.name;
    return {
      mode: "new",
      presetId: preset.id,
      name: defaultName,
      baseURL: preset.defaultBaseURL,
      apiKey: "",
      thinkingProvider: preset.defaultThinkingProvider,
      models: preset.recommendedModels.slice(0, 1).map((model) => ({
        id: model.id,
        displayName: model.displayName ?? "",
        windowText:
          model.contextWindowTokens !== undefined
            ? String(model.contextWindowTokens)
            : "",
      })),
    };
  }
  const { profile } = target;
  const preset = resolveProviderPreset(profile);
  return {
    mode: "edit",
    id: profile.id,
    presetId: preset.id,
    name: profile.name,
    baseURL: profile.baseURL,
    apiKey: profile.apiKey,
    thinkingProvider: parseThinkingProvider(profile.thinkingProvider),
    legacyContextWindowTokens: profile.contextWindowTokens,
    models: profile.models.map((entry) => ({
      id: entry.id,
      imageInput: entry.imageInput,
      displayName: entry.displayName ?? "",
      windowText:
        entry.contextWindowTokens !== undefined
          ? String(entry.contextWindowTokens)
          : "",
    })),
  };
}

function parseWindowText(raw: string): {
  valid: boolean;
  value?: number;
} {
  const trimmed = raw.trim();
  if (trimmed === "") return { valid: true, value: undefined };
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return { valid: false, value: Number.NaN };
  }
  return { valid: true, value: parsed };
}

export interface ProviderProfileDrawerProps {
  target: ProviderDrawerMode;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onProbeResult?: (profileId: string, result: ConnectionProbeResult) => void;
}

/**
 * B 方案两步侧滑抽屉（ADR 0045）：
 * 第 1 步：连接凭据（名称、baseURL + 区域端点切换、掩码 API Key + 显隐、草稿 GET /models 体检、折叠思考参数格式）
 * 第 2 步：选择与配置模型（预设推荐、远端搜索 + 非对话过滤、批量手动添加、显示名/单模型窗口、思考能力徽标、单模型探针）
 */
export function ProviderProfileDrawer(props: ProviderProfileDrawerProps) {
  const headingId = useId();
  const drawerRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const [draft, setDraft] = useState<DrawerDraft>(() =>
    buildInitialDraft(props.target)
  );
  const [step, setStep] = useState<1 | 2>(() =>
    props.target.kind === "edit" ? props.target.initialStep : 1
  );
  const [showKey, setShowKey] = useState(false);
  const [showThinkingOverride, setShowThinkingOverride] = useState<boolean>(
    () =>
      props.target.kind === "new"
        ? props.target.preset.id === "custom"
        : parseThinkingProvider(props.target.profile.thinkingProvider) !==
          "auto"
  );

  // 草稿态远端模型发现
  const [fetching, setFetching] = useState(false);
  const [fetchResult, setFetchResult] =
    useState<FetchRemoteModelsResult | null>(null);
  const [remoteSearch, setRemoteSearch] = useState("");
  const [hideNonChat, setHideNonChat] = useState(true);

  // 手动输入
  const [manualInput, setManualInput] = useState("");
  const [manualFeedback, setManualFeedback] = useState("");

  // 单模型探针
  const [testingModelId, setTestingModelId] = useState<string | null>(null);
  const [modelProbes, setModelProbes] = useState<
    Record<string, ConnectionProbeResult>
  >({});

  // 校验与提交状态
  const [errorMessage, setErrorMessage] = useState("");
  const [invalidFields, setInvalidFields] = useState<
    Partial<Record<"name" | "baseURL" | "models", boolean>>
  >({});
  const [saving, setSaving] = useState(false);

  const preset = resolveProviderPreset({
    presetId: draft.presetId,
    baseURL: draft.baseURL,
  });

  // 挂载焦点与退出恢复 + Escape 关闭保护
  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    drawerRef.current?.focus({ preventScroll: true });
    return () => {
      previousFocusRef.current?.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        props.onClose();
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [props]);

  async function runFetchModels() {
    setFetching(true);
    setFetchResult(null);
    try {
      const result = await window.codexlike.providerProfiles.fetchModels({
        baseURL: draft.baseURL,
        apiKey: draft.apiKey,
      });
      setFetchResult(result);
    } catch (error) {
      setFetchResult({
        ok: false,
        kind: "network",
        latencyMs: 0,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setFetching(false);
    }
  }

  async function runModelProbe(modelId: string) {
    setTestingModelId(modelId);
    try {
      const result = await window.codexlike.providerProfiles.testConnection({
        baseURL: draft.baseURL,
        apiKey: draft.apiKey,
        model: modelId,
      });
      setModelProbes((prev) => ({ ...prev, [modelId]: result }));
      if (draft.mode === "edit" && draft.id) {
        props.onProbeResult?.(draft.id, result);
      }
    } catch (error) {
      setModelProbes((prev) => ({
        ...prev,
        [modelId]: {
          ok: false,
          model: modelId,
          kind: "network",
          latencyMs: 0,
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    } finally {
      setTestingModelId(null);
    }
  }

  function toggleModel(entry: {
    id: string;
    displayName?: string;
    contextWindowTokens?: number;
  }) {
    setDraft((prev) => {
      const exists = prev.models.some((item) => item.id === entry.id);
      return {
        ...prev,
        models: exists
          ? prev.models.filter((item) => item.id !== entry.id)
          : [
              ...prev.models,
              {
                id: entry.id,
                displayName: entry.displayName ?? "",
                windowText:
                  entry.contextWindowTokens !== undefined
                    ? String(entry.contextWindowTokens)
                    : "",
              },
            ],
      };
    });
    setErrorMessage("");
    setInvalidFields((prev) => ({ ...prev, models: false }));
  }

  function appendManualModels() {
    const ids = parseManualModelInput(manualInput);
    if (ids.length === 0) return;
    const existingIds = new Set(draft.models.map((item) => item.id));
    const duplicates: string[] = [];
    const additions: DraftModelItem[] = [];
    for (const id of ids) {
      if (existingIds.has(id)) {
        duplicates.push(id);
        continue;
      }
      existingIds.add(id);
      const known = findPresetModelWindow(id, draft.presetId);
      additions.push({
        id,
        displayName: "",
        windowText: known !== undefined ? String(known) : "",
      });
    }
    if (additions.length > 0) {
      setDraft((prev) => ({
        ...prev,
        models: [...prev.models, ...additions],
      }));
      setErrorMessage("");
      setInvalidFields((prev) => ({ ...prev, models: false }));
    }
    if (duplicates.length > 0 && additions.length === 0) {
      setManualFeedback(`模型已存在，未重复添加：${duplicates.join("、")}`);
    } else if (duplicates.length > 0) {
      setManualFeedback(
        `已加入 ${additions.length} 个，已跳过重复项：${duplicates.join("、")}`
      );
    } else {
      setManualFeedback("");
    }
    setManualInput("");
  }

  function promoteModel(index: number) {
    if (index <= 0) return;
    setDraft((prev) => {
      const next = [...prev.models];
      const [moved] = next.splice(index, 1);
      if (moved) next.unshift(moved);
      return { ...prev, models: next };
    });
  }

  function updateModelField(
    id: string,
    patch: Partial<
      Pick<DraftModelItem, "displayName" | "windowText" | "imageInput">
    >
  ) {
    setDraft((prev) => ({
      ...prev,
      models: prev.models.map((item) =>
        item.id === id ? { ...item, ...patch } : item
      ),
    }));
    setErrorMessage("");
  }

  async function handleSave() {
    setErrorMessage("");
    setInvalidFields({});

    // 解析单模型配置项（保留非法窗口数字以便 agent-core 校验准确报错）
    const builtModels: ModelEntry[] = draft.models.map((item) => {
      const parsedWin = parseWindowText(item.windowText);
      const displayName = item.displayName.trim();
      return {
        id: item.id.trim(),
        ...(item.imageInput ? { imageInput: true } : {}),
        ...(displayName !== "" ? { displayName } : {}),
        ...(parsedWin.value !== undefined
          ? { contextWindowTokens: parsedWin.value }
          : {}),
      };
    });

    const payload: ProviderProfileInput = {
      presetId: draft.presetId,
      name: draft.name.trim(),
      baseURL: draft.baseURL.trim(),
      apiKey: draft.apiKey,
      models: builtModels,
      ...(draft.thinkingProvider !== "auto"
        ? { thinkingProvider: draft.thinkingProvider }
        : {}),
      ...(draft.legacyContextWindowTokens !== undefined
        ? { contextWindowTokens: draft.legacyContextWindowTokens }
        : {}),
    };

    const errors = validateProviderProfile(payload);
    if (errors.name || errors.baseURL || errors.thinkingProvider) {
      setInvalidFields({
        name: Boolean(errors.name),
        baseURL: Boolean(errors.baseURL),
      });
      setErrorMessage(
        errors.name ?? errors.baseURL ?? errors.thinkingProvider ?? ""
      );
      setStep(1);
      return;
    }
    if (errors.models || errors.contextWindowTokens) {
      setInvalidFields({ models: Boolean(errors.models) });
      setErrorMessage(errors.models ?? errors.contextWindowTokens ?? "");
      setStep(2);
      return;
    }

    setSaving(true);
    try {
      if (draft.mode === "new") {
        await window.codexlike.providerProfiles.create(payload);
      } else if (draft.id) {
        await window.codexlike.providerProfiles.update(draft.id, payload);
      }
      await props.onSaved();
      props.onClose();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  const nonChatCount =
    fetchResult && fetchResult.ok
      ? fetchResult.models.filter((item) => !item.isChatModel).length
      : 0;
  const filteredRemoteModels =
    fetchResult && fetchResult.ok
      ? fetchResult.models
          .filter((item) => (!hideNonChat ? true : item.isChatModel))
          .filter((item) =>
            item.id.toLowerCase().includes(remoteSearch.trim().toLowerCase())
          )
      : [];

  const firstModel = draft.models[0];
  const firstModelLabel = firstModel
    ? modelDisplayNameOf({
        id: firstModel.id,
        displayName: firstModel.displayName.trim() || undefined,
      })
    : "";

  const content = (
    <div
      data-testid="provider-drawer-backdrop"
      className="fixed inset-0 z-40 flex justify-end bg-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          props.onClose();
        }
      }}
    >
      <div
        ref={drawerRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        data-testid="provider-drawer"
        className="flex h-full w-full max-w-2xl flex-col bg-canvas text-fg shadow-modal outline-none"
      >
        {/* 顶栏 + 两步切换头 */}
        <header className="flex flex-col gap-3 border-b border-line px-6 py-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-surface-muted text-xs font-semibold text-fg">
                {preset.shortTag}
              </span>
              <h3
                id={headingId}
                className="truncate text-base font-semibold text-fg"
              >
                {draft.mode === "new"
                  ? `接入 ${preset.name}`
                  : `配置「${draft.name || preset.name}」`}
              </h3>
            </div>
            <button
              type="button"
              data-testid="provider-drawer-close"
              aria-label="关闭抽屉"
              onClick={props.onClose}
              className="rounded-md px-2 py-1 text-sm text-fg-muted hover:bg-hover hover:text-fg"
            >
              ✕
            </button>
          </div>

          <nav aria-label="配置步骤" className="grid grid-cols-2 gap-2">
            <button
              type="button"
              data-testid="provider-drawer-step-1"
              aria-current={step === 1 ? "step" : undefined}
              onClick={() => setStep(1)}
              className={`flex items-center gap-2 rounded-lg px-3 py-2 text-left text-xs transition ${
                step === 1
                  ? "bg-selected font-semibold text-fg"
                  : "bg-surface-muted text-fg-muted hover:text-fg"
              }`}
            >
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface text-[11px]">
                1
              </span>
              <span>连接凭据与端点验证</span>
            </button>
            <button
              type="button"
              data-testid="provider-drawer-step-2"
              aria-current={step === 2 ? "step" : undefined}
              onClick={() => setStep(2)}
              className={`flex items-center gap-2 rounded-lg px-3 py-2 text-left text-xs transition ${
                step === 2
                  ? "bg-selected font-semibold text-fg"
                  : "bg-surface-muted text-fg-muted hover:text-fg"
              }`}
            >
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface text-[11px]">
                2
              </span>
              <span>选择与配置模型 ({draft.models.length})</span>
            </button>
          </nav>
        </header>

        {/* 正文区 */}
        <div className="flex-1 overflow-y-auto px-6 py-5 scrollbar-live">
          {errorMessage !== "" && (
            <div
              role="alert"
              data-testid="provider-drawer-error"
              className="mb-4 rounded-lg bg-danger-bg px-3 py-2 text-xs text-danger-fg"
            >
              {errorMessage}
            </div>
          )}

          {step === 1 ? (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-4 rounded-lg bg-surface-muted p-4">
                <label className="flex flex-col gap-1.5 text-xs">
                  <span className="font-medium text-fg-muted">配置名称</span>
                  <input
                    type="text"
                    aria-label="配置名称"
                    data-testid="provider-name-input"
                    value={draft.name}
                    onChange={(event) => {
                      setDraft({ ...draft, name: event.target.value });
                      setInvalidFields((prev) => ({ ...prev, name: false }));
                      setErrorMessage("");
                    }}
                    placeholder="例如：OpenAI（主力）"
                    className={`rounded-md bg-surface px-3 py-2 text-sm text-fg outline-none transition-shadow duration-150 ease-out placeholder:text-fg-subtle focus:input-focus-ring ${
                      invalidFields.name ? "ring-1 ring-danger-fg" : ""
                    }`}
                  />
                </label>

                <div className="flex flex-col gap-1.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="provider-baseurl-field"
                      className="font-medium text-fg-muted"
                    >
                      baseURL
                    </label>
                    {preset.altEndpoints && preset.altEndpoints.length > 0 && (
                      <div
                        className="flex flex-wrap gap-1"
                        data-testid="provider-alt-endpoints"
                      >
                        {preset.altEndpoints.map((endpoint, idx) => (
                          <button
                            key={endpoint.url}
                            type="button"
                            data-testid={`provider-endpoint-option-${idx}`}
                            onClick={() => {
                              setDraft({ ...draft, baseURL: endpoint.url });
                              setInvalidFields((prev) => ({
                                ...prev,
                                baseURL: false,
                              }));
                              setErrorMessage("");
                            }}
                            className={`rounded-md px-2 py-0.5 text-[11px] transition ${
                              draft.baseURL.trim() === endpoint.url
                                ? "bg-accent text-on-accent"
                                : "bg-surface text-fg-muted hover:text-fg"
                            }`}
                          >
                            {endpoint.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <input
                    id="provider-baseurl-field"
                    type="text"
                    aria-label="baseURL"
                    data-testid="provider-baseurl-input"
                    value={draft.baseURL}
                    onChange={(event) => {
                      setDraft({ ...draft, baseURL: event.target.value });
                      setInvalidFields((prev) => ({
                        ...prev,
                        baseURL: false,
                      }));
                      setErrorMessage("");
                    }}
                    placeholder="https://api.openai.com/v1"
                    className={`rounded-md bg-surface px-3 py-2 font-mono text-xs text-fg outline-none transition-shadow duration-150 ease-out placeholder:text-fg-subtle focus:input-focus-ring ${
                      invalidFields.baseURL ? "ring-1 ring-danger-fg" : ""
                    }`}
                  />
                </div>

                <div className="flex flex-col gap-1.5 text-xs">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="provider-apikey-field"
                      className="font-medium text-fg-muted"
                    >
                      API Key
                      {!preset.requiresApiKey && (
                        <span className="ml-1 font-normal text-fg-subtle">
                          （本地免填）
                        </span>
                      )}
                    </label>
                    <button
                      type="button"
                      data-testid="provider-apikey-toggle"
                      aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                      onClick={() => setShowKey((visible) => !visible)}
                      className="rounded-md px-1.5 py-0.5 text-[11px] text-fg-subtle hover:bg-hover hover:text-fg"
                    >
                      {showKey ? "隐藏明文" : "显示明文"}
                    </button>
                  </div>
                  <input
                    id="provider-apikey-field"
                    type={showKey ? "text" : "password"}
                    aria-label="API Key"
                    data-testid="provider-apikey-input"
                    autoComplete="off"
                    value={draft.apiKey}
                    onChange={(event) =>
                      setDraft({ ...draft, apiKey: event.target.value })
                    }
                    placeholder={
                      preset.requiresApiKey
                        ? "sk-…（由系统加密存储，磁盘无明文）"
                        : "本地服务可留空"
                    }
                    className="rounded-md bg-surface px-3 py-2 font-mono text-xs text-fg outline-none transition-shadow duration-150 ease-out placeholder:text-fg-subtle focus:input-focus-ring"
                  />
                </div>
              </div>

              {/* 草稿态 GET /models 连接体检卡片 */}
              <div
                data-testid="provider-fetch-card"
                className="rounded-lg bg-surface-muted p-4"
              >
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-semibold text-fg">
                      草稿连接检查 & 拉取模型目录
                    </div>
                    <p className="mt-0.5 text-[11px] text-fg-muted">
                      无需先保存，免费调用 GET /models 验证地址与 Key
                      并拉回候选模型
                    </p>
                  </div>
                  <button
                    type="button"
                    data-testid="provider-fetch-models"
                    disabled={fetching}
                    onClick={() => void runFetchModels()}
                    className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
                  >
                    {fetching ? "检查中…" : "验证并拉取"}
                  </button>
                </div>

                {fetchResult && fetchResult.ok && (
                  <div
                    role="status"
                    data-testid="provider-fetch-success"
                    className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md bg-ok-bg px-3 py-2 text-xs text-ok-fg"
                  >
                    <span>
                      ✓ 连接正常，发现 {fetchResult.models.length} 个远端模型（
                      {fetchResult.latencyMs} ms）
                    </span>
                    <button
                      type="button"
                      data-testid="provider-fetch-go-step2"
                      onClick={() => setStep(2)}
                      className="font-semibold underline"
                    >
                      去勾选模型 →
                    </button>
                  </div>
                )}

                {fetchResult && !fetchResult.ok && (
                  <div
                    role="status"
                    data-testid="provider-fetch-error"
                    className="mt-3 rounded-md bg-danger-bg px-3 py-2 text-xs text-danger-fg"
                  >
                    <div>{fetchResult.message}</div>
                    <button
                      type="button"
                      data-testid="provider-fetch-skip-step2"
                      onClick={() => setStep(2)}
                      className="mt-1.5 text-[11px] font-medium underline"
                    >
                      不依赖远端拉取，继续到第 2 步手动添加模型 →
                    </button>
                  </div>
                )}
              </div>

              {/* 默认折叠的思考参数格式（ADR 0044） */}
              <div className="pt-1">
                <button
                  type="button"
                  data-testid="provider-thinking-toggle"
                  aria-expanded={showThinkingOverride}
                  onClick={() => setShowThinkingOverride((open) => !open)}
                  className="rounded-md px-1.5 py-1 text-xs text-fg-muted hover:bg-hover hover:text-fg"
                >
                  {showThinkingOverride ? "▾" : "▸"} 思考参数格式：
                  {THINKING_PROVIDER_LABELS[draft.thinkingProvider]}
                </button>
                {showThinkingOverride && (
                  <div className="mt-2 rounded-lg bg-surface-muted p-3">
                    <select
                      aria-label="思考参数格式"
                      data-testid="provider-thinking-select"
                      value={draft.thinkingProvider}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          thinkingProvider: parseThinkingProvider(
                            event.target.value
                          ),
                        })
                      }
                      className="w-full rounded-md bg-surface px-2.5 py-1.5 text-xs text-fg outline-none transition-shadow duration-150 ease-out focus:input-focus-ring"
                    >
                      {THINKING_PROVIDERS.map((provider) => (
                        <option key={provider} value={provider}>
                          {THINKING_PROVIDER_LABELS[provider]}
                        </option>
                      ))}
                    </select>
                    <p className="mt-1.5 text-[11px] text-fg-subtle">
                      官方域名可保持自动识别；第三方代理或中转网关请按其文档显式选择。
                    </p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              {/* 三路径添加区：手动批量输入 + 预设推荐 + 远端候选搜索 */}
              <div className="flex flex-col gap-3 rounded-lg bg-surface-muted p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-fg">
                    添加模型（预设推荐 / 远端拉取 / 手动输入）
                  </span>
                  <button
                    type="button"
                    data-testid="provider-step2-fetch-models"
                    disabled={fetching}
                    onClick={() => void runFetchModels()}
                    className="rounded-md bg-surface px-2.5 py-1 text-[11px] font-medium text-fg hover:bg-hover disabled:opacity-40"
                  >
                    {fetching ? "拉取中…" : "↻ 重新拉取 GET /models"}
                  </button>
                </div>

                {/* 手动批量输入行（支持逗号与换行批量粘贴，回车直接加入） */}
                <div className="flex items-start gap-2">
                  <textarea
                    rows={1}
                    aria-label="手动输入模型 ID"
                    data-testid="provider-manual-input"
                    value={manualInput}
                    onChange={(event) => {
                      setManualInput(event.target.value);
                      if (manualFeedback) setManualFeedback("");
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        appendManualModels();
                      }
                    }}
                    placeholder="手动输入模型 ID（支持逗号或换行批量粘贴，回车加入）"
                    className="min-h-[34px] flex-1 resize-y rounded-md bg-surface px-3 py-1.5 font-mono text-xs text-fg outline-none transition-shadow duration-150 ease-out placeholder:text-fg-subtle focus:input-focus-ring"
                  />
                  <button
                    type="button"
                    data-testid="provider-manual-add"
                    onClick={appendManualModels}
                    disabled={!manualInput.trim()}
                    className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover disabled:opacity-40"
                  >
                    加入
                  </button>
                </div>
                {manualFeedback !== "" && (
                  <p role="status" className="text-[11px] text-fg-muted">
                    {manualFeedback}
                  </p>
                )}

                {/* 预设推荐快速点选 */}
                {preset.recommendedModels.length > 0 && (
                  <div
                    data-testid="provider-recommended-models"
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    <span className="text-[11px] text-fg-subtle">推荐：</span>
                    {preset.recommendedModels.map((rec) => {
                      const selected = draft.models.some(
                        (item) => item.id === rec.id
                      );
                      return (
                        <button
                          key={rec.id}
                          type="button"
                          data-testid={`provider-recommended-${rec.id}`}
                          aria-pressed={selected}
                          onClick={() =>
                            toggleModel({
                              id: rec.id,
                              displayName: rec.displayName,
                              contextWindowTokens: rec.contextWindowTokens,
                            })
                          }
                          className={`rounded-md px-2 py-1 text-[11px] transition ${
                            selected
                              ? "bg-accent text-on-accent"
                              : "bg-surface text-fg-muted hover:text-fg"
                          }`}
                        >
                          {selected ? "✓ " : "+ "}
                          {rec.displayName ?? rec.id}
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* 远端拉取失败时的非阻断提示 */}
                {fetchResult && !fetchResult.ok && (
                  <div
                    role="status"
                    data-testid="provider-step2-fetch-error"
                    className="rounded-md bg-danger-bg px-3 py-2 text-[11px] text-danger-fg"
                  >
                    {fetchResult.message}
                  </div>
                )}

                {/* 远端候选池（仅勾选的模型写入配置） */}
                {fetchResult && fetchResult.ok && (
                  <div
                    data-testid="provider-remote-candidates"
                    className="flex flex-col gap-2 border-t border-line pt-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <input
                        type="search"
                        aria-label="搜索远端模型"
                        data-testid="provider-remote-search"
                        value={remoteSearch}
                        onChange={(event) =>
                          setRemoteSearch(event.target.value)
                        }
                        placeholder={`在 ${fetchResult.models.length} 个远端候选中搜索…`}
                        className="min-w-[180px] flex-1 rounded-md bg-surface px-3 py-1.5 text-xs text-fg outline-none transition-shadow duration-150 ease-out placeholder:text-fg-subtle focus:input-focus-ring"
                      />
                      <label className="flex shrink-0 items-center gap-1.5 text-[11px] text-fg-muted">
                        <input
                          type="checkbox"
                          data-testid="provider-remote-hide-nonchat"
                          checked={hideNonChat}
                          onChange={(event) =>
                            setHideNonChat(event.target.checked)
                          }
                          className="accent-accent"
                        />
                        <span>
                          隐藏非对话模型
                          {nonChatCount > 0 ? `（${nonChatCount}）` : ""}
                        </span>
                      </label>
                    </div>
                    {filteredRemoteModels.length === 0 ? (
                      <p className="py-2 text-center text-[11px] text-fg-subtle">
                        没有匹配的远端候选模型
                      </p>
                    ) : (
                      <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
                        {filteredRemoteModels.map((candidate) => {
                          const picked = draft.models.some(
                            (item) => item.id === candidate.id
                          );
                          return (
                            <button
                              key={candidate.id}
                              type="button"
                              data-testid={`provider-remote-candidate-${candidate.id}`}
                              aria-pressed={picked}
                              onClick={() =>
                                toggleModel({
                                  id: candidate.id,
                                  contextWindowTokens:
                                    candidate.contextWindowTokens,
                                })
                              }
                              className={`rounded-md px-2 py-1 font-mono text-[11px] transition ${
                                picked
                                  ? "bg-selected font-medium text-fg"
                                  : "bg-surface text-fg-muted hover:text-fg"
                              }`}
                            >
                              {picked ? "☑ " : "☐ "}
                              {candidate.id}
                              {!candidate.isChatModel && (
                                <span className="ml-1 text-[10px] text-fg-subtle">
                                  非对话
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <p className="text-[11px] text-fg-subtle">
                      仅勾选的模型会保存到配置；未勾选候选不会写入文件。
                    </p>
                  </div>
                )}
              </div>

              {/* 已选模型配置列表 */}
              <div
                data-testid="provider-selected-models"
                className="flex flex-col gap-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-fg">
                    已选模型 ({draft.models.length})
                  </span>
                  <span className="text-[11px] text-fg-subtle">
                    首位为默认回退 · 单模型探针发极简对话请求（消耗极少
                    token、不入历史）
                  </span>
                </div>

                {draft.models.length === 0 ? (
                  <div
                    data-testid="provider-models-empty"
                    className="rounded-lg bg-surface-muted px-4 py-8 text-center text-xs text-fg-muted"
                  >
                    尚未选择模型，请从上方推荐、拉取结果或手动输入添加至少 1 个
                  </div>
                ) : (
                  draft.models.map((item, idx) => {
                    const thinking = getModelThinkingSummary(
                      draft.baseURL,
                      draft.thinkingProvider,
                      item.id
                    );
                    const probe = modelProbes[item.id];
                    const parsedWin = parseWindowText(item.windowText);
                    const fallbackWindow = resolveContextWindowOf(
                      {
                        presetId: draft.presetId,
                        baseURL: draft.baseURL,
                        contextWindowTokens: draft.legacyContextWindowTokens,
                        models: [{ id: item.id }],
                      },
                      item.id
                    );
                    const thinkingBadgeClass =
                      thinking.tone === "warn"
                        ? "bg-warn-bg text-warn-fg"
                        : thinking.tone === "info"
                          ? "bg-info-bg text-info-fg"
                          : "bg-surface text-fg-muted";

                    return (
                      <div
                        key={item.id}
                        data-testid={`provider-model-card-${item.id}`}
                        className="flex flex-col gap-2.5 rounded-lg bg-surface-muted p-3.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            {idx === 0 && (
                              <span
                                data-testid="default-model-badge"
                                className="rounded bg-surface px-1.5 py-0.5 text-[10px] font-medium text-fg-muted"
                              >
                                默认
                              </span>
                            )}
                            <span className="truncate font-mono text-xs font-semibold text-fg">
                              {item.id}
                            </span>
                            <span
                              data-testid={`provider-model-thinking-${item.id}`}
                              title={thinking.capability.description}
                              className={`rounded px-1.5 py-0.5 text-[10px] ${thinkingBadgeClass}`}
                            >
                              {thinking.badgeText}
                            </span>
                          </div>

                          <div className="flex shrink-0 items-center gap-1 text-[11px]">
                            {idx > 0 && (
                              <button
                                type="button"
                                data-testid={`provider-model-promote-${item.id}`}
                                onClick={() => promoteModel(idx)}
                                className="rounded-md px-2 py-1 text-fg-muted hover:bg-hover hover:text-fg"
                              >
                                设为首位
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid={`provider-model-probe-${item.id}`}
                              disabled={testingModelId !== null}
                              onClick={() => void runModelProbe(item.id)}
                              title="向该模型发起极简对话探针（max_tokens=1，消耗极少 token，不入历史）"
                              className="rounded-md px-2 py-1 text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40"
                            >
                              {testingModelId === item.id
                                ? "探针中…"
                                : "探针测连"}
                            </button>
                            <button
                              type="button"
                              data-testid={`provider-model-remove-${item.id}`}
                              onClick={() => toggleModel({ id: item.id })}
                              className="rounded-md px-2 py-1 text-fg-muted hover:bg-danger-bg hover:text-danger-fg"
                            >
                              移除
                            </button>
                          </div>
                        </div>

                        <p className="text-[11px] text-fg-subtle">
                          {thinking.capability.description}
                        </p>

                        <label className="flex items-center gap-2 text-xs">
                          <input
                            type="checkbox"
                            aria-label={`${item.id} MCP 图片输入支持`}
                            data-testid={`provider-model-image-input-${item.id}`}
                            checked={item.imageInput === true}
                            onChange={(event) =>
                              updateModelField(item.id, {
                                imageInput: event.target.checked,
                              })
                            }
                          />
                          支持 MCP 图片输入（仅 PNG，需确认模型能力）
                        </label>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <input
                            type="text"
                            aria-label={`${item.id} 显示名`}
                            data-testid={`provider-model-displayname-${item.id}`}
                            value={item.displayName}
                            onChange={(event) =>
                              updateModelField(item.id, {
                                displayName: event.target.value,
                              })
                            }
                            placeholder="显示名（可选，留空显示模型 ID）"
                            className="rounded-md bg-surface px-2.5 py-1.5 text-xs text-fg outline-none transition-shadow duration-150 ease-out placeholder:text-fg-subtle focus:input-focus-ring"
                          />
                          <div className="flex flex-col gap-1">
                            <input
                              type="text"
                              inputMode="numeric"
                              aria-label={`${item.id} 上下文窗口`}
                              data-testid={`provider-model-window-${item.id}`}
                              value={item.windowText}
                              onChange={(event) =>
                                updateModelField(item.id, {
                                  windowText: event.target.value,
                                })
                              }
                              placeholder={`上下文窗口 tokens（留空自动：${formatContextWindow(fallbackWindow)}）`}
                              className={`rounded-md bg-surface px-2.5 py-1.5 font-mono text-xs text-fg outline-none transition-shadow duration-150 ease-out placeholder:text-fg-subtle focus:input-focus-ring ${
                                !parsedWin.valid ? "ring-1 ring-danger-fg" : ""
                              }`}
                            />
                            {!parsedWin.valid && (
                              <span className="text-[11px] text-danger-fg">
                                上下文窗口必须是正整数（tokens）
                              </span>
                            )}
                          </div>
                        </div>

                        {probe && (
                          <div
                            role="status"
                            data-testid={`provider-model-probe-result-${item.id}`}
                            className={`rounded-md px-2.5 py-1.5 text-[11px] ${
                              probe.ok
                                ? "bg-ok-bg text-ok-fg"
                                : "bg-danger-bg text-danger-fg"
                            }`}
                          >
                            {probe.ok ? "✓" : "✕"} {probe.message}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>

        {/* 吸底操作栏 */}
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-6 py-3.5">
          <span className="text-xs text-fg-muted">
            {draft.models.length > 0
              ? `将保存 ${draft.models.length} 个模型 · 默认：${firstModelLabel}`
              : "请至少启用 1 个模型"}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="provider-drawer-cancel"
              onClick={props.onClose}
              className="rounded-md px-3 py-1.5 text-xs text-fg-muted hover:bg-hover hover:text-fg"
            >
              取消
            </button>
            {step === 1 ? (
              <>
                {draft.mode === "edit" && (
                  <button
                    type="button"
                    data-testid="provider-drawer-save"
                    disabled={saving}
                    onClick={() => void handleSave()}
                    className="rounded-md bg-surface-muted px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
                  >
                    {saving ? "保存中…" : "保存更改"}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="provider-drawer-next"
                  onClick={() => setStep(2)}
                  className="rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover"
                >
                  下一步：选模型 →
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  data-testid="provider-drawer-prev"
                  onClick={() => setStep(1)}
                  className="rounded-md bg-surface-muted px-3 py-1.5 text-xs text-fg hover:bg-hover"
                >
                  ← 上一步
                </button>
                <button
                  type="button"
                  data-testid="provider-drawer-save"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  className="rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
                >
                  {saving
                    ? "保存中…"
                    : draft.mode === "new"
                      ? "完成并创建"
                      : "保存更改"}
                </button>
              </>
            )}
          </div>
        </footer>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
