// @vitest-environment jsdom
// 真实设置页与表单，经 IPC 边界验证加载、用户编辑与保存，不替换内部组件。
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  normalizeModelEntries,
  type ProviderProfile,
  type ProviderProfileInput,
} from "@codexlike/agent-core";
import type {
  AgentSettings,
  CodexLikeApi,
  SubagentSettings,
  TerminalSettings,
} from "@codexlike/desktop/ipc";
import { SettingsPage } from "../src/pages/SettingsPage";
import { FinalTextOnlyProvider } from "../src/lib/final-text-only";

const profile: ProviderProfile = {
  id: "profile",
  name: "测试接入",
  baseURL: "https://example.invalid/v1",
  apiKey: "test-key",
  models: [{ id: "model-one" }],
  contextWindowTokens: 64000,
};
const agentSettings: AgentSettings = {
  maxToolRounds: 340,
  maxSubagentToolRounds: 240,
  compactKeepRounds: 5,
  autoCompactEnabled: true,
  contextWarningThresholdPercent: 75,
  taskConcurrencyLimit: 4,
  modelMaxRetries: 3,
  mcpCallTimeoutSeconds: 60,
  mcpConnectTimeoutSeconds: 45,
};
const terminalSettings: TerminalSettings = {
  shell: "powershell",
  commandTimeoutSeconds: 90,
  maxCommandTimeoutSeconds: 300,
};
const subagentSettings: SubagentSettings = {
  providerProfileId: profile.id,
  model: "model-one",
  maxConcurrent: 5,
};

function setup() {
  let profiles = [structuredClone(profile)];
  const api = {
    providerProfiles: {
      list: vi.fn(async () => structuredClone(profiles)),
      update: vi.fn(async (id: string, input: ProviderProfileInput) => {
        const saved: ProviderProfile = {
          ...input,
          id,
          models: normalizeModelEntries(input.models),
        };
        profiles = profiles.map((item) => (item.id === id ? saved : item));
        return saved;
      }),
      create: vi.fn(async (input: ProviderProfileInput) => ({
        ...input,
        id: "new",
        models: normalizeModelEntries(input.models),
      })),
      remove: vi.fn(async () => true),
      fetchModels: vi.fn(async () => ({ ok: true, latencyMs: 42, models: [] })),
      testConnection: vi.fn(async () => ({
        ok: true,
        model: "model-one",
        latencyMs: 95,
        message: "探针正常 · 95 ms",
      })),
    },
    agentSettings: {
      get: vi.fn(async () => structuredClone(agentSettings)),
      set: vi.fn(async (input: AgentSettings) => input),
    },
    terminalSettings: {
      get: vi.fn(async () => structuredClone(terminalSettings)),
      set: vi.fn(async (input: TerminalSettings) => input),
    },
    subagentSettings: {
      get: vi.fn(async () => structuredClone(subagentSettings)),
      set: vi.fn(async (input: SubagentSettings) => input),
    },
    searchSettings: {
      get: vi.fn(async () => ({ apiKey: "stored-search-key" })),
      set: vi.fn(async (input: { apiKey: string }) => input),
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
      set: vi.fn(async (patch: object) => ({
        settings: {
          enabled: true,
          interaction: true,
          completion: true,
          failure: true,
          sound: false,
          ...patch,
        },
        error: null,
        diagnostic: null,
      })),
    },
    traySettings: {
      get: vi.fn(async () => ({ launchAtLogin: true })),
      set: vi.fn(async (input: { launchAtLogin: boolean }) => input),
      onLaunchAtLoginChanged: vi.fn(() => () => {}),
    },
    displaySettings: {
      get: vi.fn(async () => ({ finalTextOnly: false })),
      set: vi.fn(async (input: { finalTextOnly: boolean }) => input),
    },
    mcp: {
      overview: vi.fn<CodexLikeApi["mcp"]["overview"]>(async () => ({
        servers: [],
      })),
      addServer: vi.fn<CodexLikeApi["mcp"]["addServer"]>(),
    },
  };
  vi.stubGlobal("codexlike", api);
  return api;
}

