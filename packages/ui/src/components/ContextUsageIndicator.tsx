import { useCallback, useEffect, useRef, useState } from "react";

import {
  classifyContextUsageLevel,
  type ContextUsageLevel,
  type ContextUsageSource,
} from "@codexlike/agent-core";

import { useStablePopover } from "../lib/use-stable-popover";

export interface ComposerContextUsage {
  /** 当前预计下一次模型请求的上下文 token 数（单一口径，ADR 0047） */
  tokens: number;
  /** 生效模型上下文窗口（tokens） */
  contextWindowTokens: number;
  /** 口径来源：真实输入校准或全量估算 */
  source: ContextUsageSource;
  /** 执行设置：是否开启自动压缩 */
  autoCompactEnabled: boolean;
  /** 执行设置：自动压缩触发水位（50-95 整数百分比） */
  thresholdPercent: number;
  /** 当前是否允许点击一键手动压缩 */
  canCompact: boolean;
  /** 禁用一键手动压缩时的中文原因（允许时为 null） */
  compactDisabledReason: string | null;
}

const TRIGGER_LEVEL_CLASS: Record<ContextUsageLevel, string> = {
  normal: "text-fg-muted hover:bg-hover hover:text-fg",
  approaching: "text-warn-fg hover:bg-warn-bg",
  high: "text-danger-fg hover:bg-danger-bg",
};

const BAR_LEVEL_CLASS: Record<ContextUsageLevel, string> = {
  normal: "bg-fg-muted",
  approaching: "bg-warn-fg",
  high: "bg-danger-fg",
};

/**
 * 工作台输入框工具栏的紧凑型上下文用量指示器（ADR 0047，GLOSSARY「上下文用量」）：
 * - 紧凑态展示环形进度 + 窗口占比百分比与视觉水位（正常 / 接近水位 / 高水位）；
 * - 悬停或点击展开 D 语言浮层，展示 `当前上下文用量 / 模型窗口 tokens（百分比）`、
 *   自动压缩开关与触发水位状态、以及「立即压缩上下文」操作按钮（空闲直触手动压缩，忙时禁用并说明原因）。
 * - 顶层渲染不访问 window / document，兼容无 window 静态渲染。
 */
export function ContextUsageIndicator(props: {
  usage: ComposerContextUsage;
  onCompact: () => void;
}) {
  const { usage, onCompact } = props;
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const open = pinnedOpen || hoverOpen;

  const { triggerRef, popoverRef, popoverStyle } = useStablePopover(open);

  const metrics = classifyContextUsageLevel(
    usage.tokens,
    usage.contextWindowTokens,
    usage.thresholdPercent
  );
  const clampedRatio = Math.max(0, Math.min(1, metrics.ratio));
  const ringRadius = 5;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - clampedRatio);

  const cancelHoverClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleHoverClose = useCallback(() => {
    cancelHoverClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setHoverOpen(false);
    }, 150);
  }, [cancelHoverClose]);

  const closeAll = useCallback(() => {
    cancelHoverClose();
    setHoverOpen(false);
    setPinnedOpen(false);
  }, [cancelHoverClose]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (
        target !== null &&
        (triggerRef.current?.contains(target) ||
          popoverRef.current?.contains(target))
      ) {
        return;
      }
      closeAll();
    }
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeAll();
        triggerRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, triggerRef, popoverRef, closeAll]);

  return (
    <div
      className="relative inline-flex shrink-0"
      onMouseEnter={() => {
        cancelHoverClose();
        setHoverOpen(true);
      }}
      onMouseLeave={scheduleHoverClose}
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid="composer-context-usage"
        data-level={metrics.level}
        data-percent={String(metrics.percent)}
        aria-label={`上下文用量 ${metrics.percent}%`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          cancelHoverClose();
          setPinnedOpen((prev) => {
            const next = !prev;
            if (!next) setHoverOpen(false);
            return next;
          });
        }}
        className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 font-mono text-xs transition-colors ${TRIGGER_LEVEL_CLASS[metrics.level]}`}
        title={`上下文用量：${metrics.tokens.toLocaleString()} / ${metrics.contextWindowTokens.toLocaleString()} tokens（${metrics.percent}%）`}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          aria-hidden="true"
          className="shrink-0 -rotate-90"
        >
          <circle
            cx="7"
            cy="7"
            r={ringRadius}
            stroke="currentColor"
            strokeOpacity="0.22"
            strokeWidth="1.6"
          />
          <circle
            cx="7"
            cy="7"
            r={ringRadius}
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeDasharray={ringCircumference}
            strokeDashoffset={ringOffset}
          />
        </svg>
        <span>{metrics.percent}%</span>
      </button>

      {open && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="上下文用量与压缩"
          data-testid="composer-context-usage-popover"
          style={popoverStyle}
          onMouseEnter={() => {
            cancelHoverClose();
            setHoverOpen(true);
          }}
          onMouseLeave={scheduleHoverClose}
          className="z-50 w-[264px] rounded-[10px] border border-line bg-surface p-3 text-xs text-fg shadow-popover"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-fg">上下文用量</span>
            <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[11px] text-fg-muted">
              {usage.source === "calibrated" ? "真实输入校准" : "全量估算"}
            </span>
          </div>

          <div
            data-testid="composer-context-usage-detail"
            className="mt-2 font-mono text-xs text-fg"
          >
            {metrics.tokens.toLocaleString()} /{" "}
            {metrics.contextWindowTokens.toLocaleString()} tokens（
            {metrics.percent}%）
          </div>

          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-muted">
            <div
              className={`h-full rounded-full transition-all ${BAR_LEVEL_CLASS[metrics.level]}`}
              style={{
                width: `${Math.min(100, Math.max(0, metrics.percent))}%`,
              }}
            />
          </div>

          <p
            data-testid="composer-context-usage-autocompact"
            className="mt-2 text-[11px] text-fg-muted"
          >
            {usage.autoCompactEnabled
              ? `自动压缩：已开启（${metrics.thresholdPercent}% 触发）`
              : `自动压缩：已关闭（${metrics.thresholdPercent}% 告警）`}
          </p>

          <div className="mt-3 flex flex-col gap-1.5 border-t border-line pt-2.5">
            <button
              type="button"
              data-testid="composer-compact-button"
              disabled={!usage.canCompact}
              onClick={() => {
                if (!usage.canCompact) return;
                closeAll();
                onCompact();
              }}
              className="w-full rounded-md bg-accent px-2.5 py-1.5 text-center text-xs font-medium text-on-accent hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-hover disabled:text-fg-subtle"
            >
              立即压缩上下文
            </button>
            {!usage.canCompact && usage.compactDisabledReason && (
              <p
                data-testid="composer-compact-disabled-reason"
                className="text-[11px] leading-relaxed text-fg-muted"
              >
                {usage.compactDisabledReason}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
