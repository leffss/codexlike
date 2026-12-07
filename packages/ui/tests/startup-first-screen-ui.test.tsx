// @vitest-environment jsdom
// 真实 StartupGate + App + WorkspacePage / SettingsPage；只替换 window.codexlike 预加载桥与 jsdom 缺失接口。
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type {
  ProjectRecord,
  ProviderProfile,
  WorkbenchEntry,
  WorkbenchTarget,
} from "@codexlike/agent-core";
import type {
  CodexLikeApi,
  LaunchState,
  StartupState,
  TaskListItem,
  TaskView,
} from "@codexlike/desktop/ipc";

import { StartupGate } from "../src/components/StartupGate";

type StartupListener = (state: StartupState) => void;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const DEFAULT_PROFILE: ProviderProfile = {
  id: "profile-1",
  name: "测试模型",
  baseURL: "https://example.invalid/v1",
  apiKey: "",
  models: [{ id: "test-model" }],
};

const IDLE_ACTIVITY = {
  running: false,
  waitingForUser: false,
  outcome: null,
  unread: false,
} as const;

function makeTask(
  id: string,
  overrides: Partial<TaskListItem> = {}
): TaskListItem {
  return {
    id,
    title: `任务 ${id}`,
    projectId: null,
    workspacePath: `C:/test-workspaces/${id}`,
    workspaceMode: "local",
    workspaceOriginPath: null,
    providerProfileId: DEFAULT_PROFILE.id,
    model: "test-model",
    approvalMode: "ask",
    status: "idle",
    archivedAt: null,
    createdAt: "2026-12-01T08:00:00Z",
    updatedAt: "2026-12-01T08:00:00Z",
    activity: IDLE_ACTIVITY,
    ...overrides,
  };
}

function makeTaskView(
  taskId: string,
  assistantText = `内容-${taskId}`
): TaskView {
  return {
    taskId,
    executionId: null,
    sequence: 2,
    history: [
      {
        kind: "message",
        message: {
          id: `${taskId}-u1`,
          taskId,
          role: "user",
          content: `问题-${taskId}`,
          createdAt: "2026-12-01T08:00:00Z",
        },
      },
      {
        kind: "message",
        message: {
          id: `${taskId}-a1`,
          taskId,
          role: "assistant",
          content: assistantText,
          createdAt: "2026-12-01T08:00:05Z",
        },
      },
    ],
    subagents: [],
    terminals: [],
    events: [],
    pendingInteractions: [],
    activity: IDLE_ACTIVITY,
    queueState: { queue: [], paused: false, sendingId: null },
  };
}

function makeWorkbenchEntry(text = ""): WorkbenchEntry {
  return {
    revision: 0,
    value: {
      text,
      requestId: "req-1",
      preferences: {
        providerProfileId: DEFAULT_PROFILE.id,
        model: "test-model",
        thinkingEffort: "auto",
        approvalMode: "ask",
      },
      questionDrafts: {},
      readingPosition: null,
    },
  };
}

interface HarnessOptions {
  initialState?: StartupState;
  launchState?: LaunchState | null;
  tasks?: TaskListItem[];
  projects?: ProjectRecord[];
  profiles?: ProviderProfile[];
  tasksListImpl?: () => Promise<TaskListItem[]>;
  taskViewImpl?: (taskId: string) => Promise<TaskView | null>;
  workbenchReadImpl?: (
    target: WorkbenchTarget
  ) => Promise<WorkbenchEntry | undefined>;
}

