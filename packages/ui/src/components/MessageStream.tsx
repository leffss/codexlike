import {
  latestProposedPlan,
  parseProposedPlanRanges,
  type StoredMessage,
} from "@codexlike/agent-core";
import {
  createContext,
  Fragment,
  useContext,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ReadingPosition,
  SavedQuestionDraft,
} from "@codexlike/agent-core";

import { useCollapseState } from "../lib/collapse-memory";
import { TASK_CONTENT_WIDTH_CLASS } from "../lib/content-width";
import {
  collectPlanSnapshots,
  isPlanSegment,
  parsePlanSteps,
} from "../lib/plan-view";
import { useScrollbarGutter } from "../lib/use-scrollbar-gutter";
import { useLocalDay } from "../lib/use-local-day";
import {
  ContentCommitContext,
  MarkdownContent,
  StreamingMarkdownContent,
} from "../lib/markdown";
import {
  anchorDecisionAfterContentChange,
  backToLatestVisible,
  followModeAfterScroll,
  INTENT_TTL_MS,
  keyVerticalIntent,
  readingSpotOnLeave,
  restoreReadingPlan,
  SCRIPTED_SCROLL_TTL_MS,
  touchVerticalIntent,
  wheelVerticalIntent,
  type FollowMode,
  type ScrollGeometry,
  type VerticalIntent,
} from "../lib/scroll-follow";
import type {
  AssistantSegment,
  MessageSegment,
  ThinkingSegment,
} from "../lib/task-view";
import { thinkingSummary } from "../lib/thinking-summary";
import {
  foldTerminalReads,
  foldTurnThinking,
  formatDurationCn,
  formatWorkDuration,
  groupConsecutiveTools,
  groupToolRounds,
  groupTurns,
  isHideableProcessItem,
  summarizeProcessItems,
  type ProcessSummary,
  type ToolSequenceItem,
  type TurnView,
} from "../lib/turn-view";
import { terminalNameIndex } from "../lib/terminal-read-view";
import { useTickingNow } from "../lib/use-ticking-now";
import {
  COLLAPSE_BODY_CLASS,
  COLLAPSE_CARD_CLASS,
  COLLAPSE_SUMMARY_CLASS,
} from "../lib/collapse-card";
import { AssistantActions } from "./AssistantActions";
import { BackToLatestButton } from "./BackToLatestButton";
import { GoalVerificationMarker } from "./GoalVerificationMarker";
import { TerminalReadMarker } from "./TerminalReadMarker";
import { DisclosureArrow } from "./DisclosureArrow";
import { InteractionHistory } from "./InteractionHistory";
import { SubagentStreamMarker } from "./SubagentStreamMarker";
import { TerminalStreamMarker } from "./TerminalStreamMarker";
import { ToolCallCard } from "./ToolCallCard";
import { ToolGroupView, ToolRoundGroupView } from "./ToolSequence";
import { UserMessageNavigator } from "./UserMessageNavigator";
import { PlanMarkerRow } from "./WorkPlanCard";

interface ProposedPlanSlice {
  kind: "text" | "plan";
  content: string;
  complete: boolean;
  last: boolean;
  index: number;
}

const ProposedPlanContext = createContext<{
  parts: Map<string, ProposedPlanSlice[]>;
  segmentId: string | null;
  planIndex?: number;
  onImplement?: (messageId: string) => void;
}>({ parts: new Map(), segmentId: null });

/** Slice visible Markdown at process boundaries while preserving code-fence context.
 * Fence lines carry syntax, not visible text, so keep a split directive whole.
 */
function markdownSlice(content: string, from: number, to: number): string {
  if (from >= to) return "";
  let fence: { marker: string; length: number; opener: string } | undefined;
  let offset = 0;
  let result = "";
  let started = false;
  for (const line of content.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const end = offset + line.length;
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r?\n$/, ""));
    const opens = !fence && match;
    const closes =
      fence &&
      match &&
      match[1]![0] === fence.marker &&
      match[1]!.length >= fence.length &&
      !match[2]!.trim();
    if (end > from && offset < to) {
      if (!started && fence) result += `${fence.opener}\n`;
      started = true;
      result +=
        opens || closes
          ? line
          : line.slice(
              Math.max(0, from - offset),
              Math.min(line.length, to - offset)
            );
    }
    if (opens)
      fence = {
        marker: match![1]![0]!,
        length: match![1]!.length,
        opener: line.replace(/\r?\n$/, ""),
      };
    else if (closes) fence = undefined;
    offset = end;
    if (offset >= to) break;
  }
  return result;
}

function ProposedPlanContent({ segment }: { segment: AssistantSegment }) {
  const action = useContext(ProposedPlanContext);
  if (segment.collaborationMode !== "plan")
    return (
      <StreamingMarkdownContent
        content={segment.content}
        streaming={segment.streaming === true}
      />
    );
  const parts = action.parts.get(segment.id) ?? [];
  return (
    <>
      {parts.map((part, index) =>
        part.kind === "text" ? (
          <StreamingMarkdownContent
            key={index}
            content={part.content}
            streaming={segment.streaming === true}
          />
        ) : (
          <section
            key={index}
            data-testid="proposed-plan"
            className="my-3 rounded-xl border border-line bg-surface px-4 py-3"
          >
            <div className="mb-2 text-xs font-medium text-fg-muted">
              {part.complete ? "拟议方案" : "正在拟定方案…"}
            </div>
            <StreamingMarkdownContent
              content={part.content}
              streaming={segment.streaming === true}
            />
            {part.last &&
              part.index === action.planIndex &&
              part.complete &&
              action.segmentId === segment.id &&
              action.onImplement && (
                <button
                  type="button"
                  data-testid="implement-plan"
                  className="mt-3 rounded-lg bg-accent px-3 py-1.5 text-sm text-white hover:opacity-90"
                  onClick={() => action.onImplement?.(segment.responseId!)}
                >
                  实施计划
                </button>
              )}
          </section>
        )
      )}
    </>
  );
}
/**
 * 中栏上部：消息流（GLOSSARY「消息流」「消息段」「轮次」「过程段」「跟随」）。
 * 渲染三层（ADR 0011 呈现分层、ADR 0015 逐段呈现）：单段视图按类型分派 →
 * 轮次聚合呈现（轮间距，不加 agent 名头/头像）→ 轮内消息段
 * 按事件原序平铺：过程段逐段自带工时，活动段默认展开、完成后自动收起
 * （聚合规则见 turn-view 纯函数，开合是渲染层内存态，见 collapse-memory）。
 *
 * 滚动跟随（票 03）：FOLLOWING/DETACHED 显式状态机（裁决计算见
 * lib/scroll-follow 纯函数模块）——贴近底部自动跟随最新内容，用户上翻
 * 立即脱离且不被流式输出拉回，提供「回到最新」入口，发送新消息强制回底；
 * 只有真实用户输入（滚轮/触摸/方向键/滚动条拖动）能改变跟随态。
 */
