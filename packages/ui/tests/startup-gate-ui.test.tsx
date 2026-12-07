// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CodexLikeApi,
  LaunchState,
  StartupState,
} from "@codexlike/desktop/ipc";

import { StartupGate } from "../src/components/StartupGate";

type StartupListener = (state: StartupState) => void;

function createStartupHarness(options?: {
  initialState?: StartupState;
  launchState?: LaunchState | null;
}) {
  let current: StartupState = options?.initialState ?? { phase: "booting" };
  const listeners = new Set<StartupListener>();

  const startupState = vi.fn(async () => ({ ...current }));
  const onStartupState = vi.fn((listener: StartupListener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  const launchStateGet = vi.fn(async () => options?.launchState ?? null);
  const tasksList = vi.fn(async () => []);
  const themeGet = vi.fn(async () => null);

  window.codexlike = {
    initialTheme: null,
    application: {
      startupState,
      onStartupState,
      exitState: vi.fn(async () => ({ id: "", phase: "idle" })),
      answerExit: vi.fn(async () => {}),
      flushed: vi.fn(async () => {}),
      onExitState: vi.fn(() => () => {}),
    },
    launchState: {
      get: launchStateGet,
      setWorkbenchTarget: vi.fn(async () => ({})),
      setView: vi.fn(async () => ({})),
    },
    tasks: {
      list: tasksList,
    },
    themeSettings: {
      get: themeGet,
      set: vi.fn(async (theme: "light" | "dark") => theme),
    },
  } as unknown as CodexLikeApi;

  return {
    startupState,
    onStartupState,
    launchStateGet,
    tasksList,
    themeGet,
    emit(next: StartupState) {
      current = next;
      for (const listener of [...listeners]) {
        listener({ ...next });
      }
    },
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.getElementById("startup-screen-boot")?.remove();
  delete document.documentElement.dataset.theme;
  localStorage.clear();
});

describe("前端启动门控与启动加载页（ADR 0046）", () => {
  it("booting 期间展示极简启动加载页（无窗口控制按钮），不调用启动现场或任何业务 IPC", async () => {
    const harness = createStartupHarness({
      initialState: { phase: "booting" },
    });
    const renderApp = vi.fn(() =>
      createElement("div", { "data-testid": "app-root" })
    );

    render(createElement(StartupGate, { renderApp }));

    await waitFor(() => expect(harness.startupState).toHaveBeenCalledOnce());
    expect(harness.onStartupState).toHaveBeenCalledOnce();
    // 先订阅再查询，避免错过 ready 推送
    expect(harness.onStartupState.mock.invocationCallOrder[0]!).toBeLessThan(
      harness.startupState.mock.invocationCallOrder[0]!
    );

    const overlay = screen.getByTestId("startup-screen");
    expect(overlay.getAttribute("data-phase")).toBe("booting");
    expect(overlay.textContent?.trim()).toBe("CodexLike");
    expect(overlay.querySelector("svg")).not.toBeNull();
    expect(screen.queryByTestId("window-minimize")).toBeNull();
    expect(screen.queryByTestId("window-maximize")).toBeNull();
    expect(screen.queryByTestId("window-close")).toBeNull();

    expect(harness.launchStateGet).not.toHaveBeenCalled();
    expect(harness.tasksList).not.toHaveBeenCalled();
    expect(harness.themeGet).not.toHaveBeenCalled();
    expect(renderApp).not.toHaveBeenCalled();
  });

  it("收到 ready 推送后读取启动现场并挂载主界面，首屏就绪后淡出并彻底卸载加载层", async () => {
    vi.useFakeTimers();
    const harness = createStartupHarness({
      initialState: { phase: "booting" },
      launchState: {
        view: "settings",
        workbenchTarget: { kind: "task", taskId: "t-1" },
      },
    });
    let triggerInitialReady: (() => void) | null = null;
    const renderApp = vi.fn(
      ({
        initialView,
        initialTarget,
        onInitialReady,
      }: {
        initialView: string;
        initialTarget: unknown;
        onInitialReady: () => void;
      }) => {
        triggerInitialReady = onInitialReady;
        return createElement(
          "div",
          {
            "data-testid": "app-mounted",
            "data-view": initialView,
            "data-target": JSON.stringify(initialTarget),
          },
          "main"
        );
      }
    );

    render(createElement(StartupGate, { renderApp, fadeFallbackMs: 180 }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(renderApp).not.toHaveBeenCalled();

    await act(async () => {
      harness.emit({ phase: "ready" });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(harness.launchStateGet).toHaveBeenCalledOnce();
    expect(renderApp).toHaveBeenCalledOnce();
    const mounted = screen.getByTestId("app-mounted");
    expect(mounted.getAttribute("data-view")).toBe("settings");
    expect(mounted.getAttribute("data-target")).toBe(
      JSON.stringify({ kind: "task", taskId: "t-1" })
    );
    // 尚未收到首屏就绪信号前，加载层保持可见并拦截下层交互
    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("visible");
    expect(mounted.parentElement?.hasAttribute("inert")).toBe(true);

    // 触发首屏就绪信号 → 零延迟进入淡出态
    act(() => {
      triggerInitialReady?.();
    });
    expect(
      screen.getByTestId("startup-screen").getAttribute("data-overlay-state")
    ).toBe("fading");

    // 淡出完成后彻底卸载加载层节点，解除下层 inert
    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
    expect(mounted.parentElement?.hasAttribute("inert")).toBe(false);
  });

  it("查询即返回 ready（主进程先就绪或纯浏览器预览）时直接进入挂载与淡出卸载", async () => {
    vi.useFakeTimers();
    const harness = createStartupHarness({
      initialState: { phase: "ready" },
    });

    render(
      createElement(StartupGate, {
        fadeFallbackMs: 180,
        renderApp: ({ onInitialReady }) => {
          queueMicrotask(onInitialReady);
          return createElement("div", { "data-testid": "app-mounted" });
        },
      })
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(harness.launchStateGet).toHaveBeenCalledOnce();
    expect(screen.getByTestId("app-mounted")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByTestId("startup-screen")).toBeNull();
  });

  it("挂载后自动接管并移除入口 HTML 的静态首帧占位节点，避免重复节点", () => {
    createStartupHarness({ initialState: { phase: "booting" } });
    const staticBoot = document.createElement("div");
    staticBoot.id = "startup-screen-boot";
    staticBoot.setAttribute("data-testid", "startup-screen");
    document.body.appendChild(staticBoot);

    render(createElement(StartupGate));

    expect(document.getElementById("startup-screen-boot")).toBeNull();
    expect(screen.getAllByTestId("startup-screen")).toHaveLength(1);
  });
});

describe("入口文档 index.html 首帧静态启动加载页与同步主题注入", () => {
  const indexHtmlPath = join(import.meta.dirname, "..", "index.html");
  const html = readFileSync(indexHtmlPath, "utf8");

  function extractInlineScript(): string {
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match, "index.html 必须包含首帧内联脚本").not.toBeNull();
    return match![1] ?? "";
  }

  it("在模块脚本前内联静态启动加载页、双主题底色、整页拖动与减少动态效果降级", () => {
    const bootIdx = html.indexOf('id="startup-screen-boot"');
    const moduleIdx = html.indexOf('src="/src/main.tsx"');
    expect(bootIdx).toBeGreaterThan(-1);
    expect(moduleIdx).toBeGreaterThan(bootIdx);

    // 内联 SVG 图标、CodexLike 字标、无窗口控制按钮
    expect(html).toContain("<svg");
    expect(html).toContain("CodexLike");
    expect(html).not.toContain("window-minimize");
    expect(html).not.toContain("window-maximize");
    expect(html).not.toContain("window-close");

    // 双主题底色、整页拖动、减少动态效果偏好
    expect(html).toContain("#ffffff");
    expect(html).toContain("#1f1e1c");
    expect(html).toContain("-webkit-app-region: drag");
    expect(html).toContain("prefers-reduced-motion: reduce");
  });

  it("内联主题脚本优先采用主进程注入的 initialTheme（空 localStorage 下深色无闪白）", () => {
    const runScript = new Function(extractInlineScript());

    // 场景 1：空渲染缓存 + 主进程注入 dark → 首帧直接 dark
    localStorage.clear();
    window.codexlike = { initialTheme: "dark" } as unknown as CodexLikeApi;
    runScript();
    expect(document.documentElement.dataset.theme).toBe("dark");

    // 场景 2：旧 localStorage 为 dark，但主进程配置为 light → 主进程优先覆盖
    localStorage.setItem("codexlike.theme", "dark");
    window.codexlike = { initialTheme: "light" } as unknown as CodexLikeApi;
    runScript();
    expect(document.documentElement.dataset.theme).toBe("light");

    // 场景 3：主进程未配置（null）→ 回退 localStorage 镜像，最终默认 light
    localStorage.setItem("codexlike.theme", "dark");
    window.codexlike = { initialTheme: null } as unknown as CodexLikeApi;
    runScript();
    expect(document.documentElement.dataset.theme).toBe("dark");

    localStorage.clear();
    runScript();
    expect(document.documentElement.dataset.theme).toBe("light");
  });
});
