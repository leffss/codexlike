import type {
  LanguageModel,
  LanguageModelUsage,
  ModelMessage,
  ToolModelMessage,
  ToolResultPart,
} from "ai";

import { summarizeToolCallArguments } from "../context/checkpoint-context";
import {
  estimateModelMessagesTokens,
  normalizeAutoCompactThresholdPercent,
  normalizeContextWindowTokens,
  resolveAutoCompactThresholdTokens,
  shouldTriggerAutoCompact,
  type ContextUsageSnapshot,
} from "../context/context-usage";
import { clipToolText } from "../tools/result-snapshot";
import type { ToolResultSnapshotInfo } from "../tools/types";
import { generateStructuredCompactSummary } from "./compact";
import { isAbortLike } from "./errors";

/** 第一级默认保留最近 N 个完整工具轮次不动（ADR 0047） */
export const DEFAULT_TIER1_KEEP_RECENT_TOOL_ROUNDS = 3;
/** 第一级存根折叠最小输出字节门槛：低于此值的短结果直接保留 */
export const DEFAULT_TIER1_STUB_MIN_BYTES = 512;
/** 第二级回合内检查点默认目标保留的最近完整配对工具轮次数 */
export const DEFAULT_TIER2_KEEP_RECENT_TOOL_ROUNDS = 2;
/** 第一级安全恢复线相对触发水位的回落裕度（默认 触发水位 - 10%） */
export const DEFAULT_SAFE_RECOVERY_MARGIN_PERCENT = 10;
/** 第二级压缩后若仍高水位的默认防死循环冷却轮次数 */
export const DEFAULT_TIER2_COOLDOWN_ROUNDS = 3;
/** 冷却期内允许提前解除冷却的显著新增输入比例（窗口的 15%） */
export const DEFAULT_TIER2_COOLDOWN_DELTA_RATIO = 0.15;

const EMERGENCY_TRIM_TAG = "<emergency-context-trim>";
const utf8Encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function singleLinePreview(text: string, maxBytes: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const clipped = clipToolText(normalized, maxBytes);
  return clipped.length < normalized.length ? `${clipped}…` : clipped;
}