export function MessageStream(props: {
  items: MessageSegment[];
  canImplementPlan?: boolean;
  onImplementPlan?: (messageId: string) => void;
  /** 宿主执行态：最后一轮在执行期间视为运行中（操作栏不提前出现，工具间隙不闪断） */
  streaming?: boolean;
  /**
   * 当前运行的起始时刻（epoch ms，WorkspacePage 在进入执行态时记账）：
   * 底部「运行中」工时的数据来源；宿主执行态期间与 streaming 成对出现。
   */
  runStartedAt?: number | null;
  /** /compact 压缩进行中提示（不可重复触发期间显示在消息流底部） */
  compacting?: boolean;
  /** 回合内/跨轮自动压缩模型阶段进行中（ADR 0047：底部运行指示切换为「正在自动压缩上下文…」） */
  autoCompacting?: boolean;
  /**
   * 只看正文（ADR 0041 二期票 06）：开启后每轮过程段收成一行摘要，
   * 默认收起、展开恢复完整过程序列；失败卡/交互/错误/compact 摘要与
   * 最终正文始终可见。缺省（false）保持票 02/03/05 现行呈现。
   */
  finalTextOnly?: boolean;
  emptyHint?: ReactNode;
  /** 底部过程卡片条参与导航定位区域，使卡片显隐不改变导航的垂直中心。 */
  footer?: ReactNode;
  taskId?: string | null;
  loading?: boolean;
  readingPosition?: ReadingPosition | null;
  onReadingPosition?: (position: ReadingPosition) => void;
  questionDraft?: (requestId: string) => SavedQuestionDraft | undefined;
  /** 新建、加载与已有任务共用三档内容列，头部和输入区采用相同规则。 */
  contentWidthClass?: string;
  /** 真实滚动槽宽度供同列非滚动区域补偿，不能硬编码平台滚动条宽度。 */
  onScrollbarGutterChange?: (width: number) => void;
  /** 强制回底信号（票 03）：发送新 prompt 时递增，组件立即贴底并进入跟随 */
  followSignal?: number;
  /** 当前任务标题：最终正文「导出为 Markdown」的默认文件名来源 */
  taskTitle?: string | null;
  /** 子代理标记行点击（ADR 0020）：开右栏子代理 tab 并定位选中 */
  onOpenSubagent?: (subagentId: string) => void;
  /** 终端标记行点击（ADR 0033 票 06）：开右栏终端 tab 并直跳详情页 */
  onOpenTerminal?: (sessionId: string) => void;
  /** /status 报告块关闭（ADR 0031）：按段 id 从消息列表移除该报告 */
  onDismissStatus?: (id: string) => void;
}) {
  const proposalMessages: Pick<
    StoredMessage,
    "id" | "role" | "content" | "collaborationMode" | "aborted"
  >[] = [];
  const responseSegments = new Map<string, AssistantSegment[]>();
  for (const item of props.items) {
    if (
      item.kind === "user" ||
      item.kind === "error" ||
      item.kind === "compact-summary"
    )
      proposalMessages.push({
        id: item.id,
        role: item.kind,
        content: item.content,
      });
    if (item.kind !== "assistant") continue;
    const responseId = item.responseId ?? item.id;
    const segments = responseSegments.get(responseId) ?? [];
    segments.push(item);
    responseSegments.set(responseId, segments);
    const previous = proposalMessages.at(-1);
    if (previous?.id === responseId) {
      previous.content += item.content;
      previous.aborted =
        item.interrupted || item.streaming || !item.completedAt;
    } else
      proposalMessages.push({
        id: responseId,
        role: "assistant",
        content: item.content,
        collaborationMode: item.collaborationMode,
        aborted: item.interrupted || item.streaming || !item.completedAt,
      });
  }
  const proposal =
    props.canImplementPlan &&
    !props.streaming &&
    !props.loading &&
    !props.compacting
      ? latestProposedPlan(proposalMessages)
      : null;
  const proposalParts = new Map<string, ProposedPlanSlice[]>();
  let proposalSegmentId: string | null = null;
  let proposalIndex: number | undefined;
  for (const message of proposalMessages) {
    if (message.role !== "assistant" || message.collaborationMode !== "plan")
      continue;
    const parts = parseProposedPlanRanges(message.content);
    const lastPlanIndex = parts.map((part) => part.kind).lastIndexOf("plan");
    let offset = 0;
    const segments = responseSegments.get(message.id) ?? [];
    for (const segment of segments) {
      const end = offset + segment.content.length;
      const slices: ProposedPlanSlice[] = [];
      for (const [index, part] of parts.entries()) {
        // Delimiters belong to the block too: a split closing marker can finish
        // a plan in a segment without adding any visible plan content.
        if (
          part.start > end ||
          part.end < offset ||
          (part.start === end && end !== message.content.length) ||
          (part.end === offset && part.start !== part.end)
        )
          continue;
        const from = Math.max(0, offset - part.start);
        const to = Math.min(part.content.length, end - part.start);
        const last = end >= part.end;
        slices.push({
          kind: part.kind,
          content: markdownSlice(part.content, from, to),
          complete: part.complete,
          last,
          index,
        });
        if (
          proposal?.messageId === message.id &&
          index === lastPlanIndex &&
          last
        ) {
          proposalSegmentId = segment.id;
          proposalIndex = index;
        }
      }
      proposalParts.set(segment.id, slices);
      offset = end;
    }
  }
  const now = useLocalDay();
  const contentWidthClass = props.contentWidthClass ?? TASK_CONTENT_WIDTH_CLASS;
  const container = useRef<HTMLDivElement>(null);
  useScrollbarGutter(container, props.onScrollbarGutterChange);
  const restored = useRef<string | null | undefined>(undefined);
  const followRef = useRef<FollowMode>("following");
  // 跟随态的渲染镜像（驱动「回到最新」入口可见性，ref 不触发渲染）：
  // 直接保存 FollowMode 本身，可见性裁决无需从 boolean 反向转回
  const [mode, setMode] = useState<FollowMode>("following");
  const pendingIntent = useRef<{ intent: VerticalIntent; at: number } | null>(
    null
  );
  const scriptedScroll = useRef<{ top: number; at: number } | null>(null);
  const lastTouchY = useRef<number | null>(null);

  function geometryOf(element: HTMLElement): ScrollGeometry {
    return {
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    };
  }

  /** 贴底用直接 scrollTop 赋值（非 smooth，流式期间不抖动），并登记回执 */
  const snapToBottom = useCallback((element: HTMLElement) => {
    const top = element.scrollHeight - element.clientHeight;
    scriptedScroll.current = { top, at: performance.now() };
    element.scrollTop = top;
  }, []);

  const commitMode = useCallback((next: FollowMode) => {
    if (followRef.current === next) return;
    followRef.current = next;
    setMode(next);
  }, []);

  /** TTL 内最近登记的用户纵向意图；过期视为无登记 */
  const recentIntent = useCallback((): VerticalIntent | undefined => {
    const pending = pendingIntent.current;
    if (pending === null) return undefined;
    if (performance.now() - pending.at > INTENT_TTL_MS) {
      pendingIntent.current = null;
      return undefined;
    }
    return pending.intent;
  }, []);

  const followContentCommit = useCallback(() => {
    if (props.loading || restored.current !== props.taskId) return;
    const element = container.current;
    if (
      !element ||
      anchorDecisionAfterContentChange(followRef.current) !== "snap"
    )
      return;
    if (recentIntent() === "up") {
      commitMode("detached");
      return;
    }
    snapToBottom(element);
  }, [props.loading, props.taskId, recentIntent, commitMode, snapToBottom]);

  // 任务打开/切换：恢复阅读位置并建立初始跟随态（贴底记忆 → 定位当前
  // 最新并跟随；否则恢复像素位置按当前高度夹紧；无记忆 → 定位最新）。
  useLayoutEffect(() => {
    if (props.loading) {
      // 同一任务被重新打开也会暂清历史，不能把这次归零当作用户阅读位置。
      restored.current = undefined;
      return;
    }
    if (!container.current || restored.current === props.taskId) return;
    const element = container.current;
    const plan = restoreReadingPlan({
      saved: props.readingPosition
        ? {
            scrollTop: props.readingPosition.scrollTop,
            atBottom: props.readingPosition.atBottom,
          }
        : null,
      geometry: geometryOf(element),
    });
    scriptedScroll.current = { top: plan.scrollTop, at: performance.now() };
    element.scrollTop = plan.scrollTop;
    commitMode(plan.mode);
    restored.current = props.taskId;
  }, [
    props.taskId,
    props.loading,
    props.items,
    props.readingPosition,
    commitMode,
  ]);

  // 内容变化（流式增量 / 工具卡更新 / 折叠变化 / 压缩指示）：跟随贴底、
  // 脱离保持阅读位置（不夺滚动权）。
  useLayoutEffect(() => {
    if (restored.current !== props.taskId) return;
    const element = container.current;
    if (!element) return;
    if (anchorDecisionAfterContentChange(followRef.current) !== "snap") return;
    // 竞争对账：贴底 effect 执行前，最近用户向上意图同帧让位——
    // 上翻瞬间恰逢流式内容 commit 时用户的滚动意图优先（spec 用户故事 8）。
    if (recentIntent() === "up") {
      commitMode("detached");
      return;
    }
    snapToBottom(element);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- taskId 只作恢复完成 guard：任务切换的滚动由上方恢复 effect 单点负责，补全后切换当帧会叠加 snapToBottom 覆盖恢复的阅读位置
  }, [props.items, props.compacting]);

  // 发送新 prompt：强制回底并进入跟随（spec 用户故事 6）。挂载时执行一次
  // 等价初始贴底，随后被任务恢复计算覆盖，不改变恢复语义。
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    commitMode("following");
    snapToBottom(element);
  }, [props.followSignal, commitMode, snapToBottom]);

  function registerIntent(intent: VerticalIntent) {
    if (intent !== "neutral")
      pendingIntent.current = { intent, at: performance.now() };
  }

  function saveReadingPosition(geometry: ScrollGeometry) {
    if (!props.loading && restored.current === props.taskId && props.taskId)
      props.onReadingPosition?.(
        readingSpotOnLeave({ mode: followRef.current, geometry })
      );
  }

  function jumpToUserMessage(turnId: string) {
    const element = container.current;
    const turn = element?.querySelector(
      `[data-turn-id="${CSS.escape(turnId)}"]`
    );
    if (!element || !turn) return;
    const { scrollTop, scrollHeight, clientHeight } = geometryOf(element);
    const maxTop = scrollHeight - clientHeight;
    if (maxTop <= 0) return;

    const viewport = element.getBoundingClientRect();
    const inset = Number.parseFloat(getComputedStyle(element).paddingTop);
    const target = scrollTop + turn.getBoundingClientRect().top - viewport.top;
    const top = Math.min(maxTop, Math.max(0, target - inset));
    pendingIntent.current = null;
    commitMode("detached");
    scriptedScroll.current = { top, at: performance.now() };
    element.scrollTop = top;
    if (element.scrollTop === scrollTop)
      saveReadingPosition(geometryOf(element));
  }

  // 轮次聚合（票 04）：宿主执行态补上工具间隙无 running 段的缺口——
  // 最后一轮在宿主仍执行期间保持运行态，操作栏不提前出现
  const turns = groupTurns(props.items, {
    lastTurnRunning: props.streaming === true,
  });

  // 终端会话名索引（ADR 0033 read 锚点）：read 锚点行按 sessionId 显示
  // 会话名，源取全部终端段的 name（= record.name 稳定标识）；无对应段
  // （跨任务回看旧锚点）由锚点行组件回退 sessionId 呈现。
  // memo：组件经 useTickingNow 每秒重渲染，O(items) 派生不随 tick 重跑
  const terminalNames = useMemo(
    () => terminalNameIndex(props.items),
    [props.items]
  );

  // 工作计划（ADR 0016）：计划段序号（流内标记行「计划更新 N」的 N，
  // 跨轮累计），一次遍历供各轮标记行共用
  const planIndexById = new Map(
    collectPlanSnapshots(props.items).map((snapshot, index) => [
      snapshot.segmentId,
      index,
    ])
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="relative min-h-0 flex-1">
        <div
          ref={container}
          onWheelCapture={(event) =>
            registerIntent(wheelVerticalIntent(event.deltaY))
          }
          onTouchStart={(event) => {
            lastTouchY.current = event.touches[0]?.clientY ?? null;
          }}
          onTouchMove={(event) => {
            const y = event.touches[0]?.clientY;
            if (y === undefined || lastTouchY.current === null) {
              lastTouchY.current = y ?? null;
              return;
            }
            registerIntent(touchVerticalIntent(lastTouchY.current, y));
            lastTouchY.current = y;
          }}
          onKeyDownCapture={(event) => {
            const target = event.target as HTMLElement | null;
            const editable =
              target !== null &&
              (target.tagName === "TEXTAREA" ||
                target.tagName === "INPUT" ||
                target.isContentEditable);
            registerIntent(
              keyVerticalIntent({
                key: event.key,
                shiftKey: event.shiftKey,
                editable,
              })
            );
          }}
          onScroll={(event) => {
            const element = event.currentTarget;
            const geometry = geometryOf(element);
            // 程序化贴底的回执（值匹配 + 短有效期）：只记账，不动状态机，
            // 程序化贴底与布局测高产生的滚动不改变跟随态（spec 用户故事 7）。
            const scripted = scriptedScroll.current;
            const isScripted =
              scripted !== null &&
              performance.now() - scripted.at <= SCRIPTED_SCROLL_TTL_MS &&
              Math.abs(element.scrollTop - scripted.top) <= 1;
            if (isScripted) {
              scriptedScroll.current = null;
            } else {
              const next = followModeAfterScroll({
                mode: followRef.current,
                cause: "user-input",
                intent: recentIntent(),
                geometry,
              });
              pendingIntent.current = null; // 意图已被本次 scroll 消费
              commitMode(next);
            }
            // 阅读位置记忆（含「离开时是否贴底」）与跟随互不影响
            saveReadingPosition(geometry);
          }}
          // overflow-x-hidden：宽内容（表格 / 代码块）由各自容器内聚横向滚动，
          // 滚动容器自身不出现横向溢出（spec 用户故事 34）。
          // 稳定预留纵向滚动槽；同列头部和输入区消费实测槽宽保持左右缘一致。
          // 左缘同步补一份槽宽（2026-11-26 用户反馈「正文左右离卡片边框不一样」）：
          // 滚动槽恒占右缘 8px，右侧留白 = px-4 + 槽、左侧只有 px-4，正文块会
          // 左偏——左缘按「1rem + 槽」留白，两侧可视留白相等、正文在卡内居中。
          className="h-full overflow-x-hidden overflow-y-auto bg-canvas px-4 py-5"
          // 禁用原生 scroll anchoring：跟随/恢复由状态机自管，
          // 原生锚点会覆盖恢复值（票 03）
          style={{
            overflowAnchor: "none",
            scrollbarGutter: "stable",
            paddingLeft: "calc(1rem + var(--task-scrollbar-gutter, 0px))",
          }}
          data-testid="message-stream"
        >
          {/* min-h-full 弹性列：空流态（新任务发送瞬间尚无用户段）也能把
            运行指示压到可视区左下角；有消息时紧跟在消息列表之后 */}
          <div className="flex min-h-full flex-col">
            {/* 工作计划进度折叠卡已迁往 WorkspacePage 中列（ADR 0019）：
              挂消息流与输入区之间，本组件只留流内极简标记行 */}
            {props.items.length === 0 && props.compacting !== true ? (
              <div
                data-testid="message-empty"
                className={`${contentWidthClass} flex flex-1 flex-col items-center justify-center gap-3 text-fg-subtle`}
              >
                <p className="text-sm">消息流为空</p>
                {props.emptyHint}
              </div>
            ) : (
              <ol
                data-testid="message-list"
                className={`${contentWidthClass} flex flex-col gap-6`}
              >
                <ProposedPlanContext.Provider
                  value={{
                    parts: proposalParts,
                    segmentId: proposalSegmentId,
                    planIndex: proposalIndex,
                    onImplement: props.onImplementPlan,
                  }}
                >
                  <ContentCommitContext.Provider
                    key={props.taskId}
                    value={followContentCommit}
                  >
                    {turns.map((turn) => (
                      <TurnGroupItem
                        key={turn.turnId}
                        turn={turn}
                        now={now}
                        finalTextOnly={props.finalTextOnly === true}
                        questionDraft={props.questionDraft}
                        taskTitle={props.taskTitle}
                        planIndexById={planIndexById}
                        terminalNames={terminalNames}
                        onOpenSubagent={props.onOpenSubagent}
                        onOpenTerminal={props.onOpenTerminal}
                        onDismissStatus={props.onDismissStatus}
                      />
                    ))}
                  </ContentCommitContext.Provider>
                </ProposedPlanContext.Provider>
                {props.compacting === true && (
                  <li
                    data-testid="compacting-indicator"
                    className="flex items-center gap-2 rounded-lg bg-info-bg px-3 py-2 text-xs text-info-fg"
                  >
                    <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-info-fg" />
                    正在压缩上下文为检查点摘要…（期间发送的消息将加入队列）
                  </li>
                )}
              </ol>
            )}
            {/* 运行指示（消息流最底部左下角）：输入已发出即显示，模型尚无输出
              的间隙也持续可见；与正文列同宽对齐，工时实时跳动；与上一条
              消息的间距对齐正文与复制按钮行（AssistantActions mt-2）。
              /compact 压缩期间由 compacting-indicator 表达进行中，不重复显示 */}
            {props.streaming === true && props.compacting !== true && (
              <div
                data-testid="running-indicator"
                data-phase={
                  props.autoCompacting === true ? "auto-compacting" : "running"
                }
                className={`${contentWidthClass} mt-2 flex items-center gap-2 text-xs text-fg-muted`}
              >
                <span
                  className="generating-spinner shrink-0"
                  aria-hidden="true"
                />
                <span data-testid="running-label">
                  {props.autoCompacting === true
                    ? "正在自动压缩上下文…"
                    : "运行中"}
                </span>
                <RunningElapsed startedAt={props.runStartedAt} />
              </div>
            )}
          </div>
        </div>
        {/* 「回到最新」入口：脱离跟随且有消息时可见；点击回底并恢复跟随 */}
        {backToLatestVisible(mode, props.items.length) && (
          <BackToLatestButton
            testId="back-to-latest"
            running={props.streaming === true}
            onClick={() => {
              const element = container.current;
              if (!element) return;
              commitMode("following");
              snapToBottom(element);
            }}
          />
        )}
      </div>
      {props.footer}
      {!props.loading && (
        <UserMessageNavigator
          messages={turns.flatMap(({ user }) => (user ? [user] : []))}
          onJump={jumpToUserMessage}
        />
      )}
    </div>
  );
}

