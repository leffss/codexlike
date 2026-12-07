import { describe, expect, it } from "vitest";

import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  PROVIDER_PRESETS,
  findPresetModelWindow,
  findProviderPreset,
  firstModelOf,
  hasModelOf,
  inferPresetIdFromBaseURL,
  modelDisplayNameOf,
  modelIdOf,
  normalizeModelEntries,
  normalizeModelEntry,
  resolveContextWindowOf,
  resolveModelDisplayNameOf,
  resolveModelOf,
  resolveProviderPreset,
  validateProviderProfile,
  type ProviderProfileInput,
} from "../../src/index";

describe("validateProviderProfile（Provider Profile 表单校验）", () => {
  const validInput: ProviderProfileInput = {
    name: "GLM",
    baseURL: "https://open.bigmodel.cn/api/paas/v4",
    apiKey: "sk-test",
    models: [{ id: "glm-4.7" }],
  };

  it("合法输入返回空错误对象（兼容 string 与 ModelEntry）", () => {
    expect(validateProviderProfile(validInput)).toEqual({});
    expect(
      validateProviderProfile({ ...validInput, models: ["glm-4.7"] })
    ).toEqual({});
  });

  it("name 为空时给出 name 错误", () => {
    const errors = validateProviderProfile({
      ...validInput,
      name: " ",
    });

    expect(errors.name).toBe("请填写名称");
  });

  it("baseURL 不是合法 URL 时给出 baseURL 错误", () => {
    const errors = validateProviderProfile({
      ...validInput,
      baseURL: "not-a-url",
    });

    expect(errors.baseURL).toBe("baseURL 不是合法的 URL");
  });

  it("模型列表为空时给出 models 错误", () => {
    const errors = validateProviderProfile({
      ...validInput,
      models: [],
    });

    expect(errors.models).toBe("请至少添加一个模型");
  });

  it("模型名 trim 后为空时给出 models 错误", () => {
    const errors = validateProviderProfile({
      ...validInput,
      models: [{ id: "glm-4.7" }, { id: "  " }],
    });

    expect(errors.models).toBe("模型名称不能为空");
  });

  it("模型名 trim 后重复时给出 models 错误（含混合 string/ModelEntry）", () => {
    const errors = validateProviderProfile({
      ...validInput,
      models: [{ id: "glm-4.7" }, "glm-4.6", { id: " glm-4.7 " }],
    });

    expect(errors.models).toBe("模型名称不能重复");
  });

  it("多个互不重复的模型项通过校验", () => {
    expect(
      validateProviderProfile({
        ...validInput,
        models: [
          {
            id: "glm-4.7",
            displayName: "GLM 4.7",
            contextWindowTokens: 200_000,
          },
          { id: "glm-4.6" },
          { id: " glm-4.5-air ", displayName: "   " },
        ],
      })
    ).toEqual({});
  });

  it("单模型与旧 Profile 级上下文窗口（可选）：正整数通过；非整数/非正数给出中文错误", () => {
    expect(
      validateProviderProfile({ ...validInput, contextWindowTokens: 200_000 })
    ).toEqual({});
    expect(
      validateProviderProfile({
        ...validInput,
        models: [{ id: "glm-4.7", contextWindowTokens: 1_000_000 }],
      })
    ).toEqual({});
    expect(
      validateProviderProfile(validInput).contextWindowTokens
    ).toBeUndefined();

    expect(
      validateProviderProfile({ ...validInput, contextWindowTokens: 1.5 })
        .contextWindowTokens
    ).toBe("上下文窗口必须是正整数（tokens）");
    expect(
      validateProviderProfile({ ...validInput, contextWindowTokens: 0 })
        .contextWindowTokens
    ).toBe("上下文窗口必须是正整数（tokens）");
    expect(
      validateProviderProfile({
        ...validInput,
        contextWindowTokens: Number.NaN,
      }).contextWindowTokens
    ).toBe("上下文窗口必须是正整数（tokens）");
    expect(
      validateProviderProfile({
        ...validInput,
        models: [{ id: "glm-4.7", contextWindowTokens: -100 }],
      }).contextWindowTokens
    ).toBe("上下文窗口必须是正整数（tokens）");
    expect(
      validateProviderProfile({
        ...validInput,
        models: [{ id: "glm-4.7", contextWindowTokens: 128.5 }],
      }).contextWindowTokens
    ).toBe("上下文窗口必须是正整数（tokens）");
  });
});