function section(name: string) {
  const element = screen.getByRole("heading", { name }).closest("section");
  if (!element) throw new Error(`未找到设置分区 ${name}`);
  return within(element);
}

const categoryOfSection = {
  外观: "应用偏好",
  启动与托盘: "应用偏好",
  执行: "执行环境",
  终端执行: "执行环境",
  子代理: "执行环境",
  搜索源: "工具与集成",
  "MCP servers": "工具与集成",
} as const;

function openSection(name: keyof typeof categoryOfSection) {
  const navigation = screen.getByRole("navigation", { name: "设置分类" });
  fireEvent.click(
    within(navigation).getByRole("button", {
      name: categoryOfSection[name],
    })
  );
  return section(name);
}

async function editProfile(initialStep: 1 | 2 = 1) {
  const api = setup();
  render(<SettingsPage />);
  await screen.findByText("测试接入", { exact: true });
  fireEvent.click(
    screen.getByTestId(
      initialStep === 1
        ? "provider-card-config-profile"
        : "provider-card-models-profile"
    )
  );
  return api;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function expectNoSaveUntilLoaded<T>(
  name: "执行" | "终端执行" | "子代理" | "MCP servers" | "搜索源",
  retryId: string,
  inputId: string,
  saveId: string,
  get: Mock<() => Promise<T>>,
  set: Mock<(input: T) => Promise<T>>,
  expectedValue: string
) {
  render(<SettingsPage />);
  const region = openSection(name);
  expect(await region.findByText(/读取失败/)).toBeTruthy();
  expect(region.queryByTestId(saveId)).toBeNull();
  expect(set).not.toHaveBeenCalled();
  const next = get.getMockImplementation()!;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // IPC 恢复前，重试不能把默认表体暴露为可保存状态。
  get.mockImplementation(async () => {
    await held;
    return next();
  });
  fireEvent.click(region.getByTestId(retryId));
  expect(region.queryByTestId(saveId)).toBeNull();
  expect(set).not.toHaveBeenCalled();
  await act(async () => {
    release();
  });
  await waitFor(() =>
    expect((region.getByTestId(inputId) as HTMLInputElement).value).toBe(
      expectedValue
    )
  );
  expect(region.queryByText(/读取失败/)).toBeNull();
  fireEvent.click(region.getByTestId(saveId));
  await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
}

describe("SettingsPage 初始读取失败与重试", () => {
  it("F22 托盘：初读错误可见可重试，成功读取前开关禁用", async () => {
    const api = setup();
    api.traySettings.get.mockRejectedValueOnce(new Error("托盘读取失败"));
    render(<SettingsPage />);
    const region = openSection("启动与托盘");
    expect(await region.findByText(/托盘读取失败/)).toBeTruthy();
    expect(
      (region.getByTestId("tray-launch-at-login") as HTMLInputElement).disabled
    ).toBe(true);
    expect(api.traySettings.set).not.toHaveBeenCalled();
    fireEvent.click(region.getByTestId("tray-settings-retry"));
    await waitFor(() =>
      expect(
        (region.getByTestId("tray-launch-at-login") as HTMLInputElement)
          .disabled
      ).toBe(false)
    );
    expect(
      (region.getByTestId("tray-launch-at-login") as HTMLInputElement).checked
    ).toBe(true);
    expect(region.queryByText(/托盘读取失败/)).toBeNull();
    fireEvent.click(region.getByTestId("tray-launch-at-login"));
    await waitFor(() =>
      expect(api.traySettings.set).toHaveBeenCalledWith({
        launchAtLogin: false,
      })
    );
  });

  it("F22 模型列表：初读失败不当作空配置，显式重试后恢复", async () => {
    const api = setup();
    api.providerProfiles.list.mockRejectedValue(new Error("模型列表读取失败"));
    render(<SettingsPage />);
    const region = within(screen.getByTestId("model-settings-canvas"));
    expect(await region.findByText(/模型列表读取失败/)).toBeTruthy();
    expect(
      (region.getByTestId("profile-create") as HTMLButtonElement).disabled
    ).toBe(true);
    expect(region.queryByText(/尚未配置任何提供商/)).toBeNull();
    expect(api.providerProfiles.create).not.toHaveBeenCalled();
    api.providerProfiles.list.mockResolvedValue([profile]);
    fireEvent.click(region.getByTestId("profile-settings-retry"));
    await region.findByText("测试接入");
    expect(region.queryByText(/模型列表读取失败/)).toBeNull();
    expect(
      (region.getByTestId("profile-create") as HTMLButtonElement).disabled
    ).toBe(false);
  });

  it("F22 MCP 列表：初读失败可重试，未读成功不能添加配置", async () => {
    const api = setup();
    api.mcp.overview.mockRejectedValueOnce(new Error("MCP 列表读取失败"));
    render(<SettingsPage />);
    const region = openSection("MCP servers");
    expect(await region.findByText(/MCP 列表读取失败/)).toBeTruthy();
    expect(
      (region.getByTestId("mcp-add-server") as HTMLButtonElement).disabled
    ).toBe(true);
    expect(api.mcp.addServer).not.toHaveBeenCalled();
    fireEvent.click(region.getByTestId("mcp-settings-retry"));
    await waitFor(() =>
      expect(
        (region.getByTestId("mcp-add-server") as HTMLButtonElement).disabled
      ).toBe(false)
    );
    expect(region.queryByText(/MCP 列表读取失败/)).toBeNull();
    fireEvent.click(region.getByTestId("mcp-add-server"));
    expect(region.getByTestId("mcp-server-form")).toBeTruthy();
  });

  it("F22 搜索源：初读错误可见，重试成功前不能写空配置", async () => {
    const api = setup();
    api.searchSettings.get.mockRejectedValueOnce(new Error("搜索源读取失败"));
    await expectNoSaveUntilLoaded(
      "搜索源",
      "search-settings-retry",
      "search-api-key-input",
      "search-api-key-save",
      api.searchSettings.get,
      api.searchSettings.set,
      "stored-search-key"
    );
    expect(api.searchSettings.set).toHaveBeenCalledWith({
      apiKey: "stored-search-key",
    });
  });

  it("F22 MCP 超时：初读错误可见，重试成功前不能写默认值", async () => {
    const api = setup();
    api.agentSettings.get
      .mockResolvedValueOnce(agentSettings)
      .mockRejectedValueOnce(new Error("MCP 超时读取失败"));
    await expectNoSaveUntilLoaded(
      "MCP servers",
      "mcp-timeout-settings-retry",
      "mcp-call-timeout-input",
      "mcp-timeout-settings-save",
      api.agentSettings.get,
      api.agentSettings.set,
      "60"
    );
    expect(api.agentSettings.set).toHaveBeenCalledWith(agentSettings);
  });

  it("F22 子代理：初读错误可见，重试成功前不能写默认值", async () => {
    const api = setup();
    api.subagentSettings.get.mockRejectedValueOnce(new Error("子代理读取失败"));
    await expectNoSaveUntilLoaded(
      "子代理",
      "subagent-settings-retry",
      "subagent-concurrency-input",
      "subagent-settings-save",
      api.subagentSettings.get,
      api.subagentSettings.set,
      "5"
    );
    expect(api.subagentSettings.set).toHaveBeenCalledWith(subagentSettings);
  });

  it("F22 终端：初读错误可见，重试成功前不能写默认值", async () => {
    const api = setup();
    api.terminalSettings.get.mockRejectedValueOnce(new Error("终端读取失败"));
    await expectNoSaveUntilLoaded(
      "终端执行",
      "terminal-settings-retry",
      "terminal-command-timeout-input",
      "terminal-settings-save",
      api.terminalSettings.get,
      api.terminalSettings.set,
      "90"
    );
    expect(api.terminalSettings.set).toHaveBeenCalledWith(terminalSettings);
  });

  it("F22 执行：初读错误可见，重试成功前不能写默认值", async () => {
    const api = setup();
    api.agentSettings.get.mockRejectedValueOnce(new Error("执行读取失败"));
    await expectNoSaveUntilLoaded(
      "执行",
      "execution-settings-retry",
      "execution-tool-rounds-input",
      "execution-settings-save",
      api.agentSettings.get,
      api.agentSettings.set,
      "340"
    );
    expect(api.agentSettings.set).toHaveBeenCalledWith(agentSettings);
  });
});

describe("设置分类与搜索", () => {
  it("跨分类搜索定位并聚焦实际控件，切换分类保留未保存的值", async () => {
    setup();
    render(<SettingsPage />);
    expect(
      screen.getByRole("heading", { name: "模型", level: 2 })
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "终端执行" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "子代理" })).toBeNull();

    const timeout = await screen.findByTestId("mcp-connect-timeout-input");
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: " 超时 " } });
    const results = screen.getByRole("list", { name: "匹配的设置" });
    expect(within(results).getAllByRole("button")).toHaveLength(4);
    fireEvent.click(
      within(results).getByRole("button", { name: /MCP 连接超时/ })
    );

    expect(document.activeElement).toBe(timeout);
    fireEvent.change(timeout, { target: { value: "39" } });
    expect(screen.getByRole("heading", { name: "工具与集成" })).toBeTruthy();
    openSection("执行");
    openSection("MCP servers");
    expect((timeout as HTMLInputElement).value).toBe("39");

    fireEvent.change(search, { target: { value: "没有这项设置" } });
    expect(screen.getByRole("status").textContent).toBe("没有匹配的设置");
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.getByRole("heading", { name: "工具与集成" })).toBeTruthy();

    // 搜索自动压缩并定位到开关控件，切换保存同步反馈文案
    fireEvent.change(search, { target: { value: "自动压缩" } });
    const autoResults = screen.getByRole("list", { name: "匹配的设置" });
    expect(within(autoResults).getAllByRole("button")).toHaveLength(2);
    fireEvent.click(
      within(autoResults).getByRole("button", { name: /^自动压缩\s*执行环境/ })
    );
    const autoToggle = (await screen.findByTestId(
      "execution-auto-compact-toggle"
    )) as HTMLInputElement;
    expect(document.activeElement).toBe(autoToggle);
    expect(autoToggle.checked).toBe(true);
    fireEvent.click(autoToggle);
    expect(autoToggle.checked).toBe(false);
    fireEvent.click(screen.getByTestId("execution-settings-save"));
    const saveFeedback = await screen.findByTestId(
      "execution-settings-message"
    );
    expect(saveFeedback.textContent).toContain("自动压缩已关闭");
    expect(saveFeedback.textContent).toContain("自动压缩触发水位 75%");
  });
});