/** 计时只更新数字叶节点，不驱动消息树每秒重走。 */
function RunningElapsed(props: { startedAt?: number | null }) {
  const now = useTickingNow(props.startedAt != null);
  if (props.startedAt == null) return null;
  return (
    <span data-testid="running-elapsed" className="font-mono text-fg-subtle">
      {formatWorkDuration(Math.max(0, now - props.startedAt))}
    </span>
  );
}

/**
 * 轮次分组呈现单位（GLOSSARY「轮次」）：轮间距（pt-4 + 外层 gap-4），
 * 不加 agent 名头/头像（票 04）；轮内依次为用户消息段与全部消息段
 * （过程段逐段平铺，ADR 0015）。
 */
function TurnGroupItem(props: {
  turn: TurnView;
  now: Date;
  /** 只看正文（ADR 0041 二期票 06）：过程段收成一行摘要 */
  finalTextOnly?: boolean;
  questionDraft?: (requestId: string) => SavedQuestionDraft | undefined;
  taskTitle?: string | null;
  /** 计划段序号（跨轮累计，流内标记行「计划更新 N」用，ADR 0016） */
  planIndexById?: Map<string, number>;
  /** 终端会话名索引（ADR 0033 read 锚点）：sessionId → record.name */
  terminalNames?: Map<string, string>;
  /** 子代理标记行点击（ADR 0020）：开右栏子代理 tab 并定位 */
  onOpenSubagent?: (subagentId: string) => void;
  /** 终端标记行点击（ADR 0033 票 06）：开右栏终端 tab 并直跳详情页 */
  onOpenTerminal?: (sessionId: string) => void;
  /** /status 报告块关闭（ADR 0031）：透传至 SegmentView → MessageBubble */
  onDismissStatus?: (id: string) => void;
}) {
  const { turn } = props;
  const failed = turn.segments.some((segment) => segment.kind === "error");
  // 呈现管线（票 02/03 + 二期票 05）：同类相邻 → read 锚点 → 按轮成组 →
  // 思考聚合。思考聚合放最后：工具成组时思考段仍是 passthrough 边界，
  // 锚点只收拢已定型的呈现项，不改变工具分组结果。
  const sequence = foldTurnThinking(
    groupToolRounds(
      foldTerminalReads(groupConsecutiveTools(turn.segments)),
      turn.segments
    )
  );
  // 只看正文（ADR 0041 二期票 06）：摘要只统计被收起的过程段；
  // 开合按呈现轮次记忆，流式更新不会把用户展开的摘要收回。
  const summary =
    props.finalTextOnly === true
      ? summarizeProcessItems(sequence, turn.finalAssistantId)
      : null;
  const { open: summaryOpen, toggle: toggleSummary } = useCollapseState(
    `process-summary-${turn.turnId}`,
    false
  );
  return (
    <li
      data-testid="message-turn"
      data-turn-id={turn.turnId}
      // 轮间距（D 设计语言五变体最大档）：24px 全由外层 message-list 的
      // gap-6 提供，轮内不再叠加顶部留白，段间距节奏单一可预期
    >
      <ol className="flex flex-col gap-[14px]">
        {turn.user !== null && (
          <SegmentView
            key={turn.user.id}
            segment={turn.user}
            questionDraft={props.questionDraft}
          />
        )}
        {sequence.map((item, index) => {
          const key =
            item.kind === "group" || item.kind === "round-group"
              ? `group-${item.segments[0]?.id}`
              : item.kind === "terminal-read"
                ? `terminal-read-${item.sessionId}`
                : item.kind === "thinking-fold"
                  ? `thinking-fold-${item.turnId}`
                  : `single-${item.segment.id}`;
          const hidden =
            summary !== null &&
            !summaryOpen &&
            isHideableProcessItem(item, turn.finalAssistantId);
          return (
            <Fragment key={key}>
              {summary !== null && index === summary.firstIndex && (
                <ProcessSummaryRow
                  summary={summary}
                  open={summaryOpen}
                  onToggle={toggleSummary}
                />
              )}
              {!hidden && (
                <ToolSequenceView
                  item={item}
                  showActions={
                    !turn.running &&
                    (item.kind === "single" || item.kind === "passthrough") &&
                    item.segment.id === turn.finalAssistantId
                  }
                  processAssistant={
                    item.kind === "passthrough" &&
                    item.segment.kind === "assistant" &&
                    item.segment.id !== turn.finalAssistantId
                  }
                  now={props.now}
                  failed={failed}
                  questionDraft={props.questionDraft}
                  taskTitle={props.taskTitle}
                  planIndexById={props.planIndexById}
                  terminalNames={props.terminalNames}
                  onOpenSubagent={props.onOpenSubagent}
                  onOpenTerminal={props.onOpenTerminal}
                  onDismissStatus={props.onDismissStatus}
                />
              )}
            </Fragment>
          );
        })}
      </ol>
    </li>
  );
}