function projectForCompactor(output: string, maxChars = 480): string {
  const trimmed = output.trim();
  if (!trimmed) return "";
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, maxChars).join("")}…（原输出 ${utf8Bytes(trimmed)} 字节）`;
}

/** 单次工具调用的回合内存元信息（独立于主任务 SQLite 持久层，供主任务与子代理共用） */
export interface TurnToolRoundCallMeta {
  providerCallId: string;
  hostCallId: string;
  toolName: string;
  arguments: string;
  output: string;
  isError: boolean;
  snapshot?: ToolResultSnapshotInfo;
  resultSaveStatus?: "saved" | "failed";
  hasImages?: boolean;
}

/** 原子工具轮次：严格绑定同一轮的 assistant(tool-call) 与 tool(tool-result)，绝不拆散配对 */
export interface TurnToolRound {
  toolRoundId: string;
  assistantMessages: ModelMessage[];
  toolMessage: ToolModelMessage;
  calls: TurnToolRoundCallMeta[];
  folded?: boolean;
}

/** 单回合内待发送模型的结构化上下文状态（主任务与子代理共用） */
export interface TurnContextState {
  /** 本回合触发输入之前的前置消息（检查点摘要、跨轮历史或紧急裁剪说明） */
  prefixMessages: ModelMessage[];
  /** 本回合起始输入（用户消息、目标续跑指令或子代理委派说明；压缩始终保留） */
  triggerMessage: ModelMessage;
  /** 本回合已完成的配对工具轮次序列 */
  toolRounds: TurnToolRound[];
  /** 当前已生效的前序结构化摘要（若存在，后续第二级压缩将融合它） */
  priorSummary?: string;
}

export interface Tier1FoldOptions {
  /** 保留最近 N 个工具轮次不动（默认 3）；foldAll=true 时忽略并折叠全部轮次 */
  keepRecentRounds?: number;
  /** 触发折叠的最小文本输出字节数（默认 512） */
  minOutputBytes?: number;
  /** 为 true 时折叠全部轮次的大输出与图片（用于紧急瘦身或超大单轮保留降级） */
  foldAll?: boolean;
}

export interface Tier1FoldResult {
  rounds: TurnToolRound[];
  foldedCalls: number;
  strippedImages: number;
}

export interface EmergencySlimOptions {
  overheadTokens: number;
  contextWindowTokens: number;
  thresholdTokens: number;
  liveSnapshotText?: string;
}

export interface EmergencySlimResult {
  state: TurnContextState;
  messages: ModelMessage[];
  estimatedTokens: number;
  exceedsWindow: boolean;
  droppedPrefixTurns: number;
  droppedToolRounds: number;
  foldedCalls: number;
}

export type AutoCompactPhaseOutcome =
  "checkpoint" | "fallback" | "skipped" | "aborted";

export interface TurnAutoCompactOptions {
  contextWindowTokens: number;
  model: () => LanguageModel;
  maxRetries: number;
  signal?: AbortSignal;
  onUsage?: (usage: LanguageModelUsage) => Promise<void> | void;
  tier1KeepRecentRounds?: number;
  tier1MinOutputBytes?: number;
  tier2KeepRecentRounds?: number;
  safeRecoveryMarginPercent?: number;
  cooldownRounds?: number;
  cooldownDeltaRatio?: number;
}

export interface Tier2CommitPayload {
  summary: string;
  olderRounds: TurnToolRound[];
  keptRounds: TurnToolRound[];
  contextTokensBefore: number;
  contextTokensAfter: number;
}

export interface TurnAutoCompactRelieveInput {
  state: TurnContextState;
  roundNumber: number;
  enabled: boolean;
  thresholdPercent: number;
  overheadTokens: number;
  measureUsage: (candidate: TurnContextState) => ContextUsageSnapshot;
  /** 构建本回合之前需要并入第二级摘要的历史时间线条目（主任务含持久层工具轨迹；省略时从 prefixMessages 提取） */
  buildPriorTimelineItems?: () => string[];
  /** 获取当前宿主确定性活跃现场快照文本（主任务为计划/终端/目标/方案；子代理为其自身计划） */
  getLiveSnapshotText?: () => string;
  /** 当内存上下文因第一级折叠或第二级压缩变化时即时同步外部引用（如 activeTurnContext.pending） */
  onStateUpdated?: (state: TurnContextState) => void;
  /** 检查点或紧急瘦身改写基线后重置旧校准锚点 */
  onResetAnchor?: () => void;
  /** 第二级模型压缩成功并验证缩小后回调（主任务在此落盘 compact_checkpoints 并推送事件；子代理省略） */
  onCommitTier2?: (payload: Tier2CommitPayload) => Promise<void> | void;
  /** 第二级模型摘要开始/结束钩子（主任务推送 auto-compact-start / auto-compact-end；子代理省略） */
  onPhaseStart?: () => Promise<void> | void;
  onPhaseEnd?: (outcome: AutoCompactPhaseOutcome) => Promise<void> | void;
}

export type TurnAutoCompactOutcome =
  | {
      kind: "noop";
      state: TurnContextState;
      usage: ContextUsageSnapshot;
    }
  | {
      kind: "tier1";
      state: TurnContextState;
      usageAfter: ContextUsageSnapshot;
      foldedCalls: number;
      strippedImages: number;
    }
  | {
      kind: "cooldown-skipped";
      state: TurnContextState;
      usageAfter: ContextUsageSnapshot;
    }
  | {
      kind: "tier2";
      state: TurnContextState;
      summary: string;
      olderRounds: TurnToolRound[];
      keptRounds: TurnToolRound[];
      contextTokensBefore: number;
      contextTokensAfter: number;
    }
  | {
      kind: "fallback";
      state: TurnContextState;
      estimatedTokens: number;
      cause?: unknown;
    };

export interface TurnAutoCompactController {
  relieveMidTurn(
    input: TurnAutoCompactRelieveInput
  ): Promise<TurnAutoCompactOutcome>;
  /** 跨轮自动压缩完成后可同步记录基线，避免进入首轮工具循环即重复触发 */
  recordTier2Attempt(roundNumber: number, tokensAfter: number): void;
  resetCooldown(): void;
}

/** 最小必需单轮请求本身仍超出模型上下文窗口时抛出的可识别错误 */
export class ContextOverflowError extends Error {
  readonly estimatedTokens: number;
  readonly contextWindowTokens: number;

  constructor(estimatedTokens: number, contextWindowTokens: number) {
    super(
      `上下文超出当前模型窗口上限（预计 ${estimatedTokens.toLocaleString()} tokens，窗口 ${contextWindowTokens.toLocaleString()} tokens），请缩减单轮输入或切换更大上下文窗口的模型。`
    );
    this.name = "ContextOverflowError";
    this.estimatedTokens = estimatedTokens;
    this.contextWindowTokens = contextWindowTokens;
  }
}

/** 将结构化单回合上下文展平为发往模型的 ModelMessage[]（保证所有工具轮次成对连续） */
export function flattenTurnMessages(state: TurnContextState): ModelMessage[] {
  const messages: ModelMessage[] = [
    ...state.prefixMessages,
    state.triggerMessage,
  ];
  for (const round of state.toolRounds) {
    messages.push(...round.assistantMessages, round.toolMessage);
  }
  return messages;
}

/** 估算若干工具轮次的 token 占用 */
function estimateToolRoundsTokens(rounds: readonly TurnToolRound[]): number {
  const messages: ModelMessage[] = [];
  for (const round of rounds) {
    messages.push(...round.assistantMessages, round.toolMessage);
  }
  return estimateModelMessagesTokens(messages);
}

/** 构造第一级零成本折叠后的确定性紧凑存根（不编造缺失的 snapshot ref，剥离旧图二进制仅留路径说明） */
export function buildFoldedToolResultStub(
  meta: TurnToolRoundCallMeta,
  strippedImageCount = 0
): string {
  const argsPreview = summarizeToolCallArguments(meta.arguments, 120);
  const status = meta.isError ? "失败" : "成功";
  const originalBytes = meta.snapshot?.outputBytes ?? utf8Bytes(meta.output);
  const imageClause =
    strippedImageCount > 0 || meta.hasImages
      ? `；已移除 ${Math.max(1, strippedImageCount)} 张历史内联图片二进制${
          meta.output.trim()
            ? `，路径/说明：${singleLinePreview(meta.output, 160)}`
            : ""
        }`
      : "";
  const header = `[已折叠旧工具输出] ${meta.toolName}(${argsPreview}) -> ${status}（原输出 ${originalBytes} 字节${imageClause}）`;

  if (meta.resultSaveStatus === "saved" && meta.snapshot?.ref) {
    return `${header}\n快照 ref=${meta.snapshot.ref}；如需原次完整内容，请调用 read_tool_result({"ref":"${meta.snapshot.ref}","offset":0}) 分页补读。`;
  }

  const excerpt = singleLinePreview(meta.output, 180);
  return excerpt
    ? `${header}\n无可用快照（省略部分不可补读）；节选：${excerpt}`
    : `${header}\n无可用快照（省略部分不可补读）。`;
}

function inspectToolResultPart(part: ToolResultPart): {
  textBytes: number;
  imageCount: number;
  textPreview: string;
} {
  const output = part.output;
  if (output.type === "text") {
    return {
      textBytes: utf8Bytes(output.value),
      imageCount: 0,
      textPreview: output.value,
    };
  }
  if (output.type === "content" && Array.isArray(output.value)) {
    let text = "";
    let imageCount = 0;
    for (const item of output.value) {
      if (item.type === "text") {
        text += item.text;
      } else {
        imageCount += 1;
      }
    }
    return {
      textBytes: utf8Bytes(text),
      imageCount,
      textPreview: text,
    };
  }
  const serialized = JSON.stringify(output);
  return {
    textBytes: utf8Bytes(serialized),
    imageCount: 0,
    textPreview: serialized,
  };
}

/**
 * 第一级零模型调用减负：原地生成新的内存轮次数组（不改写原对象与持久层），
 * 将较早工具轮次的大体积文本输出或内联图片折叠为紧凑存根，100% 保持 providerCallId 配对。
 */
export function foldToolRoundOutputs(
  rounds: readonly TurnToolRound[],
  options: Tier1FoldOptions = {}
): Tier1FoldResult {
  const keepRecent = options.foldAll
    ? 0
    : Math.max(
        0,
        options.keepRecentRounds ?? DEFAULT_TIER1_KEEP_RECENT_TOOL_ROUNDS
      );
  const minOutputBytes = Math.max(
    0,
    options.minOutputBytes ?? DEFAULT_TIER1_STUB_MIN_BYTES
  );
  const foldEnd = Math.max(0, rounds.length - keepRecent);
  if (foldEnd === 0) {
    return { rounds: [...rounds], foldedCalls: 0, strippedImages: 0 };
  }

  let foldedCalls = 0;
  let strippedImages = 0;
  const nextRounds: TurnToolRound[] = rounds.map((round, index) => {
    if (index >= foldEnd) return round;

    let roundChanged = false;
    const nextContent = round.toolMessage.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const inspected = inspectToolResultPart(part);
      const hasImages = inspected.imageCount > 0;
      if (!hasImages && inspected.textBytes <= minOutputBytes) {
        return part;
      }
      const meta: TurnToolRoundCallMeta = round.calls.find(
        (call) => call.providerCallId === part.toolCallId
      ) ?? {
        providerCallId: part.toolCallId,
        hostCallId: part.toolCallId,
        toolName: part.toolName,
        arguments: "{}",
        output: inspected.textPreview,
        isError: false,
        hasImages,
      };
      const stubText = buildFoldedToolResultStub(
        hasImages ? { ...meta, hasImages: true } : meta,
        inspected.imageCount
      );
      if (!hasImages && utf8Bytes(stubText) >= inspected.textBytes) {
        return part;
      }
      roundChanged = true;
      foldedCalls += 1;
      strippedImages += inspected.imageCount;
      return {
        ...part,
        output: { type: "text" as const, value: stubText },
      };
    });

    if (!roundChanged) return round;
    return {
      ...round,
      folded: true,
      toolMessage: {
        ...round.toolMessage,
        content: nextContent,
      },
    };
  });

  return { rounds: nextRounds, foldedCalls, strippedImages };
}

/**
 * 为第二级回合内压缩挑选保留的工具轮次后缀：
 * 严格按完整配对工具轮次切分，按预算自适应递减保留数；
 * 若最近 1 个工具轮次自身仍超预算，折叠其大输出/图片为存根但保持配对完整。
 */
export function selectRetainedToolRounds(
  rounds: readonly TurnToolRound[],
  options: {
    keepRecentRounds?: number;
    retainedBudgetTokens: number;
    hasPriorContext: boolean;
  }
): {
  olderRounds: TurnToolRound[];
  keptRounds: TurnToolRound[];
  foldedKeptRound: boolean;
} {
  if (rounds.length === 0) {
    return { olderRounds: [], keptRounds: [], foldedKeptRound: false };
  }
  const targetKeep = Math.max(
    1,
    options.keepRecentRounds ?? DEFAULT_TIER2_KEEP_RECENT_TOOL_ROUNDS
  );
  const maxKeep = options.hasPriorContext
    ? Math.min(targetKeep, rounds.length)
    : rounds.length > 1
      ? Math.min(targetKeep, rounds.length - 1)
      : 1;

  let keepCount = maxKeep;
  while (keepCount > 1) {
    const candidate = rounds.slice(rounds.length - keepCount);
    if (estimateToolRoundsTokens(candidate) <= options.retainedBudgetTokens) {
      break;
    }
    keepCount -= 1;
  }

  const splitIndex = rounds.length - keepCount;
  const olderRounds = rounds.slice(0, splitIndex);
  let keptRounds = rounds.slice(splitIndex);
  let foldedKeptRound = false;

  if (
    keptRounds.length === 1 &&
    estimateToolRoundsTokens(keptRounds) > options.retainedBudgetTokens
  ) {
    const folded = foldToolRoundOutputs(keptRounds, { foldAll: true });
    if (folded.foldedCalls > 0) {
      keptRounds = folded.rounds;
      foldedKeptRound = true;
    }
  }

  return { olderRounds, keptRounds, foldedKeptRound };
}

/** 将待归纳的回合内工具轮次格式化为压缩器输入时间线 */
export function formatTurnToolRoundsForCompactor(
  rounds: readonly TurnToolRound[]
): string[] {
  return rounds.map((round) => {
    const lines = round.calls.map((call) => {
      const args = summarizeToolCallArguments(call.arguments, 180);
      const status = call.isError ? "失败" : "成功";
      const refTag =
        call.resultSaveStatus === "saved" && call.snapshot?.ref
          ? ` [ref=${call.snapshot.ref}]`
          : "";
      const projected = projectForCompactor(call.output);
      return projected
        ? `- ${call.toolName}(${args}) -> ${status}${refTag}\n  结果：${projected}`
        : `- ${call.toolName}(${args}) -> ${status}${refTag}`;
    });
    return `[tool-round]\n${lines.join("\n")}`;
  });
}

function modelMessageToText(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part.type === "text") return part.text;
        return JSON.stringify(part);
      })
      .join("\n");
  }
  return JSON.stringify(message.content);
}

function formatPrefixModelMessagesForCompactor(
  prefixMessages: readonly ModelMessage[]
): string[] {
  const items: string[] = [];
  for (const msg of prefixMessages) {
    const text = modelMessageToText(msg).trim();
    if (!text) continue;
    if (
      text.includes("<compact-summary>") ||
      text.includes(EMERGENCY_TRIM_TAG)
    ) {
      continue;
    }
    items.push(`[${msg.role}] ${text}`);
  }
  return items;
}

function groupPrefixTurns(
  prefixMessages: readonly ModelMessage[]
): ModelMessage[][] {
  const turns: ModelMessage[][] = [];
  for (const msg of prefixMessages) {
    const text = modelMessageToText(msg);
    if (text.includes(EMERGENCY_TRIM_TAG)) continue;
    if (turns.length === 0 || msg.role === "user") {
      turns.push([msg]);
    } else {
      turns[turns.length - 1]!.push(msg);
    }
  }
  return turns;
}

/** 构造自动压缩摘要注入模型的统一载荷（与主任务检查点载荷同构，子代理复用） */
export function composeAutoCompactSummaryPayload(
  summary: string,
  liveSnapshotText = ""
): string {
  let content = `<compact-summary>\n以下是本任务此前对话历史的压缩摘要：\n${summary}\n</compact-summary>`;
  if (liveSnapshotText.trim() !== "") {
    content += `\n\n<active-context-snapshot>\n以下是宿主从当前任务权威状态提取的活跃现场快照：\n${liveSnapshotText}\n</active-context-snapshot>`;
  }
  return content;
}

function composeEmergencyTrimPayload(liveSnapshotText = ""): string {
  let content = `${EMERGENCY_TRIM_TAG}\n自动摘要模型暂不可用，宿主已按确定性规则折叠较早工具大输出并按整轮边界裁剪最早历史上下文，请基于以下活跃现场与近期上下文继续完成当前任务。\n</emergency-context-trim>`;
  if (liveSnapshotText.trim() !== "") {
    content += `\n\n<active-context-snapshot>\n以下是宿主从当前任务权威状态提取的活跃现场快照：\n${liveSnapshotText}\n</active-context-snapshot>`;
  }
  return content;
}

/**
 * 确定性紧急瘦身（零模型调用，ADR 0047）：
 * 1. 强制折叠全部工具轮次的大输出与内联图片为存根；
 * 2. 按整轮边界从最早历史起裁剪 prefixMessages，并在头部附带确定性裁剪说明与活跃现场快照；
 * 3. 若仍超出模型上下文窗口，再按完整配对边界裁剪最早工具轮次；
 * 4. 若最小必需单轮请求本身仍超出窗口，返回 exceedsWindow=true 交由调用方报超限错误。
 */
export function deterministicEmergencySlim(
  state: TurnContextState,
  options: EmergencySlimOptions
): EmergencySlimResult {
  const windowTokens = normalizeContextWindowTokens(
    options.contextWindowTokens
  );
  const overheadTokens = Math.max(0, Math.round(options.overheadTokens));
  const targetTokens = Math.min(
    windowTokens - 1,
    Math.max(1, Math.floor(options.thresholdTokens))
  );

  const folded = foldToolRoundOutputs(state.toolRounds, { foldAll: true });
  let keptToolRounds = folded.rounds;
  const prefixTurns = groupPrefixTurns(state.prefixMessages);
  const noticeMessage: ModelMessage = {
    role: "user",
    content: composeEmergencyTrimPayload(options.liveSnapshotText),
  };

  let droppedPrefixTurns = 0;
  let droppedToolRounds = 0;

  const buildCandidate = (
    turns: ModelMessage[][],
    rounds: TurnToolRound[],
    includeNotice: boolean
  ): TurnContextState => {
    const flatPrefix = turns.flat();
    return {
      prefixMessages: includeNotice
        ? [noticeMessage, ...flatPrefix]
        : flatPrefix,
      triggerMessage: state.triggerMessage,
      toolRounds: rounds,
      priorSummary: state.priorSummary,
    };
  };

  const keptTurns = [...prefixTurns];
  const measureState = (candidate: TurnContextState) =>
    overheadTokens +
    estimateModelMessagesTokens(flattenTurnMessages(candidate));

  let candidate = buildCandidate(keptTurns, keptToolRounds, true);
  while (keptTurns.length > 0 && measureState(candidate) >= targetTokens) {
    keptTurns.shift();
    droppedPrefixTurns += 1;
    candidate = buildCandidate(keptTurns, keptToolRounds, true);
  }

  // 若移除全部旧轮后仍触及窗口硬上限，再按完整配对边界裁剪最早工具轮次（尽量保留最近 1 轮）
  while (keptToolRounds.length > 1 && measureState(candidate) >= windowTokens) {
    keptToolRounds = keptToolRounds.slice(1);
    droppedToolRounds += 1;
    candidate = buildCandidate(keptTurns, keptToolRounds, true);
  }

  // 若保留 1 个折叠轮仍超窗，最后尝试丢弃该轮以判断是否仅触发输入就已超窗
  if (keptToolRounds.length === 1 && measureState(candidate) >= windowTokens) {
    keptToolRounds = [];
    droppedToolRounds += 1;
    candidate = buildCandidate(keptTurns, keptToolRounds, true);
  }

  // 若加上说明块超窗但去掉说明块本身能装下最小必需单轮请求，优先保住触发输入
  if (
    keptTurns.length === 0 &&
    keptToolRounds.length === 0 &&
    measureState(candidate) >= windowTokens
  ) {
    const bare = buildCandidate([], [], false);
    if (measureState(bare) < windowTokens) {
      candidate = bare;
    }
  }

  const messages = flattenTurnMessages(candidate);
  const estimatedTokens =
    overheadTokens + estimateModelMessagesTokens(messages);

  return {
    state: candidate,
    messages,
    estimatedTokens,
    exceedsWindow: estimatedTokens >= windowTokens,
    droppedPrefixTurns,
    droppedToolRounds,
    foldedCalls: folded.foldedCalls,
  };
}

/**
 * 创建单回合两级自动减负控制器（与主任务 SQLite 持久层解耦，供主任务与子代理共用）：
 * - 第一级：零模型调用的旧工具大输出/图片存根折叠（保 ref、保配对、不改持久层）；
 * - 第二级：四栏结构化模型摘要 + 严格配对工具轮次保留 + 活跃现场快照；
 * - 防抖冷却：避免超大系统提示等不可缩减载荷导致连续空转调摘要模型；
 * - 确定性降级：第二级非中断异常自动回退确定性紧急瘦身以保住当前长回合不断流。
 */
export function createTurnAutoCompactController(
  options: TurnAutoCompactOptions
): TurnAutoCompactController {
  const windowTokens = normalizeContextWindowTokens(
    options.contextWindowTokens
  );
  const tier1KeepRecentRounds =
    options.tier1KeepRecentRounds ?? DEFAULT_TIER1_KEEP_RECENT_TOOL_ROUNDS;
  const tier1MinOutputBytes =
    options.tier1MinOutputBytes ?? DEFAULT_TIER1_STUB_MIN_BYTES;
  const tier2KeepRecentRounds =
    options.tier2KeepRecentRounds ?? DEFAULT_TIER2_KEEP_RECENT_TOOL_ROUNDS;
  const safeRecoveryMarginPercent =
    options.safeRecoveryMarginPercent ?? DEFAULT_SAFE_RECOVERY_MARGIN_PERCENT;
  const cooldownRounds =
    options.cooldownRounds ?? DEFAULT_TIER2_COOLDOWN_ROUNDS;
  const cooldownDeltaRatio =
    options.cooldownDeltaRatio ?? DEFAULT_TIER2_COOLDOWN_DELTA_RATIO;

  let lastTier2Round: number | null = null;
  let lastTier2Tokens: number | null = null;

  function isInCooldown(roundNumber: number, currentTokens: number): boolean {
    if (lastTier2Round === null || lastTier2Tokens === null) return false;
    const roundsElapsed = roundNumber - lastTier2Round;
    const tokenGrowth = currentTokens - lastTier2Tokens;
    const significantDelta = Math.max(
      256,
      Math.floor(windowTokens * cooldownDeltaRatio)
    );
    return roundsElapsed < cooldownRounds && tokenGrowth < significantDelta;
  }

  function recordTier2Attempt(roundNumber: number, tokensAfter: number): void {
    lastTier2Round = roundNumber;
    lastTier2Tokens = tokensAfter;
  }

  return {
    recordTier2Attempt,
    resetCooldown() {
      lastTier2Round = null;
      lastTier2Tokens = null;
    },

    async relieveMidTurn(
      input: TurnAutoCompactRelieveInput
    ): Promise<TurnAutoCompactOutcome> {
      const thresholdPercent = normalizeAutoCompactThresholdPercent(
        input.thresholdPercent
      );
      const thresholdTokens = resolveAutoCompactThresholdTokens(
        windowTokens,
        thresholdPercent
      );
      const initialUsage = input.measureUsage(input.state);
      if (
        !shouldTriggerAutoCompact(initialUsage.tokens, windowTokens, {
          enabled: input.enabled,
          thresholdPercent,
        })
      ) {
        return { kind: "noop", state: input.state, usage: initialUsage };
      }

      // 第一级：零模型调用的旧工具大输出/图片存根折叠。
      // 优先保留最近 tier1KeepRecentRounds（默认 3）轮不动；若折叠后仍未回落至安全恢复线，
      // 在升级到第二级模型调用前，先沿轮次边界逐轮放宽至至少保留最新 1 轮完整输出。
      const safeRecoveryPercent = Math.max(
        10,
        thresholdPercent - safeRecoveryMarginPercent
      );
      const safeRecoveryTokens = Math.floor(
        (windowTokens * safeRecoveryPercent) / 100
      );
      let afterTier1State: TurnContextState = input.state;
      let totalFoldedCalls = 0;
      let totalStrippedImages = 0;
      let usageAfterTier1 = initialUsage;
      const startKeep = Math.min(
        tier1KeepRecentRounds,
        Math.max(1, input.state.toolRounds.length)
      );
      for (let keep = startKeep; keep >= 1; keep -= 1) {
        const folded = foldToolRoundOutputs(afterTier1State.toolRounds, {
          keepRecentRounds: keep,
          minOutputBytes: tier1MinOutputBytes,
        });
        if (folded.foldedCalls > 0) {
          totalFoldedCalls += folded.foldedCalls;
          totalStrippedImages += folded.strippedImages;
          afterTier1State = { ...afterTier1State, toolRounds: folded.rounds };
          input.onStateUpdated?.(afterTier1State);
          usageAfterTier1 = input.measureUsage(afterTier1State);
        }
        if (usageAfterTier1.tokens < safeRecoveryTokens) {
          return {
            kind: "tier1",
            state: afterTier1State,
            usageAfter: usageAfterTier1,
            foldedCalls: totalFoldedCalls,
            strippedImages: totalStrippedImages,
          };
        }
      }

      // 冷却保护：防止高基线（如大系统提示）下连续原地空转调用摘要模型
      if (isInCooldown(input.roundNumber, usageAfterTier1.tokens)) {
        if (usageAfterTier1.tokens < windowTokens) {
          return {
            kind: "cooldown-skipped",
            state: afterTier1State,
            usageAfter: usageAfterTier1,
          };
        }
        // 冷却期内若仍逼近硬窗口上限，执行零模型调用的确定性紧急瘦身兜底
        const emergency = deterministicEmergencySlim(afterTier1State, {
          overheadTokens: input.overheadTokens,
          contextWindowTokens: windowTokens,
          thresholdTokens,
          liveSnapshotText: input.getLiveSnapshotText?.() ?? "",
        });
        input.onStateUpdated?.(emergency.state);
        input.onResetAnchor?.();
        recordTier2Attempt(input.roundNumber, emergency.estimatedTokens);
        if (emergency.exceedsWindow) {
          throw new ContextOverflowError(
            emergency.estimatedTokens,
            windowTokens
          );
        }
        return {
          kind: "fallback",
          state: emergency.state,
          estimatedTokens: emergency.estimatedTokens,
        };
      }

      // 准备第二级回合内压缩范围与配对保留边界
      const priorTimelineItems =
        input.buildPriorTimelineItems?.() ??
        formatPrefixModelMessagesForCompactor(afterTier1State.prefixMessages);
      const hasPriorContext =
        priorTimelineItems.length > 0 ||
        Boolean(afterTier1State.priorSummary?.trim());
      const retainedBudgetTokens = Math.max(
        256,
        Math.floor(thresholdTokens * 0.45)
      );
      const split = selectRetainedToolRounds(afterTier1State.toolRounds, {
        keepRecentRounds: tier2KeepRecentRounds,
        retainedBudgetTokens,
        hasPriorContext,
      });

      // 若既无前序历史也无更早工具轮次可归纳（如首轮单个超大工具结果），直接折叠全部工具输出
      if (!hasPriorContext && split.olderRounds.length === 0) {
        const foldedAll = foldToolRoundOutputs(afterTier1State.toolRounds, {
          foldAll: true,
          minOutputBytes: tier1MinOutputBytes,
        });
        const allFoldedState: TurnContextState =
          foldedAll.foldedCalls > 0
            ? { ...afterTier1State, toolRounds: foldedAll.rounds }
            : afterTier1State;
        if (foldedAll.foldedCalls > 0) {
          input.onStateUpdated?.(allFoldedState);
        }
        const usageAfterFoldAll = input.measureUsage(allFoldedState);
        recordTier2Attempt(input.roundNumber, usageAfterFoldAll.tokens);
        if (usageAfterFoldAll.tokens >= windowTokens) {
          throw new ContextOverflowError(
            usageAfterFoldAll.tokens,
            windowTokens
          );
        }
        return {
          kind:
            totalFoldedCalls + foldedAll.foldedCalls > 0
              ? "tier1"
              : "cooldown-skipped",
          state: allFoldedState,
          usageAfter: usageAfterFoldAll,
          foldedCalls: totalFoldedCalls + foldedAll.foldedCalls,
          strippedImages: totalStrippedImages + foldedAll.strippedImages,
        };
      }

      const timelineItems = [
        ...priorTimelineItems,
        ...formatTurnToolRoundsForCompactor(split.olderRounds),
      ];

      await input.onPhaseStart?.();
      try {
        const summary = await generateStructuredCompactSummary({
          timelineItems,
          priorSummary: afterTier1State.priorSummary,
          model: options.model,
          contextWindowTokens: windowTokens,
          maxRetries: options.maxRetries,
          signal: options.signal,
          onUsage: options.onUsage,
        });
        options.signal?.throwIfAborted();

        const liveSnapshotText = input.getLiveSnapshotText?.() ?? "";
        const payload = composeAutoCompactSummaryPayload(
          summary,
          liveSnapshotText
        );
        const nextState: TurnContextState = {
          prefixMessages: [{ role: "user", content: payload }],
          triggerMessage: afterTier1State.triggerMessage,
          toolRounds: split.keptRounds,
          priorSummary: summary,
        };
        const contextTokensAfter =
          Math.max(0, Math.round(input.overheadTokens)) +
          estimateModelMessagesTokens(flattenTurnMessages(nextState));
        const comparableBefore = Math.max(
          initialUsage.tokens,
          initialUsage.estimatedTokens,
          usageAfterTier1.tokens,
          usageAfterTier1.estimatedTokens
        );
        if (contextTokensAfter >= comparableBefore) {
          throw new Error("自动压缩摘要未能缩减上下文空间");
        }
        const contextTokensBefore =
          initialUsage.tokens > contextTokensAfter
            ? initialUsage.tokens
            : comparableBefore;

        await input.onCommitTier2?.({
          summary,
          olderRounds: split.olderRounds,
          keptRounds: split.keptRounds,
          contextTokensBefore,
          contextTokensAfter,
        });
        input.onStateUpdated?.(nextState);
        input.onResetAnchor?.();
        recordTier2Attempt(input.roundNumber, contextTokensAfter);
        await input.onPhaseEnd?.("checkpoint");
        return {
          kind: "tier2",
          state: nextState,
          summary,
          olderRounds: split.olderRounds,
          keptRounds: split.keptRounds,
          contextTokensBefore,
          contextTokensAfter,
        };
      } catch (error) {
        if (isAbortLike(error, options.signal)) {
          await input.onPhaseEnd?.("aborted");
          throw error;
        }
        // 非中断故障（网络/限流/坏输出/未缩减）：自动回退确定性紧急瘦身以保住当前回合
        const emergency = deterministicEmergencySlim(afterTier1State, {
          overheadTokens: input.overheadTokens,
          contextWindowTokens: windowTokens,
          thresholdTokens,
          liveSnapshotText: input.getLiveSnapshotText?.() ?? "",
        });
        input.onStateUpdated?.(emergency.state);
        input.onResetAnchor?.();
        recordTier2Attempt(input.roundNumber, emergency.estimatedTokens);
        await input.onPhaseEnd?.("fallback");
        if (emergency.exceedsWindow) {
          throw new ContextOverflowError(
            emergency.estimatedTokens,
            windowTokens
          );
        }
        return {
          kind: "fallback",
          state: emergency.state,
          estimatedTokens: emergency.estimatedTokens,
          cause: error,
        };
      }
    },
  };
}