function createFullAppHarness(options: HarnessOptions = {}) {
  let currentBoot: StartupState = options.initialState ?? { phase: "ready" };
  const startupListeners = new Set<StartupListener>();

  const tasksList = vi.fn(
    options.tasksListImpl ?? (async () => options.tasks ?? [])
  );
  const taskView = vi.fn(
    options.taskViewImpl ?? (async (id: string) => makeTaskView(id))
  );
  const projectsList = vi.fn(async () => options.projects ?? []);
  const providerProfilesList = vi.fn(
    async () => options.profiles ?? [DEFAULT_PROFILE]
  );
  const workbenchRead = vi.fn(
    options.workbenchReadImpl ?? (async () => makeWorkbenchEntry())
  );
  const launchStateGet = vi.fn(async () => options.launchState ?? null);

  const api = {
    initialTheme: null,
    windowControls: {
      getState: vi.fn(async () => ({ maximized: false })),
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      onStateChanged: vi.fn(() => () => {}),
    },
    application: {
      startupState: vi.fn(async () => ({ ...currentBoot })),
      onStartupState: vi.fn((listener: StartupListener) => {
        startupListeners.add(listener);
        return () => {
          startupListeners.delete(listener);
        };
      }),
      exitState: vi.fn(async () => ({ id: "", phase: "idle" })),
      answerExit: vi.fn(async () => {}),
      flushed: vi.fn(async () => {}),
      onExitState: vi.fn(() => () => {}),
    },
    launchState: {
      get: launchStateGet,
      setWorkbenchTarget: vi.fn(async (target: WorkbenchTarget) => ({
        view: "workspace" as const,
        workbenchTarget: target,
      })),
      setView: vi.fn(async (view: "workspace" | "settings") => ({
        view,
        workbenchTarget: null,
      })),
    },
    workbench: {
      read: workbenchRead,
      write: vi.fn(async (_target: WorkbenchTarget, entry: WorkbenchEntry) => ({
        accepted: true,
        entry,
      })),
    },
    tasks: {
      list: tasksList,
      view: taskView,
      resources: vi.fn(async () => null),
      draftResources: vi.fn(async () => null),
      workspaceFiles: vi.fn(async () => []),
      status: vi.fn(async () => null),
      markViewed: vi.fn(async () => {}),
      workspaceSharing: vi.fn(async () => ({
        workspacePath: null,
        runningTasks: [],
      })),
    },
    providerProfiles: {
      list: providerProfilesList,
    },
    projects: {
      list: projectsList,
    },
    openers: {
      list: vi.fn(async () => ({
        openers: [{ id: "explorer", label: "资源管理器" }],
        defaultId: "explorer",
      })),
      open: vi.fn(async () => ({ defaultId: "explorer" })),
    },
    git: {
      status: vi.fn(async () => ({
        isGitRepo: false,
        branch: null,
        files: [],
      })),
    },
    terminals: {
      listFor: vi.fn(async () => []),
      create: vi.fn(async () => ({ ok: false as const, reason: "stub" })),
      write: vi.fn(async () => ({ ok: false as const, reason: "stub" })),
      resize: vi.fn(async () => {}),
      kill: vi.fn(async () => ({ ok: false as const, reason: "stub" })),
      subscribe: vi.fn(async () => ({ ok: false as const, reason: "stub" })),
      unsubscribe: vi.fn(async () => {}),
      session: vi.fn(async () => null),
      onSessionData: vi.fn(() => () => {}),
    },
    themeSettings: {
      get: vi.fn(async () => null),
      set: vi.fn(async (theme: "light" | "dark") => theme),
    },
    displaySettings: {
      get: vi.fn(async () => ({ finalTextOnly: false })),
      set: vi.fn(async (input: { finalTextOnly: boolean }) => input),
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
      present: vi.fn(async () => {}),
      pending: vi.fn(async () => null),
      acknowledge: vi.fn(async () => {}),
      onNavigate: vi.fn(() => () => {}),
    },
    traySettings: {
      get: vi.fn(async () => ({
        launchAtLogin: false,
        residencyHintShown: true,
      })),
      set: vi.fn(async (settings: { launchAtLogin: boolean }) => ({
        launchAtLogin: settings.launchAtLogin,
        residencyHintShown: true,
      })),
      onLaunchAtLoginChanged: vi.fn(() => () => {}),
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
    mcp: {
      overview: vi.fn(async () => ({ servers: [] })),
    },
    onTaskEvent: vi.fn(() => () => {}),
  } as unknown as CodexLikeApi;

  vi.stubGlobal("codexlike", api);

  return {
    api,
    tasksList,
    taskView,
    projectsList,
    providerProfilesList,
    workbenchRead,
    launchStateGet,
    emitBoot(next: StartupState) {
      currentBoot = next;
      for (const listener of [...startupListeners]) {
        listener({ ...next });
      }
    },
  };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  HTMLElement.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.theme;
  localStorage.clear();
});