/**
 * 呈现序列的形态分派（spec 用户故事 29）：passthrough / single / 旧同类组 /
 * 工具轮组 / terminal-read / thinking-fold 分派，自身不挂 Hook——提前 return
 * 之后调用 hook 违反 Rules of Hooks，折叠开合由固定子组件承载。
 */
function ToolSequenceView(props: {
  item: ToolSequenceItem;
  showActions?: boolean;
  processAssistant?: boolean;
  now?: Date;
  failed?: boolean;
  questionDraft?: (requestId: string) => SavedQuestionDraft | undefined;
  taskTitle?: string | null;
  /** 计划段序号（跨轮累计，流内标记行「计划更新 N」用，ADR 0016） */
  planIndexById?: Map<string, number>;
  /** 终端会话名索引（ADR 0033 read 锚点）：sessionId → record.name */
  terminalNames?: Map<string, string>;
  /** 子代理标记行点击（ADR 0020）：开右栏子代理 tab 并定位 */
  onOpenSubagent?: (subagentId: string) => void;
  /** 终端标记行点击（ADR 0033 票 06）：开右栏终端 tab 并直跳详情页 */
  onOpenTerminal?: (sessionId: string) => void;
  /** /status 报告块关闭（ADR 0031）：透传至 SegmentView → MessageBubble */
  onDismissStatus?: (id: string) => void;
}) {
  const { item } = props;
  if (item.kind === "passthrough") {
    return (
      <SegmentView
        segment={item.segment}
        showActions={props.showActions}
        processAssistant={props.processAssistant}
        now={props.now}
        failed={props.failed}
        questionDraft={props.questionDraft}
        taskTitle={props.taskTitle}
        onOpenSubagent={props.onOpenSubagent}
        onOpenTerminal={props.onOpenTerminal}
        onDismissStatus={props.onDismissStatus}
      />
    );
  }
  if (item.kind === "terminal-read") {
    // terminal_read 轮内锚点（ADR 0033「消息流 read 锚点」）：历次读取
    // 收敛为单行可展开锚点行，右栏跳转与终端标记行同款接线
    return (
      <TerminalReadMarker
        item={item}
        sessionName={props.terminalNames?.get(item.sessionId)}
        onOpen={props.onOpenTerminal}
      />
    );
  }
  if (item.kind === "thinking-fold") {
    return <ThinkingFoldBlock item={item} />;
  }
  if (item.kind === "single") {
    // 工作计划更新（ADR 0016）：流内只留极简标记行（当前状态看顶部常驻条），
    // 不渲染通用工具卡——全量参数 JSON 对用户没有阅读价值
    if (isPlanSegment(item.segment)) {
      return (
        <PlanMarkerRow
          snapshot={{
            segmentId: item.segment.id,
            call: item.segment,
            steps: parsePlanSteps(item.segment.arguments),
          }}
          index={props.planIndexById?.get(item.segment.id) ?? 0}
        />
      );
    }
    return <ToolCallCard call={item.segment} />;
  }
  if (item.kind === "round-group") return <ToolRoundGroupView item={item} />;
  return <ToolGroupView item={item} />;
}

