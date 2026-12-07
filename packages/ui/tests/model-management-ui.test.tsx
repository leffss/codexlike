// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  normalizeModelEntries,
  type ConnectionProbeResult,
  type FetchRemoteModelsResult,
  type ProviderProfile,
  type ProviderProfileInput,
} from "@codexlike/agent-core";

import { SettingsPage } from "../src/pages/SettingsPage";

function setupSettingsApi(options?: {
  initialProfiles?: ProviderProfile[];
  fetchModels?: (input: {
    baseURL: string;
    apiKey?: string;
  }) => Promise<FetchRemoteModelsResult>;
  testConnection?: (input: {
    baseURL: string;
    apiKey?: string;
    model: string;
  }) => Promise<ConnectionProbeResult>;
}) {
  let profiles: ProviderProfile[] = structuredClone(
    options?.initialProfiles ?? []
  );
  let seq = 1;

  const api = {
    providerProfiles: {
      list: vi.fn(async () => structuredClone(profiles)),
      create: vi.fn(async (input: ProviderProfileInput) => {
        const created: ProviderProfile = {
          ...input,
          id: `prof-${seq++}`,
          models: normalizeModelEntries(input.models),
        };
        profiles = [...profiles, created];
        return structuredClone(created);
      }),
      update: vi.fn(async (id: string, input: ProviderProfileInput) => {
        const updated: ProviderProfile = {
          ...input,
          id,
          models: normalizeModelEntries(input.models),
        };
        profiles = profiles.map((p) => (p.id === id ? updated : p));
        return structuredClone(updated);
      }),
      remove: vi.fn(async (id: string) => {
        profiles = profiles.filter((p) => p.id !== id);
        return true;
      }),
      fetchModels: vi.fn(
        options?.fetchModels ??
          (async () => ({
            ok: true as const,
            latencyMs: 120,
            models: [
              {
                id: "gpt-5.4",
                ownedBy: "openai",
                contextWindowTokens: 1_000_000,
                isChatModel: true,
              },
              {
                id: "gpt-5.2",
                ownedBy: "openai",
                contextWindowTokens: 400_000,
                isChatModel: true,
              },
              {
                id: "text-embedding-3-large",
                ownedBy: "openai",
                isChatModel: false,
              },
            ],
          }))
      ),
      testConnection: vi.fn(
        options?.testConnection ??
          (async (input: { model: string }) => ({
            ok: true as const,
            model: input.model,
            latencyMs: 215,
            message: "探针正常 · 215 ms",
          }))
      ),
    },
    agentSettings: {
      get: vi.fn(async () => ({
        maxToolRounds: 200,
        maxSubagentToolRounds: 200,
        compactKeepRounds: 3,
        contextWarningThresholdPercent: 80,
        taskConcurrencyLimit: 3,
        modelMaxRetries: 2,
        mcpCallTimeoutSeconds: 30,
        mcpConnectTimeoutSeconds: 15,
      })),
      set: vi.fn(async (v: unknown) => v),
    },
    terminalSettings: {
      get: vi.fn(async () => ({
        shell: null,
        commandTimeoutSeconds: 30,
        maxCommandTimeoutSeconds: 120,
      })),
      set: vi.fn(async (v: unknown) => v),
    },
    subagentSettings: {
      get: vi.fn(async () => ({
        providerProfileId: null,
        model: null,
        maxConcurrent: 3,
      })),
      set: vi.fn(async (v: unknown) => v),
    },
    searchSettings: {
      get: vi.fn(async () => ({ apiKey: "" })),
      set: vi.fn(async (v: unknown) => v),
    },
    traySettings: {
      get: vi.fn(async () => ({ launchAtLogin: false })),
      set: vi.fn(async (v: unknown) => v),
      onLaunchAtLoginChanged: vi.fn(() => () => {}),
    },
    displaySettings: {
      get: vi.fn(async () => ({ finalTextOnly: false })),
      set: vi.fn(async (v: unknown) => v),
    },
    notifications: {
      get: vi.fn(async () => ({
        settings: {
          enabled: true,
          interaction: true,
          completion: true,
          failure: true,
          sound: false,
        },
        error: null,
        diagnostic: null,
      })),
      set: vi.fn(async () => ({
        settings: {
          enabled: true,
          interaction: true,
          completion: true,
          failure: true,
          sound: false,
        },
        error: null,
        diagnostic: null,
      })),
    },
    mcp: {
      overview: vi.fn(async () => ({ servers: [] })),
      addServer: vi.fn(),
    },
  };
  vi.stubGlobal("codexlike", api);
  return api;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("B 方案设置页导航与主画布（票 04）", () => {
  it("独立「模型」为默认顶级分类，「子代理」移入「执行环境」，搜索可精准跳转", async () => {
    setupSettingsApi({
      initialProfiles: [
        {
          id: "p-or",
          presetId: "openrouter",
          name: "OpenRouter",
          baseURL: "https://openrouter.ai/api/v1",
          apiKey: "sk-or",
          models: [
            {
              id: "anthropic/claude-opus-4-6",
              displayName: "Claude Opus",
              contextWindowTokens: 200_000,
            },
          ],
        },
      ],
    });
    render(<SettingsPage />);

    // 默认选中「模型」顶级分类，不包含子代理
    expect(
      screen.getByTestId("settings-category-models").textContent
    ).toContain("模型");
    expect(
      screen.getByTestId("settings-category-models").textContent
    ).not.toContain("代理");
    expect(screen.queryByRole("heading", { name: "子代理" })).toBeNull();

    // 等待子代理控件异步加载完成，再搜「子代理」跳转到「执行环境」并聚焦子代理下拉（下拉显示 displayName + 真实 ID）
    const subagentSelect = await screen.findByTestId("subagent-profile-select");
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "子代理" } });
    fireEvent.click(screen.getByRole("button", { name: /子代理模型/ }));
    expect(document.activeElement).toBe(subagentSelect);
    expect(subagentSelect.textContent).toContain(
      "OpenRouter · Claude Opus (anthropic/claude-opus-4-6)"
    );

    // 搜索「提供商」跳回「模型」分类
    fireEvent.change(search, { target: { value: "提供商" } });
    fireEvent.click(screen.getByRole("button", { name: /模型与提供商/ }));
    expect(
      screen.getByRole("heading", { name: "模型", level: 2 })
    ).toBeTruthy();
  });

  it("空态引导、预设画廊 10 项分组、同提供商多实例新建与卡片一键测连/删除", async () => {
    const api = setupSettingsApi({ initialProfiles: [] });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<SettingsPage />);

    // 空态引导可见
    expect(await screen.findByTestId("provider-empty-state")).toBeTruthy();

    // 10 项预设全部渲染
    for (const id of [
      "openai",
      "glm",
      "deepseek",
      "qwen",
      "kimi",
      "gemini",
      "claude",
      "ollama",
      "openrouter",
      "custom",
    ]) {
      expect(screen.getByTestId(`provider-preset-${id}`)).toBeTruthy();
    }

    // 点选 OpenAI 新建第 1 份配置
    fireEvent.click(screen.getByTestId("provider-preset-openai"));
    expect(
      (screen.getByTestId("provider-name-input") as HTMLInputElement).value
    ).toBe("OpenAI");
    expect(
      (screen.getByTestId("provider-baseurl-input") as HTMLInputElement).value
    ).toBe("https://api.openai.com/v1");
    fireEvent.change(screen.getByTestId("provider-apikey-input"), {
      target: { value: "sk-personal" },
    });
    fireEvent.click(screen.getByTestId("provider-drawer-next"));
    fireEvent.click(screen.getByTestId("provider-drawer-save"));

    await waitFor(() =>
      expect(screen.queryByTestId("provider-drawer")).toBeNull()
    );
    expect(await screen.findByTestId("provider-card-prof-1")).toBeTruthy();
    expect(screen.getByTestId("provider-default-badge").textContent).toContain(
      "默认回退源"
    );
    expect(
      screen.getByTestId("provider-preset-count-openai").textContent
    ).toContain("已配 1 份");

    // 同厂商重复新建第 2 份配置（互不覆盖）
    fireEvent.click(screen.getByTestId("provider-preset-openai"));
    expect(
      (screen.getByTestId("provider-name-input") as HTMLInputElement).value
    ).toBe("OpenAI（2）");
    fireEvent.change(screen.getByTestId("provider-apikey-input"), {
      target: { value: "sk-team" },
    });
    fireEvent.click(screen.getByTestId("provider-drawer-next"));
    fireEvent.click(screen.getByTestId("provider-drawer-save"));

    await waitFor(() =>
      expect(
        screen.getByTestId("provider-preset-count-openai").textContent
      ).toContain("已配 2 份")
    );

    // 卡片一键测连
    fireEvent.click(screen.getByTestId("provider-card-test-prof-1"));
    expect(
      (await screen.findByTestId("provider-card-probe-prof-1")).textContent
    ).toContain("215ms");
    expect(api.providerProfiles.testConnection).toHaveBeenCalledWith({
      baseURL: "https://api.openai.com/v1",
      apiKey: "sk-personal",
      model: "gpt-5.4",
    });

    // 卡片删除
    fireEvent.click(screen.getByTestId("provider-card-delete-prof-2"));
    await waitFor(() =>
      expect(screen.queryByTestId("provider-card-prof-2")).toBeNull()
    );
  });

  it("第 1 步区域端点切换、API Key 默认掩码与显隐切换、Ollama 免填提示与思考格式折叠覆盖", async () => {
    setupSettingsApi({ initialProfiles: [] });
    render(<SettingsPage />);
    await screen.findByTestId("provider-empty-state");

    // 智谱区域端点一键切换 + Key 掩码显隐
    fireEvent.click(screen.getByTestId("provider-preset-glm"));
    const baseUrlInput = screen.getByTestId(
      "provider-baseurl-input"
    ) as HTMLInputElement;
    expect(baseUrlInput.value).toBe("https://open.bigmodel.cn/api/paas/v4");
    fireEvent.click(screen.getByTestId("provider-endpoint-option-1"));
    expect(baseUrlInput.value).toBe("https://api.z.ai/api/paas/v4");

    const keyInput = screen.getByTestId(
      "provider-apikey-input"
    ) as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    fireEvent.click(screen.getByTestId("provider-apikey-toggle"));
    expect(keyInput.type).toBe("text");
    fireEvent.click(screen.getByTestId("provider-apikey-toggle"));
    expect(keyInput.type).toBe("password");

    // 思考参数格式默认折叠，展开可切换覆盖
    expect(screen.queryByTestId("provider-thinking-select")).toBeNull();
    fireEvent.click(screen.getByTestId("provider-thinking-toggle"));
    const thinkingSelect = screen.getByTestId(
      "provider-thinking-select"
    ) as HTMLSelectElement;
    fireEvent.change(thinkingSelect, { target: { value: "openai" } });
    expect(thinkingSelect.value).toBe("openai");

    // Esc 关闭抽屉
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("provider-drawer")).toBeNull();

    // Ollama 本地预设提示免填 API Key 且允许空 Key 保存
    fireEvent.click(screen.getByTestId("provider-preset-ollama"));
    expect(screen.getByTestId("provider-drawer").textContent).toContain(
      "本地免填"
    );
    fireEvent.click(screen.getByTestId("provider-drawer-next"));
    fireEvent.click(screen.getByTestId("provider-drawer-save"));
    await waitFor(() =>
      expect(screen.queryByTestId("provider-drawer")).toBeNull()
    );
    expect(await screen.findByTestId("provider-card-prof-1")).toBeTruthy();
  });
});

