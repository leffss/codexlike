import { useEffect } from "react";
import type { StartupState } from "@codexlike/desktop/ipc";

/** 启动加载页淡出时长（ms；与 index.html 内联 CSS transition 保持一致，ADR 0046） */
export const STARTUP_FADE_DURATION_MS = 180;

export type StartupOverlayPhase = "visible" | "fading" | "hidden";

export interface StartupScreenProps {
  state: StartupState;
  overlayPhase: StartupOverlayPhase;
  onFadeComplete: () => void;
  /** 淡出兜底超时（ms），避免隐藏窗口 / 减少动态效果 / jsdom 未触发 transitionend 时滞留 */
  fadeFallbackMs?: number;
}

/**
 * 窗口内全屏启动加载覆盖层（ADR 0046，GLOSSARY「启动加载页」）：
 * 极简无文案呈现（应用 >_ 图标 + CodexLike 字标 + 极细不确定加载条），
 * 整页可拖动且不渲染任何窗口控制按钮；样式由 index.html 内联 CSS 统一定义，
 * 保证与脚本执行前的首帧静态占位节点像素一致。
 */
export function StartupScreen(props: StartupScreenProps) {
  const { state, overlayPhase, onFadeComplete, fadeFallbackMs } = props;

  useEffect(() => {
    if (overlayPhase !== "fading") return;
    const timeout = setTimeout(
      onFadeComplete,
      fadeFallbackMs ?? STARTUP_FADE_DURATION_MS + 20
    );
    return () => clearTimeout(timeout);
  }, [overlayPhase, onFadeComplete, fadeFallbackMs]);

  if (overlayPhase === "hidden") return null;

  return (
    <div
      data-testid="startup-screen"
      data-phase={state.phase}
      data-overlay-state={overlayPhase}
      role="status"
      aria-label="CodexLike 正在启动"
      className={`startup-screen${overlayPhase === "fading" ? " startup-screen--fading" : ""}`}
      onTransitionEnd={(event) => {
        if (
          overlayPhase === "fading" &&
          event.target === event.currentTarget &&
          event.propertyName === "opacity"
        ) {
          onFadeComplete();
        }
      }}
    >
      <div className="startup-screen__content">
        <svg
          className="startup-screen__icon"
          viewBox="0 0 256 256"
          width="56"
          height="56"
          aria-hidden="true"
        >
          <rect width="256" height="256" rx="56" fill="#0f172a" />
          <path
            d="M88 90L118 128L88 182"
            fill="none"
            stroke="#22d3ee"
            strokeWidth="17"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <line
            x1="140"
            y1="172"
            x2="176"
            y2="172"
            stroke="#34d399"
            strokeWidth="17"
            strokeLinecap="round"
          />
        </svg>
        <div className="startup-screen__wordmark">CodexLike</div>
        <div className="startup-screen__progress" aria-hidden="true">
          <div className="startup-screen__progress-bar" />
        </div>
      </div>
    </div>
  );
}