/** 单段视图分派（渲染第一层）：按消息段类型选择呈现组件，每段一个 li */
function SegmentView(props: {
  segment: MessageSegment;
  showActions?: boolean;
  /** 正文段是过程段（非轮内最终正文）：以折叠卡呈现（ADR 0015） */
  processAssistant?: boolean;
  now?: Date;
  failed?: boolean;
  questionDraft?: (requestId: string) => SavedQuestionDraft | undefined;
  taskTitle?: string | null;
  /** 子代理标记行点击（ADR 0020）：开右栏子代理 tab 并定位 */
  onOpenSubagent?: (subagentId: string) => void;
  /** 终端标记行点击（ADR 0033 票 06）：开右栏终端 tab 并直跳详情页 */
  onOpenTerminal?: (sessionId: string) => void;
  /** /status 报告块关闭（ADR 0031）：透传至 MessageBubble */
  onDismissStatus?: (id: string) => void;
}) {
  const { segment } = props;
  const proposal = useContext(ProposedPlanContext);
  const planParts =
    segment.kind === "assistant" && segment.collaborationMode === "plan"
      ? proposal.parts.get(segment.id)
      : undefined;
  if (planParts?.length === 0) return null;
  if (segment.kind === "tool-call") {
    return <ToolCallCard call={segment} />;
  }
  if (segment.kind === "interaction") {
    return (
      <InteractionHistory
        record={segment.interaction}
        draft={props.questionDraft?.(segment.id)}
      />
    );
  }
  if (segment.kind === "subagent") {
    // 子代理正文迁右栏（ADR 0020）：流内只留单行标记，点击开右栏定位
    return (
      <SubagentStreamMarker subagent={segment} onOpen={props.onOpenSubagent} />
    );
  }
  if (segment.kind === "terminal") {
    // 终端会话段（ADR 0033 票 06）：正文在右栏详情页，流内单行标记，
    // 点击直跳 rail 终端 tab 详情页（幂等守卫照 SubagentFocus seq 模式）
    return (
      <TerminalStreamMarker session={segment} onOpen={props.onOpenTerminal} />
    );
  }
  if (segment.kind === "goal-verification") {
    // 完成判定标记行（ADR 0035）：流内单行标记「第 N 次迭代 · 验证中 / 已完成 /
    // 未完成 / 判定不可用」——验证中的占位与结论是同一行
    return <GoalVerificationMarker segment={segment} />;
  }
  if (segment.kind === "compact-checkpoint") {
    return <CompactCheckpointBlock segment={segment} />;
  }
  if (segment.kind === "thinking") {
    return <ThinkingBlock segment={segment} />;
  }
  if (
    segment.kind === "assistant" &&
    props.processAssistant === true &&
    !(
      segment.collaborationMode === "plan" &&
      proposal.parts.get(segment.id)?.some((part) => part.kind === "plan")
    )
  ) {
    return (
      <ProcessTextBlock
        segment={
          planParts
            ? {
                ...segment,
                content: planParts.map((part) => part.content).join(""),
              }
            : segment
        }
      />
    );
  }
  return (
    <MessageBubble
      segment={segment}
      showActions={props.showActions}
      now={props.now}
      failed={props.failed}
      taskTitle={props.taskTitle}
      onDismissStatus={props.onDismissStatus}
    />
  );
}