describe("SettingsPage Profile 上下文窗口（单模型与存量回退）", () => {
  it("F21 设置单模型上下文窗口并主动清空，再次打开仍为空", async () => {
    const api = await editProfile(2);
    fireEvent.change(screen.getByTestId("provider-model-window-model-one"), {
      target: { value: "256000" },
    });
    fireEvent.click(screen.getByTestId("provider-drawer-save"));
    await waitFor(() =>
      expect(api.providerProfiles.update).toHaveBeenCalledWith(
        "profile",
        expect.objectContaining({
          models: [{ id: "model-one", contextWindowTokens: 256000 }],
        })
      )
    );
    await waitFor(() =>
      expect(screen.queryByTestId("provider-drawer")).toBeNull()
    );

    fireEvent.click(screen.getByTestId("provider-card-models-profile"));
    const windowInput = screen.getByTestId(
      "provider-model-window-model-one"
    ) as HTMLInputElement;
    expect(windowInput.value).toBe("256000");
    fireEvent.change(windowInput, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("provider-drawer-save"));
    await waitFor(() =>
      expect(api.providerProfiles.update).toHaveBeenCalledTimes(2)
    );
    expect(
      api.providerProfiles.update.mock.calls[1]?.[1].models[0]
    ).not.toHaveProperty("contextWindowTokens");
  });

  it.each([
    {
      testId: "provider-name-input",
      value: "改名后的接入",
      expected: { name: "改名后的接入" },
    },
    {
      testId: "provider-apikey-input",
      value: "new-test-key",
      expected: { apiKey: "new-test-key" },
    },
  ])(
    "F21 仅改 $testId 保留存量 Profile 级上下文窗口回退",
    async ({ testId, value, expected }) => {
      const api = await editProfile(1);
      fireEvent.change(screen.getByTestId(testId), {
        target: { value },
      });
      fireEvent.click(screen.getByTestId("provider-drawer-save"));
      await waitFor(() =>
        expect(api.providerProfiles.update).toHaveBeenCalledWith(
          "profile",
          expect.objectContaining({
            ...expected,
            contextWindowTokens: 64000,
          })
        )
      );
    }
  );
});

