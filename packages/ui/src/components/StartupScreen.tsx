import { useEffect } from "react";
import type { StartupState } from "@codexlike/desktop/ipc";

/** 启动加载页淡出时长（ms；与 index.html 内联 CSS transition 保持一致，ADR 0046） */
export const STARTUP_FADE_DURATION_MS = 180;

export type StartupOverlayPhase = "visible" | "fading" | "hidden";

export interface StartupScreenProps {
  state: StartupState;
  overlayPhase: StartupOverlayPhase;
  onFadeComplete: () => void;
  /** 致命失败态点击「关闭应用」的回调 */
  onQuit?: () => void;
  /** 退出请求在途时禁用按钮避免重复点击 */
  quitting?: boolean;
  /** 淡出兜底超时（ms），避免隐藏窗口 / 减少动态效果 / jsdom 未触发 transitionend 时滞留 */
  fadeFallbackMs?: number;
}

/**
 * 窗口内全屏启动加载覆盖层（ADR 0046，GLOSSARY「启动加载页」）：
 * - 正常启动：极简无文案呈现（应用 >_ 图标 + CodexLike 字标 + 极细不确定加载条），
 *   整页可拖动且不渲染任何窗口控制按钮；
 * - 致命失败：原地切换为简洁错误态，展示可读错误原因与不可拖动的「关闭应用」按钮；
 * 加载壳样式由 index.html 内联 CSS 定义以保证首帧静态占位像素一致；
 * 仅在 React 挂载后出现的致命错误态使用 styles.css 语义色 token（ADR 0006）。
 */
export function StartupScreen(props: StartupScreenProps) {
  const {
    state,
    overlayPhase,
    onFadeComplete,
    onQuit,
    quitting = false,
    fadeFallbackMs,
  } = props;

  useEffect(() => {
    if (overlayPhase !== "fading") return;
    const timeout = setTimeout(
      onFadeComplete,
      fadeFallbackMs ?? STARTUP_FADE_DURATION_MS + 20
    );
    return () => clearTimeout(timeout);
  }, [overlayPhase, onFadeComplete, fadeFallbackMs]);

  if (overlayPhase === "hidden") return null;

  const isFailed = state.phase === "failed";

  return (
    <div
      data-testid="startup-screen"
      data-phase={state.phase}
      data-overlay-state={overlayPhase}
      role={isFailed ? "alert" : "status"}
      aria-label={isFailed ? "CodexLike 启动失败" : "CodexLike 正在启动"}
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
        {isFailed ? (
          <div className="startup-screen__error startup-screen-no-drag mt-5 flex max-w-[420px] flex-col items-center px-6 text-center">
            <div className="text-sm leading-[1.4] font-semibold text-danger-fg">
              启动失败
            </div>
            <p
              data-testid="startup-error-message"
              className="mt-2 text-[13px] leading-[1.6] break-words text-fg-muted select-text"
            >
              {state.error}
            </p>
            <button
              type="button"
              data-testid="startup-quit-button"
              className="mt-5 cursor-pointer rounded-lg border-0 bg-accent px-[18px] py-2 text-[13px] leading-[1.2] font-medium text-on-accent transition-colors enabled:hover:bg-accent-hover disabled:cursor-default disabled:opacity-60"
              disabled={quitting}
              onClick={onQuit}
            >
              关闭应用
            </button>
          </div>
        ) : (
          <div className="startup-screen__progress" aria-hidden="true">
            <div className="startup-screen__progress-bar" />
          </div>
        )}
      </div>
    </div>
  );
}