/**
 * 思考段（GLOSSARY「思考档位」）：消息流时序序列中的独立成员——
 * 流式进行中默认展开实时可见，思考结束自动收起，收起后的卡片
 * 以一行摘要回看（thinkingSummary 纯函数）；与正文段分离。
 *
 * 受控 <details open>：关闭时卸载详情，展开才挂载完整内容；
 * onToggle 只在事件事实与渲染值不一致时写记忆——
 * React 写 open 属性也会触发 toggle 事件，若不区分会把「流式默认展开」
 * 误记为手动展开，导致思考结束时不能自动收起。
 */
function ThinkingBlock(props: { segment: ThinkingSegment }) {
  const { segment } = props;
  const streaming = segment.streaming === true;
  const { open, setOpen } = useCollapseState(segment.id, streaming);
  // 思考耗时：流式中实时跳动，收敛后以 endedAt 定格；缺时间数据则不显示
  const liveNow = useTickingNow(streaming && segment.at !== undefined);
  const thinkingMs =
    segment.at === undefined
      ? null
      : streaming
        ? Math.max(0, liveNow - segment.at)
        : segment.endedAt !== undefined
          ? segment.endedAt - segment.at
          : null;
  const summary = thinkingSummary(segment.content);
  return (
    <li>
      <details
        data-testid="thinking-block"
        open={open}
        onToggle={(event) => {
          if (event.currentTarget.open !== open) {
            setOpen(event.currentTarget.open);
          }
        }}
        // 折叠卡外形/内距契约见 lib/collapse-card
        className={COLLAPSE_CARD_CLASS}
      >
        <summary
          data-testid="thinking-toggle"
          className={COLLAPSE_SUMMARY_CLASS}
        >
          <DisclosureArrow open={open} />
          {/* 运行提示统一收敛到消息流底部运行行：正文（含思考卡）不再内联转圈，
              思考进行中靠「思考中」文案与橙色工时跳动表达 */}
          <span
            data-testid="thinking-summary"
            className="min-w-0 flex-1 truncate"
          >
            {streaming ? "思考中" : "已思考"}
            {summary !== "" && ` · ${summary}`}
          </span>
          {thinkingMs !== null && (
            <span
              data-testid="thinking-duration"
              className={`shrink-0 font-mono ${streaming ? "text-warn-fg" : "text-fg-subtle"}`}
            >
              {formatDurationCn(thinkingMs)}
            </span>
          )}
        </summary>
        {open && (
          <div
            data-testid="thinking-content"
            className={`${COLLAPSE_BODY_CLASS} whitespace-pre-wrap text-fg`}
          >
            {segment.content}
          </div>
        )}
      </details>
    </li>
  );
}

/**
 * 思考聚合锚点（ADR 0041 二期票 05）：同轮 ≥2 张已完成思考卡收成一行
 * 「思考 × N · 共 X 秒」，位置在首张已完成思考卡处；展开后按原时序渲染
 * 原思考卡（各自仍可开合，保留详情按需挂载）。组头是原生 button，键盘
 * 可聚焦/触发；开合按呈现轮次记忆（thinking-fold-${turnId}），流式更新
 * 不会把用户手动展开的锚点收回。缺打点的段不计入用时，全缺则不显示。
 */
function ThinkingFoldBlock(props: {
  item: Extract<ToolSequenceItem, { kind: "thinking-fold" }>;
}) {
  const { item } = props;
  const { open, toggle } = useCollapseState(
    `thinking-fold-${item.turnId}`,
    false
  );
  return (
    <li
      data-testid="thinking-fold"
      data-count={item.segments.length}
      data-turn-id={item.turnId}
    >
      <button
        type="button"
        data-testid="thinking-fold-toggle"
        aria-expanded={open}
        onClick={toggle}
        className="flex w-full items-center gap-2 rounded-lg bg-surface-muted px-3.5 py-[9px] text-left text-xs hover:bg-hover"
      >
        <DisclosureArrow open={open} />
        <span data-testid="thinking-fold-title" className="shrink-0">
          思考 × {item.segments.length}
        </span>
        {item.durationMs !== null && (
          <span
            data-testid="thinking-fold-duration"
            className="ml-auto shrink-0 font-mono text-xs text-fg-subtle"
          >
            · 共 {formatDurationCn(item.durationMs)}
          </span>
        )}
      </button>
      {open && (
        <ol
          data-testid="thinking-fold-items"
          className="mt-2 flex flex-col gap-2"
        >
          {item.segments.map((segment) => (
            <ThinkingBlock key={segment.id} segment={segment} />
          ))}
        </ol>
      )}
    </li>
  );
}

/**
 * 只看正文摘要行（ADR 0041 二期票 06）：该轮第一段可收起过程内容处的一行
 * 「过程 N 段 · 共 X 秒」；原生 button，键盘可聚焦/触发，默认收起。展开
 * 后本行仍是可回看的组头，完整过程序列按原时序在其后逐段渲染。段数与
 * 用时只统计被收起的段，缺打点或全部常驻可见时不出现用时/摘要。
 */