describe("只看正文设置（ADR 0041 二期票 06）", () => {
  it("默认关闭；切换后立即更新并持久化", async () => {
    const api = setup();
    render(
      <FinalTextOnlyProvider>
        <SettingsPage />
      </FinalTextOnlyProvider>
    );
    const region = openSection("外观");
    const toggle = (await region.findByTestId(
      "final-text-only-toggle"
    )) as HTMLInputElement;
    await waitFor(() => expect(api.displaySettings.get).toHaveBeenCalled());
    expect(toggle.checked).toBe(false);

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    await waitFor(() =>
      expect(api.displaySettings.set).toHaveBeenCalledWith({
        finalTextOnly: true,
      })
    );
  });

  it("启动时读取已保存的开启状态并回显为选中", async () => {
    const api = setup();
    api.displaySettings.get.mockResolvedValue({ finalTextOnly: true });
    render(
      <FinalTextOnlyProvider>
        <SettingsPage />
      </FinalTextOnlyProvider>
    );
    const region = openSection("外观");
    const toggle = (await region.findByTestId(
      "final-text-only-toggle"
    )) as HTMLInputElement;
    await waitFor(() => expect(toggle.checked).toBe(true));
    expect(api.displaySettings.set).not.toHaveBeenCalled();
  });
});

