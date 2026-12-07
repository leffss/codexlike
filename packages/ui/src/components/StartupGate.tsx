import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { WorkbenchTarget } from "@codexlike/agent-core";
import type {
  LaunchState,
  LaunchView,
  StartupState,
} from "@codexlike/desktop/ipc";

import { App } from "../App";
import { StartupScreen, type StartupOverlayPhase } from "./StartupScreen";

/** index.html 首帧静态启动加载页节点 ID；React 挂载提交后同步接管并移除 */
export const STATIC_STARTUP_SCREEN_ID = "startup-screen-boot";

export interface StartupGateAppProps {
  initialView: LaunchView;
  initialTarget: WorkbenchTarget | null;
  onInitialReady: () => void;
}

export interface StartupGateProps {
  /** 主应用渲染工厂（默认渲染 <App />；测试可注入替身观察门控与首屏就绪契约） */
  renderApp?: (props: StartupGateAppProps) => ReactNode;
  /** 淡出兜底超时（ms） */
  fadeFallbackMs?: number;
}

/**
 * 前端启动门控外壳（ADR 0046）：
 * - `booting` 期间严禁发起启动现场查询或任何业务 IPC，全屏展示启动加载页；
 * - 经先订阅后查询握手拿到主进程 `ready` 后，拉取启动现场并在加载层之下挂载主界面；
 * - 收到主界面首屏就绪回调后零人为延迟淡出并彻底卸载加载层，交还焦点与交互。
 */
export function StartupGate(props: StartupGateProps) {
  const { renderApp, fadeFallbackMs } = props;
  const [bootState, setBootState] = useState<StartupState>({
    phase: "booting",
  });
  const [launchState, setLaunchState] = useState<LaunchState | null>(null);
  const [launchLoaded, setLaunchLoaded] = useState(false);
  const [overlayPhase, setOverlayPhase] =
    useState<StartupOverlayPhase>("visible");
  const [quitting, setQuitting] = useState(false);
  const initialReadyHandledRef = useRef(false);

  // React 提交首帧后、浏览器绘制前移除 index.html 的静态占位节点，
  // 保证全程单一 [data-testid="startup-screen"] 且无白帧闪断。
  useLayoutEffect(() => {
    document.getElementById(STATIC_STARTUP_SCREEN_ID)?.remove();
  }, []);

  useEffect(() => {
    let active = true;
    const apply = (next: StartupState) => {
      if (!active) return;
      setBootState((current) => {
        // 终态不可回退到 booting（防止晚到的初始查询覆盖已推送的终态）
        if (current.phase !== "booting" && next.phase === "booting") {
          return current;
        }
        return next;
      });
    };

    const application = window.codexlike.application;
    // 先订阅再查询：覆盖主进程先就绪与后就绪两种时序，无竞态。
    const unsubscribe = application.onStartupState(apply);
    void application.startupState().then(apply, () => {
      // 握手查询意外拒绝时不产生未处理 rejection，等待后续状态或窗口关闭
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (bootState.phase !== "ready") return;
    let active = true;
    // 启动现场（票03）：仅在主进程 ready 之后读取，避免未注册业务 IPC 竞态；
    // 读取失败按无现场渲染，不阻塞进入界面。
    window.codexlike.launchState.get().then(
      (state) => {
        if (!active) return;
        setLaunchState(state);
        setLaunchLoaded(true);
      },
      () => {
        if (!active) return;
        setLaunchState(null);
        setLaunchLoaded(true);
      }
    );
    return () => {
      active = false;
    };
  }, [bootState.phase]);

  const handleInitialReady = useCallback(() => {
    if (initialReadyHandledRef.current) return;
    initialReadyHandledRef.current = true;
    setOverlayPhase((current) => (current === "visible" ? "fading" : current));
  }, []);

  const handleFadeComplete = useCallback(() => {
    setOverlayPhase("hidden");
  }, []);

  const handleQuitOnFailure = useCallback(() => {
    if (quitting) return;
    setQuitting(true);
    void window.codexlike.application.quitOnStartupFailure().catch(() => {
      setQuitting(false);
    });
  }, [quitting]);

  const initialView: LaunchView =
    launchState?.view === "settings" ? "settings" : "workspace";
  const initialTarget: WorkbenchTarget | null =
    launchState?.workbenchTarget ?? null;
  const shouldMountApp = bootState.phase === "ready" && launchLoaded;
  const overlayBlocking = overlayPhase !== "hidden";

  return (
    <>
      {shouldMountApp ? (
        <div className="h-full" inert={overlayBlocking}>
          {renderApp ? (
            renderApp({
              initialView,
              initialTarget,
              onInitialReady: handleInitialReady,
            })
          ) : (
            <App
              initialView={initialView}
              initialTarget={initialTarget}
              onInitialReady={handleInitialReady}
            />
          )}
        </div>
      ) : null}
      <StartupScreen
        state={bootState}
        overlayPhase={overlayPhase}
        onFadeComplete={handleFadeComplete}
        onQuit={handleQuitOnFailure}
        quitting={quitting}
        fadeFallbackMs={fadeFallbackMs}
      />
    </>
  );
}