function ProcessSummaryRow(props: {
  summary: ProcessSummary;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <li
      data-testid="process-summary"
      data-count={props.summary.count}
      className="text-xs"
    >
      <button
        type="button"
        data-testid="process-summary-toggle"
        aria-expanded={props.open}
        onClick={props.onToggle}
        className="flex w-full items-center gap-2 rounded-lg bg-surface-muted px-3.5 py-[9px] text-left text-xs hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <DisclosureArrow open={props.open} />
        <span data-testid="process-summary-title" className="shrink-0">
          过程 {props.summary.count} 段
        </span>
        {props.summary.durationMs !== null && (
          <span
            data-testid="process-summary-duration"
            className="ml-auto shrink-0 font-mono text-xs text-fg-subtle"
          >
            · 共 {formatDurationCn(props.summary.durationMs)}
          </span>
        )}
      </button>
    </li>
  );
}

/**
 * 中间正文段折叠卡（GLOSSARY「过程段」，ADR 0015）：被工具卡等隔断的正文
 * 各自成段，以过程段呈现。流式正文只追加到序列末尾（隔断前它就是轮内
 * 最后一段正文，仍以气泡实时可见），被隔断即失活并打点 endedAt——因此
 * 过程卡默认收起，以首行摘要 + 段耗时回看，展开可读全文；恢复的历史段
 * 缺打点则省略耗时。与思考块同构的受控 <details>：关闭时不解析正文，
 * onToggle 只在事件事实与渲染值不一致时写记忆。
 */
function ProcessTextBlock(props: { segment: AssistantSegment }) {
  const { segment } = props;
  const { open, setOpen } = useCollapseState(segment.id, false);
  // 段耗时：隔断收敛时定格（endedAt）；恢复的历史段缺打点则省略
  const textMs =
    segment.at !== undefined && segment.endedAt !== undefined
      ? segment.endedAt - segment.at
      : null;
  const summary = thinkingSummary(segment.content);
  return (
    <li>
      <details
        data-testid="process-text-block"
        open={open}
        onToggle={(event) => {
          if (event.currentTarget.open !== open) {
            setOpen(event.currentTarget.open);
          }
        }}
        // 折叠卡外形/内距契约见 lib/collapse-card（同 ThinkingBlock）
        className={COLLAPSE_CARD_CLASS}
      >
        <summary
          data-testid="process-text-toggle"
          className={COLLAPSE_SUMMARY_CLASS}
        >
          <DisclosureArrow open={open} />
          <span
            data-testid="process-text-summary"
            className="min-w-0 flex-1 truncate"
          >
            {summary !== "" ? summary : "（空正文）"}
          </span>
          {textMs !== null && (
            <span
              data-testid="process-text-duration"
              className="shrink-0 font-mono text-fg-subtle"
            >
              {formatDurationCn(textMs)}
            </span>
          )}
        </summary>
        {open && (
          <div
            data-testid="process-text-content"
            className={`markdown ${COLLAPSE_BODY_CLASS} text-sm text-fg`}
          >
            <MarkdownContent content={segment.content} />
          </div>
        )}
      </details>
    </li>
  );
}

/**
 * 双坐标非破坏性压缩检查点卡片（ADR 0047，GLOSSARY「压缩检查点」）：
 * 按真实发生时序内联落位（跨轮位于两轮之间，回合内位于对应工具轮次之后），
 * 上方原始轮次与过程段完整保留，绝不展示旧版「查看压缩前原文」归档按钮；
 * 默认单行收起，点击展开四栏结构化摘要（手动开合状态按检查点 id 记忆）。
 */
function CompactCheckpointBlock(props: {
  segment: Extract<MessageSegment, { kind: "compact-checkpoint" }>;
}) {
  const { checkpoint } = props.segment;
  const { open, toggle } = useCollapseState(
    `checkpoint-${checkpoint.id}`,
    false
  );
  const triggerLabel = checkpoint.trigger === "auto" ? "自动压缩" : "手动压缩";
  const scopeLabel = checkpoint.turnId
    ? `回合内压缩 · 归纳 ${checkpoint.toolRoundsCompacted} 轮工具`
    : `已归纳 ${checkpoint.messagesCompacted} 条消息 · 保留最近 ${checkpoint.keptRounds} 轮`;
  const tokensLabel = `${checkpoint.contextTokensBefore.toLocaleString()} → ${checkpoint.contextTokensAfter.toLocaleString()} tokens`;

  return (
    <li
      data-testid="compact-checkpoint"
      data-checkpoint-id={checkpoint.id}
      data-trigger={checkpoint.trigger}
      className="rounded-lg border border-line bg-surface-muted text-xs text-fg-muted"
    >
      <button
        type="button"
        data-testid="compact-checkpoint-toggle"
        aria-expanded={open}
        onClick={toggle}
        className={`${COLLAPSE_SUMMARY_CLASS} w-full text-left hover:bg-hover rounded-lg`}
      >
        <DisclosureArrow open={open} />
        <span
          data-testid="compact-checkpoint-trigger"
          className="shrink-0 font-medium text-fg"
        >
          {triggerLabel}
        </span>
        <span
          data-testid="compact-checkpoint-scope"
          className="min-w-0 flex-1 truncate text-fg-muted"
        >
          · {scopeLabel}
        </span>
        <span
          data-testid="compact-checkpoint-tokens"
          className="shrink-0 font-mono text-fg-subtle"
        >
          {tokensLabel}
        </span>
      </button>
      {open && (
        <div
          data-testid="compact-checkpoint-content"
          className={`${COLLAPSE_BODY_CLASS} rounded-b-lg bg-surface text-sm text-fg`}
        >
          {checkpoint.focus && (
            <p
              data-testid="compact-checkpoint-focus"
              className="mb-2 inline-block rounded bg-info-bg px-2 py-0.5 text-xs text-info-fg"
            >
              重点保留：{checkpoint.focus}
            </p>
          )}
          <div className="markdown">
            <MarkdownContent content={checkpoint.summary} />
          </div>
        </div>
      )}
    </li>
  );
}

/** 压缩摘要与过程正文同样按需解析，不让关闭的历史承担解析成本。 */
function CompactSummaryBlock(props: {
  segment: Extract<MessageSegment, { kind: "compact-summary" }>;
}) {
  const { segment } = props;
  const { open, setOpen } = useCollapseState(`compact-${segment.id}`, false);
  return (
    <li data-testid="message-compact-summary">
      <details
        open={open}
        onToggle={(event) => {
          if (event.currentTarget.open !== open)
            setOpen(event.currentTarget.open);
        }}
        // 卡片内距与工具卡统一（同 ThinkingBlock；info 底色区分语义）
        className="rounded-lg bg-info-bg px-3.5 py-[9px] text-xs text-info-fg"
      >
        <summary
          data-testid="compact-summary-toggle"
          className="cursor-pointer select-none"
        >
          已压缩的历史（摘要与原文）
        </summary>
        {open && (
          <div className="mt-2 rounded-lg bg-surface px-3 py-2 text-sm text-fg">
            <div data-testid="compact-summary-content" className="markdown">
              <MarkdownContent content={segment.content} />
            </div>
            <CompactedOriginals key={segment.id} taskId={segment.taskId} />
          </div>
        )}
      </details>
    </li>
  );
}

const archivedRoleLabel: Record<StoredMessage["role"], string> = {
  user: "用户",
  assistant: "助手",
  "goal-continuation": "目标续跑",
  error: "错误",
  "compact-summary": "摘要",
};