it("通知设置可搜索，静音默认值与分类可编辑，保存失败可见", async () => {
  const api = setup();
  render(<SettingsPage />);
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "通知" },
  });
  fireEvent.click(screen.getByRole("button", { name: /系统通知/ }));
  const controls = section("通知");
  await waitFor(() =>
    expect(
      (controls.getByRole("checkbox", { name: "启用通知" }) as HTMLInputElement)
        .checked
    ).toBe(true)
  );
  expect(
    (controls.getByRole("checkbox", { name: "声音" }) as HTMLInputElement)
      .checked
  ).toBe(false);
  fireEvent.click(controls.getByRole("checkbox", { name: "需要回应" }));
  await waitFor(() =>
    expect(api.notifications.set).toHaveBeenCalledWith({ interaction: false })
  );
  api.notifications.set.mockRejectedValueOnce(new Error("磁盘只读"));
  fireEvent.click(controls.getByRole("checkbox", { name: "声音" }));
  await controls.findByText(/磁盘只读/);
  expect(
    (controls.getByRole("checkbox", { name: "声音" }) as HTMLInputElement)
      .checked
  ).toBe(false);
  fireEvent.click(controls.getByRole("checkbox", { name: "声音" }));
  await waitFor(() =>
    expect(
      (controls.getByRole("checkbox", { name: "声音" }) as HTMLInputElement)
        .checked
    ).toBe(true)
  );
  expect(controls.queryByText(/磁盘只读/)).toBeNull();
});

it("读取通知配置失败时不展示可保存的默认开关", async () => {
  const api = setup();
  api.notifications.get.mockResolvedValueOnce({
    settings: null,
    error: "通知配置损坏",
    diagnostic: null,
  } as never);
  render(<SettingsPage />);
  fireEvent.click(screen.getByTestId("settings-category-app"));
  const controls = section("通知");
  await controls.findByText("通知配置损坏");
  expect(
    (controls.getByRole("checkbox", { name: "启用通知" }) as HTMLInputElement)
      .disabled
  ).toBe(true);
  expect(api.notifications.set).not.toHaveBeenCalled();
});
