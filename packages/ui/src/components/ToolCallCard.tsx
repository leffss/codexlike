import { useEffect, useState } from "react";

import {
  COLLAPSE_BODY_CLASS,
  COLLAPSE_ROW_PADDING,
  COLLAPSE_TITLE_BADGE_CLASS,
} from "../lib/collapse-card";
import { useCollapseState } from "../lib/collapse-memory";
import type { ToolCallSegment } from "../lib/task-view";
import { summarizeToolCall } from "../lib/tool-summary";
import { formatDurationCn } from "../lib/turn-view";
import { useTickingNow } from "../lib/use-ticking-now";

import { DisclosureArrow } from "./DisclosureArrow";
import { ToolDetailsBody } from "./ToolDetailsBody";

/**
 * 工具卡数据面（结构子类型）：主任务工具段（ToolCallSegment）与子代理
 * 内嵌工具调用（SubagentToolCall）共用同一张卡——字段取两者交集，主流
 * 特有的 seq/turnId/responseId 等流上下文字段不进接口（SubagentToolCall
 * 天然满足本形状，无需适配层）。
 */
export type ToolCallCardData = Pick<
  ToolCallSegment,
  | "id"
  | "taskId"
  | "toolName"
  | "arguments"
  | "output"
  | "snapshot"
  | "isError"
  | "running"
  | "startedAt"
  | "endedAt"
>;

/** 截图卡片的图片展示：展开时经主进程按 任务+调用 id 读取文件（dataURL） */
function ScreenshotView(props: { call: ToolCallCardData }) {
  const { call } = props;
  const [image, setImage] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setImage(null);
    setFailed(false);
    if (!call.isError) {
      window.codexlike.tasks
        .toolImage(call.taskId, call.id)
        .then((dataUrl) => {
          if (alive) {
            if (dataUrl === null) {
              setFailed(true);
            } else {
              setImage(dataUrl);
            }
          }
        })
        .catch(() => {
          if (alive) {
            setFailed(true);
          }
        });
    }
    return () => {
      alive = false;
    };
  }, [call.id, call.taskId, call.isError]);

  if (call.isError) {
    return null;
  }
  if (image !== null) {
    return (
      <img
        data-testid="tool-call-screenshot"
        src={image}
        alt={`截图 ${call.id}`}
        className="mt-2 max-h-96 w-full rounded border border-line object-contain"
      />
    );
  }
  return failed ? (
    <p className="mt-1 text-xs text-fg-subtle">
      截图文件已不存在（可能在其它数据目录）
    </p>
  ) : (
    <p className="mt-1 text-xs text-fg-subtle">截图加载中…</p>
  );
}

/**
 * 工具卡片（票 04 摘要增强、ADR 0015 逐段呈现）：折叠摘要行 = 类别词 +
 * 动作摘要 + 可见失败证据 + 耗时。运行中和完成后都默认收起，手动开合
 * 优先；展开时才挂载详情并分页读取快照。开合记忆不随状态变更覆盖。
 */
export function ToolCallCard(props: { call: ToolCallCardData }) {
  const { call } = props;
  const { open: expanded, toggle } = useCollapseState(`tool-${call.id}`, false);
  // 运行中耗时实时跳动（每秒）；定格值由 endedAt 计算，不依赖跳动源
  const liveNow = useTickingNow(
    call.running === true && call.startedAt !== undefined
  );

  const saveFailed = call.output.includes("操作已执行但详情保存失败");
  const failure = failureDetail(call.output);
  const statusLabel = call.running
    ? "运行中"
    : saveFailed
      ? "操作已执行 · 详情保存失败"
      : call.isError
        ? `失败：${failure}`
        : "完成";
  const statusClass = call.running
    ? "text-warn-fg"
    : call.isError
      ? "text-danger-fg"
      : "text-ok-fg";
  const durationMs =
    call.startedAt === undefined
      ? null
      : call.endedAt !== undefined
        ? call.endedAt - call.startedAt
        : call.running === true
          ? Math.max(0, liveNow - call.startedAt)
          : null; // 恢复的历史记录无 endedAt：耗时不可知，省略
  const duration =
    durationMs === null ? null : formatDurationCn(durationMs, true);

  return (
    <li
      data-testid="tool-call-card"
      data-tool-name={call.toolName}
      // D 设计语言：极轻暖灰底块（无边框），折叠摘要行内距放宽（9px 14px）
      className="max-w-full rounded-lg bg-surface-muted text-sm"
    >
      <button
        type="button"
        data-testid="tool-call-toggle"
        className={`flex w-full items-center gap-2 ${COLLAPSE_ROW_PADDING} text-left hover:bg-hover`}
        onClick={toggle}
        aria-expanded={expanded}
      >
        <DisclosureArrow open={expanded} />
        <span
          data-testid="tool-call-name"
          className={COLLAPSE_TITLE_BADGE_CLASS}
        >
          {call.toolName}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted">
          {summarizeToolCall(call.toolName, call.arguments)}
        </span>
        {/* 失败详情在状态位可查：悬停提示错误摘要（展开区有完整输出） */}
        <span
          data-testid="tool-call-status"
          className={`max-w-[45%] truncate text-xs ${statusClass}`}
          title={call.isError && call.output !== "" ? failure : undefined}
        >
          {statusLabel}
        </span>
        {/* 耗时：运行中实时跳动，完成定格（endedAt）；恢复的历史记录无打点则省略 */}
        {duration !== null && (
          <span
            data-testid="tool-call-duration"
            className="shrink-0 font-mono text-xs text-fg-subtle"
          >
            {duration}
          </span>
        )}
      </button>

      {expanded && (
        <div data-testid="tool-call-body" className={COLLAPSE_BODY_CLASS}>
          <ToolDetailsBody
            taskId={call.taskId}
            toolCallId={call.id}
            snapshot={call.snapshot}
            arguments={call.arguments}
            output={call.output}
            running={call.running}
            testIdPrefix="tool-call"
          />
          {call.toolName === "browser_screenshot" && !call.running && (
            <ScreenshotView call={call} />
          )}
        </div>
      )}
    </li>
  );
}

/** 失败悬停详情：单行化并截断 */
function truncateDetail(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > 200 ? `${single.slice(0, 200)}…` : single;
}

function failureDetail(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .filter(
      (line) =>
        /error|fail|exception|错误|失败|退出码|超时|中断/i.test(line) &&
        !line.includes("read_tool_result")
    );
  return truncateDetail(
    lines.length > 0 ? lines.slice(-3).join(" · ") : output
  );
}