function CompactedOriginals({ taskId }: { taskId: string }) {
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [offset, setOffset] = useState<number | null>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  async function loadMore() {
    if (offset === null || loading) return;
    setLoading(true);
    setError(false);
    try {
      const page = await window.codexlike.tasks.compactedMessages(
        taskId,
        offset
      );
      setMessages((previous) => [...previous, ...page.messages]);
      setOffset(page.nextOffset);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mt-3 border-t border-line pt-2">
      {messages.length > 0 && (
        <ol data-testid="compact-original-messages" className="space-y-3">
          {messages.map((message) => (
            <li key={message.id}>
              <p className="text-xs text-fg-muted">
                {archivedRoleLabel[message.role]}
              </p>
              <p className="whitespace-pre-wrap break-words">
                {message.content}
              </p>
              {message.aborted && (
                <p className="text-xs text-warn-fg">已中断</p>
              )}
              {message.mcpResources?.map((resource) => (
                <details key={resource.ref} data-testid="mcp-resource-message">
                  <summary className="cursor-pointer break-words">
                    MCP · {resource.serverName} · {resource.uri} ·{" "}
                    {resource.source === "workspace" ? "工作区" : "全局"}
                  </summary>
                  <p className="text-xs">
                    读取于 {resource.createdAt} ·{" "}
                    {resource.completeness === "source-limited"
                      ? "源内容已截取至 1 MiB"
                      : "固定原次快照"}
                  </p>
                  <pre className="max-h-96 overflow-auto whitespace-pre-wrap">
                    {resource.content}
                  </pre>
                </details>
              ))}
              {message.mentions?.map((mention) => (
                <details key={mention.path}>
                  <summary className="cursor-pointer break-words">
                    @{mention.path}
                  </summary>
                  <pre className="overflow-auto whitespace-pre-wrap">
                    {mention.content}
                  </pre>
                </details>
              ))}
              {message.questionAnswers?.flatMap((snapshot) =>
                snapshot.answers.map((answer) => (
                  <div
                    key={`${snapshot.interactionId}-${answer.questionId}`}
                    className="mt-1 text-xs"
                  >
                    <p>{answer.question}</p>
                    <p className="whitespace-pre-wrap break-words">
                      {answer.status === "skipped"
                        ? "已跳过"
                        : [...answer.selectedOptions, answer.text]
                            .filter(Boolean)
                            .join("\n")}
                    </p>
                  </div>
                ))
              )}
            </li>
          ))}
        </ol>
      )}
      {offset !== null && (
        <button
          type="button"
          data-testid="compact-load-originals"
          className="mt-1 rounded px-1 text-xs text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60"
          onClick={() => void loadMore()}
          disabled={loading}
        >
          {loading
            ? "正在读取…"
            : offset === 0
              ? "查看压缩前原文"
              : "加载更多原文"}
        </button>
      )}
      {error && (
        <p role="alert" className="text-xs text-danger-fg">
          读取原文失败，请重试。
        </p>
      )}
      {offset === null && messages.length === 0 && (
        <p className="text-xs text-fg-muted">
          没有可回看的原文。旧版本压缩的消息可能已被清理。
        </p>
      )}
    </div>
  );
}

/** 消息型消息段：用户消息、助手正文、错误提示、本地状态、压缩摘要 */
function MessageBubble(props: {
  showActions?: boolean;
  now?: Date;
  failed?: boolean;
  taskTitle?: string | null;
  segment: Extract<
    MessageSegment,
    | { kind: "user" }
    | { kind: "assistant" }
    | { kind: "error" }
    | { kind: "status" }
    | { kind: "compact-summary" }
  >;
  /** /status 报告块关闭（ADR 0031）：未提供时按钮不渲染 */
  onDismissStatus?: (id: string) => void;
}) {
  const { segment } = props;

  if (segment.kind === "user") {
    return (
      <li
        data-testid="message-user"
        // 限宽右对齐气泡（spec 用户故事 33）：相对限宽 85% 保护窄容器，
        // 绝对上限 36rem 防止内容列放宽后单段文本行长失控；
        // D 设计语言：暖灰圆角块（10px、内距 10/14、行高 1.7）
        className="ml-auto max-w-[min(85%,36rem)] rounded-[10px] bg-surface-muted px-3.5 py-2.5 text-sm leading-[1.7] whitespace-pre-wrap text-fg"
      >
        {segment.content}
        {segment.mcpResources?.map((resource) => (
          <details key={resource.ref} data-testid="mcp-resource-message">
            <summary className="cursor-pointer break-words">
              MCP · {resource.serverName} · {resource.uri} ·{" "}
              {resource.source === "workspace" ? "工作区" : "全局"}
            </summary>
            <p className="text-xs">
              读取于 {resource.createdAt} ·{" "}
              {resource.completeness === "source-limited"
                ? "源内容已截取至 1 MiB"
                : "固定原次快照"}
            </p>
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap">
              {resource.content}
            </pre>
          </details>
        ))}
      </li>
    );
  }

  if (segment.kind === "error") {
    return (
      <li
        data-testid="message-error"
        className="rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger-fg"
      >
        {segment.content}
      </li>
    );
  }

  if (segment.kind === "status") {
    // /status 报告（ADR 0031）：多行报告驻留消息流可细看，逐条可关闭
    return (
      <li
        data-testid="message-status"
        className="rounded-lg bg-surface-muted px-3 py-2 text-xs whitespace-pre-wrap text-fg-muted"
      >
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 break-words">{segment.content}</p>
          {props.onDismissStatus && (
            <button
              type="button"
              data-testid="message-status-close"
              aria-label="关闭状态报告"
              onClick={() => props.onDismissStatus?.(segment.id)}
              className="shrink-0 rounded px-1 opacity-70 hover:opacity-100 focus-visible:outline-2 focus-visible:outline-accent"
            >
              ×
            </button>
          )}
        </div>
      </li>
    );
  }

  if (segment.kind === "compact-summary") {
    return <CompactSummaryBlock segment={segment} />;
  }

  return (
    <li data-testid="message-assistant" className="max-w-full">
      {/* 正文无框纯文本流：与子代理报告（SubagentRailPanel）同构，
          不再以边框气泡呈现；左右与工具卡对齐，段间距由流 gap-[14px] 提供。
          D 设计语言：正文 15px + 行高 1.75（组件级规则，原型 message-assistant 段） */}
      <div className="markdown text-[0.9375rem] leading-[1.75]">
        <div data-testid="assistant-content">
          <ProposedPlanContent segment={segment} />
        </div>
        {/* 流式指示已统一到消息流底部「运行中」行（running-indicator），
            气泡内不再内联转圈 */}
        {segment.interrupted === true && (
          <p className="mt-2 text-xs text-warn-fg">
            （已中断，以上为部分回复）
          </p>
        )}
      </div>
      {props.showActions && props.now !== undefined && (
        <AssistantActions
          key={segment.content}
          segment={segment}
          now={props.now}
          failed={props.failed}
          taskTitle={props.taskTitle}
        />
      )}
    </li>
  );
}