describe("启动加载页首屏数据就绪退场（ADR 0046 票02）", () => {
  it("启动现场指向工作台且目标为已有任务（含归档任务）时，加载页等到列表与该任务首次加载完成后再零延迟淡出卸载", async () => {
    vi.useFakeTimers();
    const listDeferred = deferred<TaskListItem[]>();
    const viewDeferred = deferred<TaskView | null>();
    const archivedTask = makeTask("t-archived", {
      title: "已归档的旧任务",
      archivedAt: "2026-12-01T10:00:00Z",
    });

    const harness = createFullAppHarness({
      initialState: { phase: "ready" },
      launchState: {
        view: "workspace",
        workbenchTarget: { kind: "task", taskId: "t-archived" },
      },
      tasksListImpl: () => listDeferred.promise,
      taskViewImpl: () => viewDeferred.promise,
    });

    const { container } = render(<StartupGate fadeFallbackMs={180} />);
    await act(async () => {
      await flushMicrotasks();
    });

    // 列表拉取尚未完成：主界面已挂载在加载层下方且被 inert 拦截，加载层保持 visible
    expect(harness.tasksList).toHaveBeenCalledOnce();
    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("visible");
    const appWrapper = container.firstElementChild as HTMLElement;
    expect(appWrapper.hasAttribute("inert")).toBe(true);

    // 列表拉取完成，但目标归档任务的 view 仍在加载中：加载层必须继续保持 visible + inert
    await act(async () => {
      listDeferred.resolve([archivedTask, makeTask("t-active")]);
      await flushMicrotasks();
    });

    expect(harness.taskView).toHaveBeenCalledWith("t-archived");
    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("visible");
    expect(appWrapper.hasAttribute("inert")).toBe(true);

    // 目标归档任务 view 加载完成：零人为延迟切入 fading，且下层任务内容已就绪
    await act(async () => {
      viewDeferred.resolve(makeTaskView("t-archived", "归档任务完整正文"));
      await flushMicrotasks();
    });

    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("fading");
    expect(screen.getByText("归档任务完整正文")).not.toBeNull();
    // 淡出尚未完成前仍拦截交互
    expect(appWrapper.hasAttribute("inert")).toBe(true);

    // 淡出完成：彻底卸载加载层节点并解除 inert
    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(appWrapper.hasAttribute("inert")).toBe(false);
  });

  it("启动现场指向工作台「新建任务」目标时，加载页等到列表与草稿恢复完成后再淡出卸载", async () => {
    vi.useFakeTimers();
    const draftDeferred = deferred<WorkbenchEntry | undefined>();
    const project: ProjectRecord = {
      id: "proj-1",
      name: "DemoProject",
      workspacePath: "C:/demo-project",
      createdAt: "2026-12-01T08:00:00Z",
    };

    const harness = createFullAppHarness({
      initialState: { phase: "ready" },
      launchState: {
        view: "workspace",
        workbenchTarget: { kind: "new", projectId: "proj-1" },
      },
      projects: [project],
      tasks: [makeTask("t-other")],
      workbenchReadImpl: () => draftDeferred.promise,
    });

    const { container } = render(<StartupGate fadeFallbackMs={180} />);
    await act(async () => {
      await flushMicrotasks();
    });

    // 列表已完成但新建草稿尚未从 workbench 读回：加载页仍保持 visible 且拦截交互
    expect(harness.workbenchRead).toHaveBeenCalledWith({
      kind: "new",
      projectId: "proj-1",
    });
    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("visible");
    const appWrapper = container.firstElementChild as HTMLElement;
    expect(appWrapper.hasAttribute("inert")).toBe(true);

    // 草稿读取完成：零延迟切入 fading，新建任务起点页已就绪
    await act(async () => {
      draftDeferred.resolve(makeWorkbenchEntry("未发送的新建草稿"));
      await flushMicrotasks();
    });

    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("fading");
    expect(screen.getByTestId("new-task-start")).not.toBeNull();
    expect(
      (screen.getByTestId("composer-input") as HTMLTextAreaElement).value
    ).toBe("未发送的新建草稿");

    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(appWrapper.hasAttribute("inert")).toBe(false);
  });

  it("记住的任务已删除触发回退链时，加载页等到最终回退任务加载完成后再淡出卸载", async () => {
    vi.useFakeTimers();
    const fallbackViewDeferred = deferred<TaskView | null>();

    const harness = createFullAppHarness({
      initialState: { phase: "ready" },
      launchState: {
        view: "workspace",
        workbenchTarget: { kind: "task", taskId: "t-deleted" },
      },
      tasks: [
        makeTask("t-archived", { archivedAt: "2026-12-01T09:00:00Z" }),
        makeTask("t-active", { title: "活跃回退任务" }),
      ],
      taskViewImpl: () => fallbackViewDeferred.promise,
    });

    const { container } = render(<StartupGate fadeFallbackMs={180} />);
    await act(async () => {
      await flushMicrotasks();
    });

    // 回退链选中排序最前的未归档任务 t-active，在其 view 完成前加载层保持 visible
    expect(harness.taskView).toHaveBeenCalledWith("t-active");
    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("visible");
    const appWrapper = container.firstElementChild as HTMLElement;
    expect(appWrapper.hasAttribute("inert")).toBe(true);

    await act(async () => {
      fallbackViewDeferred.resolve(
        makeTaskView("t-active", "活跃回退任务正文")
      );
      await flushMicrotasks();
    });

    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("fading");
    expect(screen.getByText("活跃回退任务正文")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(appWrapper.hasAttribute("inert")).toBe(false);
  });

  it("记住的任务已删除且无可打开的未归档任务时，列表完成后加载页直接淡出卸载", async () => {
    vi.useFakeTimers();
    const listDeferred = deferred<TaskListItem[]>();

    const harness = createFullAppHarness({
      initialState: { phase: "ready" },
      launchState: {
        view: "workspace",
        workbenchTarget: { kind: "task", taskId: "t-deleted" },
      },
      tasksListImpl: () => listDeferred.promise,
    });

    const { container } = render(<StartupGate fadeFallbackMs={180} />);
    await act(async () => {
      await flushMicrotasks();
    });

    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("visible");

    await act(async () => {
      listDeferred.resolve([]);
      await flushMicrotasks();
    });

    expect(harness.taskView).not.toHaveBeenCalled();
    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("fading");

    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(
      (container.firstElementChild as HTMLElement).hasAttribute("inert")
    ).toBe(false);
  });

  it("启动现场指向设置页时，主进程就绪且设置页首帧挂载后加载页立即淡出卸载", async () => {
    vi.useFakeTimers();
    const harness = createFullAppHarness({
      initialState: { phase: "booting" },
      launchState: {
        view: "settings",
      },
    });

    const { container } = render(<StartupGate fadeFallbackMs={180} />);
    await act(async () => {
      await flushMicrotasks();
    });

    // booting 期间不挂载主界面，加载层保持 visible
    expect(screen.queryByTestId("settings-back")).toBeNull();
    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("visible");

    // 主进程发出 ready 握手 → 读取启动现场 → 设置页首帧挂载 → 立即进入 fading
    await act(async () => {
      harness.emitBoot({ phase: "ready" });
      await flushMicrotasks();
    });

    expect(screen.getByTestId("settings-back")).not.toBeNull();
    expect(harness.tasksList).not.toHaveBeenCalled();
    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("fading");

    const appWrapper = container.firstElementChild as HTMLElement;
    expect(appWrapper.hasAttribute("inert")).toBe(true);

    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(appWrapper.hasAttribute("inert")).toBe(false);
  });

  it("工作台首屏列表拉取抛错时，不产生未处理拒绝并兜底淡出卸载加载页", async () => {
    vi.useFakeTimers();
    const listDeferred = deferred<TaskListItem[]>();
    createFullAppHarness({
      initialState: { phase: "ready" },
      launchState: { view: "workspace" },
      tasksListImpl: () => listDeferred.promise,
    });

    const { container } = render(<StartupGate fadeFallbackMs={180} />);
    await act(async () => {
      await flushMicrotasks();
    });

    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("visible");

    await act(async () => {
      listDeferred.reject(new Error("数据库暂时不可用"));
      await flushMicrotasks();
    });

    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("fading");
    expect(screen.getByText(/数据库暂时不可用/)).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(
      (container.firstElementChild as HTMLElement).hasAttribute("inert")
    ).toBe(false);
  });

  it("工作台首屏任务详情加载抛错时，仍兜底淡出卸载加载页并展示错误提示", async () => {
    vi.useFakeTimers();
    const viewDeferred = deferred<TaskView | null>();
    createFullAppHarness({
      initialState: { phase: "ready" },
      launchState: {
        view: "workspace",
        workbenchTarget: { kind: "task", taskId: "t-broken" },
      },
      tasks: [makeTask("t-broken")],
      taskViewImpl: () => viewDeferred.promise,
    });

    const { container } = render(<StartupGate fadeFallbackMs={180} />);
    await act(async () => {
      await flushMicrotasks();
    });

    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("visible");

    await act(async () => {
      viewDeferred.reject(new Error("任务视图读取失败"));
      await flushMicrotasks();
    });

    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("fading");
    expect(screen.getByText(/任务视图读取失败/)).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(
      (container.firstElementChild as HTMLElement).hasAttribute("inert")
    ).toBe(false);
  });

  it("切出工作台进设置页再返回工作台时，不重新出现启动加载页且不重新拦截交互", async () => {
    vi.useFakeTimers();
    const t1 = makeTask("t-1", { title: "任务一" });
    let returnListDeferred: ReturnType<typeof deferred<TaskListItem[]>> | null =
      null;
    let listCallCount = 0;

    createFullAppHarness({
      initialState: { phase: "ready" },
      launchState: {
        view: "workspace",
        workbenchTarget: { kind: "task", taskId: "t-1" },
      },
      tasksListImpl: () => {
        listCallCount += 1;
        if (listCallCount === 1) return Promise.resolve([t1]);
        returnListDeferred = deferred<TaskListItem[]>();
        return returnListDeferred.promise;
      },
    });

    const { container } = render(<StartupGate fadeFallbackMs={180} />);
    await act(async () => {
      await flushMicrotasks();
    });
    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    const appWrapper = container.firstElementChild as HTMLElement;
    expect(appWrapper.hasAttribute("inert")).toBe(false);

    // 切入设置页：不重新出现启动加载页
    await act(async () => {
      fireEvent.click(screen.getByTestId("settings-open"));
      await flushMicrotasks();
    });
    expect(screen.getByTestId("settings-back")).not.toBeNull();
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(appWrapper.hasAttribute("inert")).toBe(false);

    // 返回工作台（即便工作台重挂拉取列表仍在进行中）：不重新出现启动加载页、也不设 inert
    await act(async () => {
      fireEvent.click(screen.getByTestId("settings-back"));
      await flushMicrotasks();
    });
    expect(returnListDeferred).not.toBeNull();
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(appWrapper.hasAttribute("inert")).toBe(false);

    await act(async () => {
      returnListDeferred?.resolve([t1]);
      await flushMicrotasks();
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(appWrapper.hasAttribute("inert")).toBe(false);
  });

  it("StrictMode 双次 effect 挂载下，被清理的首次冷启动不会导致加载页提前退场", async () => {
    vi.useFakeTimers();
    const viewDeferred = deferred<TaskView | null>();

    createFullAppHarness({
      initialState: { phase: "ready" },
      launchState: {
        view: "workspace",
        workbenchTarget: { kind: "task", taskId: "t-strict" },
      },
      tasks: [makeTask("t-strict")],
      taskViewImpl: () => viewDeferred.promise,
    });

    const { container } = render(
      <StrictMode>
        <StartupGate fadeFallbackMs={180} />
      </StrictMode>
    );
    await act(async () => {
      await flushMicrotasks();
    });

    // 即使 StrictMode 触发了首次 effect 清理，活跃挂载的 taskView 未完成前仍必须保持 visible
    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("visible");
    const appWrapper = container.firstElementChild as HTMLElement;
    expect(appWrapper.hasAttribute("inert")).toBe(true);

    await act(async () => {
      viewDeferred.resolve(makeTaskView("t-strict", "严格模式正文"));
      await flushMicrotasks();
    });

    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("fading");
    expect(screen.getByText("严格模式正文")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(appWrapper.hasAttribute("inert")).toBe(false);
  });
});