describe("B 方案抽屉增强：草稿拉取、过滤搜索、单模型参数编辑与单模型探针（票 05）", () => {
  it("草稿拉取成功可一键进第 2 步搜索/过滤非对话模型，且仅勾选的模型写入配置", async () => {
    const api = setupSettingsApi({ initialProfiles: [] });
    render(<SettingsPage />);
    await screen.findByTestId("provider-empty-state");

    fireEvent.click(screen.getByTestId("provider-preset-custom"));
    fireEvent.change(screen.getByTestId("provider-name-input"), {
      target: { value: "团队中转站" },
    });
    fireEvent.change(screen.getByTestId("provider-baseurl-input"), {
      target: { value: "https://gateway.example.com/v1" },
    });
    fireEvent.change(screen.getByTestId("provider-apikey-input"), {
      target: { value: "sk-gw-draft" },
    });

    // 第 1 步未落盘直接拉取
    fireEvent.click(screen.getByTestId("provider-fetch-models"));
    const okBanner = await screen.findByTestId("provider-fetch-success");
    expect(okBanner.textContent).toContain("3 个远端模型");
    expect(okBanner.textContent).toContain("120 ms");
    expect(api.providerProfiles.create).not.toHaveBeenCalled();

    // 一键进入第 2 步
    fireEvent.click(screen.getByTestId("provider-fetch-go-step2"));

    // 默认隐藏非对话模型（text-embedding-3-large 被过滤）
    expect(
      screen.getByTestId("provider-remote-candidate-gpt-5.4")
    ).toBeTruthy();
    expect(
      screen.queryByTestId("provider-remote-candidate-text-embedding-3-large")
    ).toBeNull();

    // 关闭「隐藏非对话模型」后可见
    fireEvent.click(screen.getByTestId("provider-remote-hide-nonchat"));
    expect(
      screen.getByTestId("provider-remote-candidate-text-embedding-3-large")
    ).toBeTruthy();

    // 关键词实时搜索
    fireEvent.change(screen.getByTestId("provider-remote-search"), {
      target: { value: "5.2" },
    });
    expect(
      screen.getByTestId("provider-remote-candidate-gpt-5.2")
    ).toBeTruthy();
    expect(
      screen.queryByTestId("provider-remote-candidate-gpt-5.4")
    ).toBeNull();

    // 只勾选 gpt-5.2，再批量手动添加两个模型
    fireEvent.click(screen.getByTestId("provider-remote-candidate-gpt-5.2"));
    fireEvent.change(screen.getByTestId("provider-manual-input"), {
      target: { value: "anthropic/claude-opus-4-6\ncustom-mini, gpt-5.2" },
    });
    fireEvent.click(screen.getByTestId("provider-manual-add"));

    // 将 anthropic/claude-opus-4-6 设为首位、配置显示名与单模型上下文窗口
    fireEvent.click(
      screen.getByTestId("provider-model-promote-anthropic/claude-opus-4-6")
    );
    fireEvent.change(
      screen.getByTestId(
        "provider-model-displayname-anthropic/claude-opus-4-6"
      ),
      { target: { value: "Claude Opus" } }
    );
    fireEvent.change(
      screen.getByTestId("provider-model-window-anthropic/claude-opus-4-6"),
      { target: { value: "256000" } }
    );

    // 思考能力徽标实时渲染（custom 网关默认通用兼容）
    expect(
      screen.getByTestId("provider-model-thinking-gpt-5.2").textContent
    ).toContain("通用兼容");

    // 非法上下文窗口拦截提示
    fireEvent.change(screen.getByTestId("provider-model-window-custom-mini"), {
      target: { value: "0" },
    });
    fireEvent.click(screen.getByTestId("provider-drawer-save"));
    expect(screen.getByTestId("provider-drawer-error").textContent).toContain(
      "正整数"
    );
    expect(api.providerProfiles.create).not.toHaveBeenCalled();

    // 清除非法值留空（自动回退）并保存：未勾选的 gpt-5.4 / embedding 不会落盘
    fireEvent.change(screen.getByTestId("provider-model-window-custom-mini"), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByTestId("provider-drawer-save"));

    await waitFor(() =>
      expect(api.providerProfiles.create).toHaveBeenCalledTimes(1)
    );
    const savedPayload = api.providerProfiles.create.mock.calls[0]?.[0];
    expect(savedPayload?.models).toEqual([
      {
        id: "anthropic/claude-opus-4-6",
        displayName: "Claude Opus",
        contextWindowTokens: 256_000,
      },
      { id: "gpt-5.2", contextWindowTokens: 400_000 },
      { id: "custom-mini" },
    ]);
  });

  it("远端拉取失败（404 不支持）绝不阻断手动添加、支持单模型探针成功与失败并拦截 0 模型保存", async () => {
    const api = setupSettingsApi({
      initialProfiles: [],
      fetchModels: async () => ({
        ok: false,
        kind: "unsupported",
        status: 404,
        latencyMs: 65,
        message: "该端点未实现 GET /models（404），可手动输入模型 ID",
      }),
      testConnection: async (input) =>
        input.model === "missing-model"
          ? {
              ok: false,
              model: input.model,
              kind: "not_found",
              status: 404,
              latencyMs: 90,
              message: "模型不可用（404）：服务端未找到「missing-model」",
            }
          : {
              ok: true,
              model: input.model,
              latencyMs: 145,
              message: "探针正常 · 145 ms",
            },
    });

    render(<SettingsPage />);
    await screen.findByTestId("provider-empty-state");

    fireEvent.click(screen.getByTestId("provider-preset-custom"));
    fireEvent.change(screen.getByTestId("provider-baseurl-input"), {
      target: { value: "https://no-models.example/v1" },
    });
    fireEvent.click(screen.getByTestId("provider-fetch-models"));

    const errBanner = await screen.findByTestId("provider-fetch-error");
    expect(errBanner.textContent).toContain("404");

    // 非阻断跳转第 2 步
    fireEvent.click(screen.getByTestId("provider-fetch-skip-step2"));

    // 0 模型直接点保存被明确拦截
    fireEvent.click(screen.getByTestId("provider-drawer-save"));
    expect(screen.getByTestId("provider-drawer-error").textContent).toContain(
      "至少添加一个模型"
    );
    expect(api.providerProfiles.create).not.toHaveBeenCalled();

    // 手动回车添加两个模型并分别执行单模型探针
    const manualInput = screen.getByTestId("provider-manual-input");
    fireEvent.change(manualInput, {
      target: { value: "good-model, missing-model" },
    });
    fireEvent.keyDown(manualInput, { key: "Enter" });

    fireEvent.click(screen.getByTestId("provider-model-probe-good-model"));
    expect(
      (await screen.findByTestId("provider-model-probe-result-good-model"))
        .textContent
    ).toContain("145 ms");

    fireEvent.click(screen.getByTestId("provider-model-probe-missing-model"));
    expect(
      (await screen.findByTestId("provider-model-probe-result-missing-model"))
        .textContent
    ).toContain("404");

    // 移除不可用模型并保存成功
    fireEvent.click(screen.getByTestId("provider-model-remove-missing-model"));
    fireEvent.click(screen.getByTestId("provider-drawer-save"));

    await waitFor(() =>
      expect(screen.queryByTestId("provider-drawer")).toBeNull()
    );
    const card = await screen.findByTestId("provider-card-prof-1");
    expect(within(card).getByText("good-model")).toBeTruthy();
  });
});