describe("ModelEntry 归一化与解析纯函数", () => {
  it("normalizeModelEntry 去除 id 首尾空白并归一空白 displayName", () => {
    expect(normalizeModelEntry(" gpt-5.2 ")).toEqual({ id: "gpt-5.2" });
    expect(
      normalizeModelEntry({
        id: " anthropic/claude-opus-4-6 ",
        displayName: " Claude Opus ",
        contextWindowTokens: 200_000,
      })
    ).toEqual({
      id: "anthropic/claude-opus-4-6",
      displayName: "Claude Opus",
      contextWindowTokens: 200_000,
    });
    const stripped = normalizeModelEntry({
      id: "glm-4.7",
      displayName: "   ",
      contextWindowTokens: undefined,
    });
    expect(stripped).toEqual({ id: "glm-4.7" });
    expect(stripped).not.toHaveProperty("displayName");
    expect(stripped).not.toHaveProperty("contextWindowTokens");
    expect(normalizeModelEntries(["a", { id: " b " }])).toEqual([
      { id: "a" },
      { id: "b" },
    ]);
  });

  it("modelIdOf 与 modelDisplayNameOf 正确提取真实 ID 与展示名", () => {
    expect(modelIdOf("glm-4.7")).toBe("glm-4.7");
    expect(modelIdOf({ id: "glm-4.7", displayName: "智谱主力" })).toBe(
      "glm-4.7"
    );
    expect(modelDisplayNameOf("glm-4.7")).toBe("glm-4.7");
    expect(
      modelDisplayNameOf({ id: "glm-4.7", displayName: " 智谱主力 " })
    ).toBe("智谱主力");
    expect(modelDisplayNameOf({ id: "glm-4.7", displayName: "  " })).toBe(
      "glm-4.7"
    );
    expect(
      resolveModelDisplayNameOf(
        {
          models: [
            { id: "anthropic/claude-opus-4-6", displayName: "Claude Opus" },
            { id: "gpt-5.2" },
          ],
        },
        "anthropic/claude-opus-4-6"
      )
    ).toBe("Claude Opus");
    expect(
      resolveModelDisplayNameOf({ models: [{ id: "gpt-5.2" }] }, "unknown-id")
    ).toBe("unknown-id");
  });

  it("firstModelOf / resolveModelOf / hasModelOf 始终以真实 id 解析", () => {
    const profile = {
      models: [
        { id: "glm-4.7", displayName: "GLM 主力" },
        { id: "glm-4.6", displayName: "GLM 轻量" },
      ],
    };
    expect(firstModelOf(profile)).toBe("glm-4.7");
    expect(firstModelOf({ models: [] })).toBe("");
    expect(hasModelOf(profile, "glm-4.6")).toBe(true);
    expect(hasModelOf(profile, "GLM 轻量")).toBe(false);
    expect(resolveModelOf(profile, "glm-4.6")).toBe("glm-4.6");
    expect(resolveModelOf(profile)).toBe("glm-4.7");
    expect(resolveModelOf(profile, null)).toBe("glm-4.7");
    expect(resolveModelOf(profile, "deleted-model")).toBe("glm-4.7");
  });
});

describe("内置提供商预设目录（10 项）与四级上下文窗口解析", () => {
  it("导出 10 项内置预设，覆盖官方直连、本地/聚合与自定义端点，且区域端点完整", () => {
    expect(PROVIDER_PRESETS).toHaveLength(10);
    const ids = PROVIDER_PRESETS.map((preset) => preset.id);
    expect(ids).toEqual([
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
    ]);
    expect(findProviderPreset("ollama")?.requiresApiKey).toBe(false);
    expect(findProviderPreset("openai")?.requiresApiKey).toBe(true);
    expect(
      findProviderPreset("glm")?.altEndpoints?.length
    ).toBeGreaterThanOrEqual(2);
    expect(
      findProviderPreset("qwen")?.altEndpoints?.length
    ).toBeGreaterThanOrEqual(2);
    expect(
      findProviderPreset("kimi")?.altEndpoints?.length
    ).toBeGreaterThanOrEqual(2);
    expect(findPresetModelWindow("gpt-5.4", "openai")).toBe(1_000_000);
  });

  it("inferPresetIdFromBaseURL 与 resolveProviderPreset 能为存量配置推导预设", () => {
    expect(inferPresetIdFromBaseURL("https://api.openai.com/v1")).toBe(
      "openai"
    );
    expect(inferPresetIdFromBaseURL("https://api.z.ai/api/paas/v4")).toBe(
      "glm"
    );
    expect(
      inferPresetIdFromBaseURL(
        "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
      )
    ).toBe("qwen");
    expect(inferPresetIdFromBaseURL("http://localhost:11434/v1")).toBe(
      "ollama"
    );
    expect(inferPresetIdFromBaseURL("https://gateway.corp.internal/v1")).toBe(
      "custom"
    );
    expect(
      resolveProviderPreset({
        baseURL: "https://api.moonshot.ai/v1",
      }).id
    ).toBe("kimi");
    expect(
      resolveProviderPreset({
        presetId: "openrouter",
        baseURL: "https://proxy.example/v1",
      }).id
    ).toBe("openrouter");
  });

  it("resolveContextWindowOf 按四级优先级解析：单模型值 → 预设默认 → 旧 Profile 级 → 128k", () => {
    const profile = {
      presetId: "openai",
      baseURL: "https://api.openai.com/v1",
      contextWindowTokens: 64_000,
      models: [
        // 1. 单模型显式配置（覆盖已知预设 1M 与旧 Profile 64k）
        { id: "gpt-5.4", contextWindowTokens: 512_000 },
        // 2. 留空单模型值，命中已知预设默认窗口（400k > 旧 Profile 64k）
        { id: "gpt-5.2" },
        // 3. 未知模型留空，回退旧 Profile 级上下文窗口（64k）
        { id: "internal-custom-model" },
      ],
    };

    expect(resolveContextWindowOf(profile, "gpt-5.4")).toBe(512_000);
    expect(resolveContextWindowOf(profile, "gpt-5.2")).toBe(400_000);
    expect(resolveContextWindowOf(profile, "internal-custom-model")).toBe(
      64_000
    );

    // 4. 全部未配置且非已知预设模型 → 回退默认 128k
    expect(
      resolveContextWindowOf(
        {
          baseURL: "https://gateway.example/v1",
          models: [{ id: "unknown-local-model" }],
        },
        "unknown-local-model"
      )
    ).toBe(DEFAULT_CONTEXT_WINDOW_TOKENS);
  });
});
