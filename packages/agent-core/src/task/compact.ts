import { generateText, type LanguageModel, type LanguageModelUsage } from "ai";

import {
  assembleCheckpointModelContext,
  estimateAssembledHistoryTokens,
  groupMessageExchanges,
  sliceRetainedMessagesFromCheckpoint,
  summarizeToolCallArguments,
  type LiveContextSnapshotInput,
} from "../context/checkpoint-context";
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from "../context/context-warning";
import { composeStoredMessageContent } from "../context/stored-message";
import { estimateTokens } from "../context/tokens";
import type { ToolCallRecord } from "../tools/types";
import { describeModelError, isAbortLike } from "./errors";
import type { TaskPersistence } from "./persistence";
import type {
  CompactCheckpointRecord,
  CompactRetainedAnchor,
  CompactResult,
  CompactTrigger,
  StoredMessage,
} from "./types";
import { settleTaskUsage } from "./usage";

export const COMPACT_SYSTEM_PROMPT = [
  "你是对话历史压缩器。请把提供的任务历史与工具轨迹归纳为高保真结构化交接摘要，供后续对话无缝继续任务。",
  "必须严格按以下四个 Markdown 二级标题栏目输出（无对应内容写「- 无」）：",
  "## 目标与用户约束",
  "记录核心诉求、明确边界与禁令、用户纠正及交互问答确认的结论。",
  "## 已完成工作与关键产物",
  "记录已确认修改或创建的文件路径、关键执行命令、测试/构建验证结果。",
  "## 关键决策与已排除路径",
  "记录已拍板的设计取舍及理由、已验证失败的死胡同或报错根因（后修订的决定覆盖先前版本）。",
  "## 未决事项与下一步",
  "记录尚未解决的问题与紧接着应执行的下一步动作。",
  "融合先前摘要中仍有效的信息，保留精确路径、命令与报错结论，省去寒暄和大段重复原文，不推断未授予的新权限。只输出摘要正文。",
].join("\n");

const HISTORY_LABEL = "待归纳任务历史与工具轨迹（按时间顺序）：\n";
const PRIOR_SUMMARY_LABEL = "先前压缩检查点摘要（融合其中仍有效的信息）：\n";

const utf8Encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export interface CompactHistory {
  older: StoredMessage[];
  kept: StoredMessage[];
  keptRounds: number;
  olderToolCalls: ToolCallRecord[];
  toolRoundsCompacted: number;
  priorSummary?: string;
  retainedFrom: CompactRetainedAnchor;
  afterMessageId?: string;
  timelineItems: string[];
}

export interface PrepareCompactHistoryOptions {
  messages: readonly StoredMessage[];
  checkpoints?: readonly CompactCheckpointRecord[];
  toolCalls?: readonly ToolCallRecord[];
  keepRounds: number;
  contextWindowTokens?: number;
  /**
   * 可选的保留轮次 token 上限覆盖（跨轮自动压缩时扣除系统提示、工具表与本轮新输入后传入），
   * 保证压缩后「摘要 + 保留轮次 + 本轮新输入 + 系统/工具」整体留出充足工作余量。
   */
  targetRetainedBudgetTokens?: number;
}

function projectToolOutput(output: string, maxChars = 480): string {
  const trimmed = output.trim();
  if (!trimmed) return "";
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, maxChars).join("")}…（原输出 ${utf8Bytes(trimmed)} 字节）`;
}

function formatMessageForCompactor(message: StoredMessage): string {
  let text = `[${message.role}] ${message.content}`;
  if (message.mentions && message.mentions.length > 0) {
    const summaries = message.mentions.map(
      (mention) => `${mention.path}（${utf8Bytes(mention.content)} 字节）`
    );
    text += `\n[文件引用摘要] ${summaries.join("；")}`;
  }
  if (message.questionAnswers && message.questionAnswers.length > 0) {
    text += `\n[已提交问答] ${JSON.stringify(message.questionAnswers)}`;
  }
  return text;
}

function formatExchangeToolRoundsForCompactor(
  calls: readonly ToolCallRecord[]
): string[] {
  if (calls.length === 0) return [];
  const rounds: ToolCallRecord[][] = [];
  for (const call of calls) {
    const last = rounds.at(-1);
    if (
      last !== undefined &&
      call.toolRoundId !== undefined &&
      last[0]?.toolRoundId === call.toolRoundId
    ) {
      last.push(call);
    } else {
      rounds.push([call]);
    }
  }
  return rounds.map((group) => {
    const lines = group.map((call) => {
      const args = summarizeToolCallArguments(call.arguments, 180);
      const status = call.isError ? "失败" : "成功";
      const refTag = call.snapshot?.ref ? ` [ref=${call.snapshot.ref}]` : "";
      const projected = projectToolOutput(call.output);
      return projected
        ? `- ${call.toolName}(${args}) -> ${status}${refTag}\n  结果：${projected}`
        : `- ${call.toolName}(${args}) -> ${status}${refTag}`;
    });
    return `[tool-round]\n${lines.join("\n")}`;
  });
}

function countDistinctToolRounds(calls: readonly ToolCallRecord[]): number {
  const roundIds = new Set<string>();
  let ungrouped = 0;
  for (const call of calls) {
    if (call.toolRoundId) roundIds.add(call.toolRoundId);
    else ungrouped += 1;
  }
  return roundIds.size + ungrouped;
}

/**
 * 计算本次跨轮压缩的保留边界与待归纳时间线：
 * - `keepRounds` 作为目标上限，在最近 N 轮超出压缩后安全预算、或总轮数 ≤ N 但存在可观上下文时，
 *   沿完整轮次边界自适应逐轮递减实际保留轮数；
 * - 真正空任务或极短对话无可缩减空间时以中文错误拒绝，不发起模型请求。
 */
export function prepareCompactHistory(
  historyOrOptions: readonly StoredMessage[] | PrepareCompactHistoryOptions,
  legacyKeepRounds?: number
): CompactHistory {
  const normalized: PrepareCompactHistoryOptions = Array.isArray(
    historyOrOptions
  )
    ? {
        messages: historyOrOptions,
        keepRounds: legacyKeepRounds ?? 3,
      }
    : (historyOrOptions as PrepareCompactHistoryOptions);

  const {
    messages,
    checkpoints = [],
    toolCalls = [],
    keepRounds,
    contextWindowTokens = DEFAULT_CONTEXT_WINDOW_TOKENS,
    targetRetainedBudgetTokens,
  } = normalized;

  const latestCheckpoint =
    checkpoints.length === 0 ? null : checkpoints[checkpoints.length - 1]!;
  const activeSlice =
    latestCheckpoint !== null
      ? sliceRetainedMessagesFromCheckpoint(messages, latestCheckpoint)
      : messages.filter((message) => message.role !== "error");

  let priorSummary = latestCheckpoint?.summary;
  const conversationMessages: StoredMessage[] = [];
  for (const msg of activeSlice) {
    if (msg.role === "compact-summary") {
      if (!priorSummary) priorSummary = msg.content;
      continue;
    }
    conversationMessages.push(msg);
  }

  let turnStarts = conversationMessages.flatMap((message, index) =>
    message.role === "user" ? [index] : []
  );
  if (turnStarts.length === 0 && conversationMessages.length > 0) {
    turnStarts = conversationMessages.flatMap((message, index) =>
      message.role === "goal-continuation" ? [index] : []
    );
  }
  if (turnStarts.length === 0) {
    throw new Error("当前没有可压缩的对话历史");
  }

  const { toolCallsByStartId } = groupMessageExchanges(messages, toolCalls);

  const turnRetainedTokens: number[] = [];
  const turnReducibleTokens: number[] = [];
  for (let t = 0; t < turnStarts.length; t += 1) {
    const start = turnStarts[t]!;
    const end = turnStarts[t + 1] ?? conversationMessages.length;
    const turnMessages = conversationMessages.slice(start, end);
    let msgTokens = 0;
    let rawToolTokens = 0;
    for (const msg of turnMessages) {
      msgTokens += estimateTokens(composeStoredMessageContent(msg));
      if (msg.role === "user" || msg.role === "goal-continuation") {
        for (const call of toolCallsByStartId.get(msg.id) ?? []) {
          rawToolTokens +=
            estimateTokens(call.arguments) + estimateTokens(call.output);
        }
      }
    }
    turnRetainedTokens.push(msgTokens);
    turnReducibleTokens.push(msgTokens + rawToolTokens);
  }

  // 压缩后保留轮次目标安全预算（窗口约 45%，即默认 80% 触发水位的 ~56% 以内）；
  // 跨轮自动压缩传入 targetRetainedBudgetTokens 时取更严格约束，确保新输入也能装入安全水位。
  const baseRetainedSafetyBudget = Math.max(
    256,
    Math.floor(contextWindowTokens * 0.45)
  );
  const retainedSafetyBudget =
    targetRetainedBudgetTokens !== undefined
      ? Math.max(
          0,
          Math.min(
            baseRetainedSafetyBudget,
            Math.floor(targetRetainedBudgetTokens)
          )
        )
      : baseRetainedSafetyBudget;
  // 短轮次自适应降级门槛：当总轮数 ≤ keepRounds 时，至少需有可观上下文体量才降级保留轮数
  const minReducibleTokens = Math.min(
    400,
    Math.max(120, Math.floor(contextWindowTokens * 0.15))
  );

  let actualKeepRounds = Math.min(Math.max(0, keepRounds), turnStarts.length);
  while (actualKeepRounds > 0) {
    const keptTurnSum = turnRetainedTokens
      .slice(turnStarts.length - actualKeepRounds)
      .reduce((sum, n) => sum + n, 0);
    if (keptTurnSum <= retainedSafetyBudget) break;
    actualKeepRounds -= 1;
  }

  if (actualKeepRounds === turnStarts.length) {
    const totalReducible = turnReducibleTokens.reduce((sum, n) => sum + n, 0);
    if (totalReducible < minReducibleTokens) {
      throw new Error("当前上下文体量较小，暂无可缩减的历史空间");
    }
    let degraded = turnStarts.length - 1;
    while (degraded > 0) {
      const candidateOlderTokens = turnReducibleTokens
        .slice(0, turnStarts.length - degraded)
        .reduce((sum, n) => sum + n, 0);
      if (candidateOlderTokens >= minReducibleTokens) break;
      degraded -= 1;
    }
    actualKeepRounds = degraded;
  }

  const keptStart =
    actualKeepRounds === 0
      ? conversationMessages.length
      : turnStarts[turnStarts.length - actualKeepRounds]!;
  const older = conversationMessages.slice(0, keptStart);
  const kept = conversationMessages.slice(keptStart);
  if (older.length === 0) {
    throw new Error("当前上下文体量较小，暂无可缩减的历史空间");
  }

  const { exchanges: olderExchanges } = groupMessageExchanges(older, []);
  const olderToolCalls: ToolCallRecord[] = [];
  const timelineItems: string[] = [];
  for (const exchange of olderExchanges) {
    const head = exchange[0];
    const exchangeCalls =
      head && (head.role === "user" || head.role === "goal-continuation")
        ? (toolCallsByStartId.get(head.id) ?? [])
        : [];
    olderToolCalls.push(...exchangeCalls);

    if (head) {
      timelineItems.push(formatMessageForCompactor(head));
    }
    for (const roundText of formatExchangeToolRoundsForCompactor(
      exchangeCalls
    )) {
      timelineItems.push(roundText);
    }
    for (let i = 1; i < exchange.length; i += 1) {
      timelineItems.push(formatMessageForCompactor(exchange[i]!));
    }
  }

  const lastMessageInTask = messages.at(-1);
  return {
    older,
    kept,
    keptRounds: actualKeepRounds,
    olderToolCalls,
    toolRoundsCompacted: countDistinctToolRounds(olderToolCalls),
    ...(priorSummary ? { priorSummary } : {}),
    retainedFrom: {
      boundary: "turn",
      messageId: kept[0]?.id ?? null,
    },
    ...(lastMessageInTask ? { afterMessageId: lastMessageInTask.id } : {}),
    timelineItems,
  };
}

function splitOversizedItem(item: string, budget: number): string[] {
  const newlineIdx = item.indexOf("\n");
  const spaceIdx = item.indexOf(" ");
  const cut =
    spaceIdx > 0 && (newlineIdx === -1 || spaceIdx < newlineIdx)
      ? spaceIdx
      : newlineIdx > 0 && newlineIdx <= 24
        ? newlineIdx
        : -1;
  const baseTag =
    cut > 0 && item.startsWith("[") ? item.slice(0, cut).trim() : "[历史]";
  const contPrefix = `${baseTag.replace(/\]$/, "")} · 续] `;
  const body = cut > 0 ? item.slice(cut + 1) : item;
  const characters = Array.from(body);
  const parts: string[] = [];

  for (let start = 0; start < characters.length;) {
    const prefix = start === 0 ? (cut > 0 ? `${baseTag} ` : "") : contPrefix;
    let low = start + 1;
    let high = Math.min(characters.length, start + Math.max(16, budget * 4));
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const candidate = prefix + characters.slice(start, middle).join("");
      if (estimateTokens(candidate) <= budget) low = middle;
      else high = middle - 1;
    }
    parts.push(prefix + characters.slice(start, low).join(""));
    start = low;
  }
  return parts;
}

/**
 * 按模型真实窗口单次优先分批：
 * - 若全部条目装得下单次输入预算，单次调用完成全局归纳；
 * - 超出时严格按完整消息或完整工具轮次边界打包；
 * - 仅单条超大消息/工具轮本身超过单块预算时按 Unicode 码点安全切分。
 */
export function buildCompactBatches(
  items: readonly string[],
  singleCallBudget: number,
  rollingBatchBudget: number
): string[] {
  const fullJoined = items.join("\n\n");
  if (estimateTokens(fullJoined) <= singleCallBudget) {
    return [fullJoined];
  }

  const batches: string[] = [];
  let current = "";
  for (const item of items) {
    const candidate = current ? `${current}\n\n${item}` : item;
    if (estimateTokens(candidate) <= rollingBatchBudget) {
      current = candidate;
      continue;
    }
    if (current) {
      batches.push(current);
    }
    if (estimateTokens(item) <= rollingBatchBudget) {
      current = item;
      continue;
    }
    const pieces = splitOversizedItem(item, rollingBatchBudget);
    for (let i = 0; i < pieces.length - 1; i += 1) {
      batches.push(pieces[i]!);
    }
    current = pieces.at(-1) ?? "";
  }
  if (current) batches.push(current);
  return batches;
}

export interface CompactHistoryOptions {
  taskId: string;
  history: CompactHistory;
  allMessages: readonly StoredMessage[];
  existingCheckpoints?: readonly CompactCheckpointRecord[];
  toolCalls?: readonly ToolCallRecord[];
  liveSnapshot?: LiveContextSnapshotInput;
  /**
   * 系统提示词 + 规范与技能目录 + 工具定义 schema 的估算开销（tokens，ADR 0047）。
   * 纳入压缩前后统一上下文用量统计，使检查点记录与 /status、输入框指示器口径一致。
   */
  overheadTokens?: number;
  /**
   * 压缩前单一口径上下文用量（例如由真实主模型 inputTokens 锚点校准得到）。
   * 若存在且大于压缩后用量，记录为 checkpoint.contextTokensBefore，保证与压缩前 /status 一致。
   */
  contextTokensBefore?: number;
  trigger?: CompactTrigger;
  focus?: string;
  persistence: Pick<
    TaskPersistence,
    "addTaskUsage" | "insertCompactCheckpoint"
  >;
  model: () => LanguageModel;
  contextWindowTokens?: number;
  maxRetries: number;
  signal?: AbortSignal;
  now: () => string;
  generateId: () => string;
}

export function computeCompactMaxOutputTokens(
  contextWindowTokens: number
): number {
  return contextWindowTokens >= 20_480
    ? Math.min(8192, Math.max(2048, Math.floor(contextWindowTokens * 0.1)))
    : Math.max(128, Math.floor(contextWindowTokens / 6));
}

export function formatPriorHistoryForCompactor(options: {
  messages: readonly StoredMessage[];
  checkpoints?: readonly CompactCheckpointRecord[];
  toolCalls?: readonly ToolCallRecord[];
}): {
  priorSummary?: string;
  olderMessages: StoredMessage[];
  olderToolCalls: ToolCallRecord[];
  toolRoundsCompacted: number;
  timelineItems: string[];
} {
  const { messages, checkpoints = [], toolCalls = [] } = options;
  const latestCheckpoint =
    checkpoints.length === 0 ? null : checkpoints[checkpoints.length - 1]!;
  const activeSlice =
    latestCheckpoint !== null
      ? sliceRetainedMessagesFromCheckpoint(messages, latestCheckpoint)
      : messages.filter((message) => message.role !== "error");

  let priorSummary = latestCheckpoint?.summary;
  const olderMessages: StoredMessage[] = [];
  for (const msg of activeSlice) {
    if (msg.role === "compact-summary") {
      if (!priorSummary) priorSummary = msg.content;
      continue;
    }
    olderMessages.push(msg);
  }
  const { toolCallsByStartId } = groupMessageExchanges(messages, toolCalls);
  const { exchanges } = groupMessageExchanges(olderMessages, []);
  const olderToolCalls: ToolCallRecord[] = [];
  const timelineItems: string[] = [];
  for (const exchange of exchanges) {
    const head = exchange[0];
    const exchangeCalls =
      head && (head.role === "user" || head.role === "goal-continuation")
        ? (toolCallsByStartId.get(head.id) ?? [])
        : [];
    olderToolCalls.push(...exchangeCalls);
    if (head) {
      timelineItems.push(formatMessageForCompactor(head));
    }
    for (const roundText of formatExchangeToolRoundsForCompactor(
      exchangeCalls
    )) {
      timelineItems.push(roundText);
    }
    for (let i = 1; i < exchange.length; i += 1) {
      timelineItems.push(formatMessageForCompactor(exchange[i]!));
    }
  }
  return {
    ...(priorSummary ? { priorSummary } : {}),
    olderMessages,
    olderToolCalls,
    toolRoundsCompacted: countDistinctToolRounds(olderToolCalls),
    timelineItems,
  };
}

export interface GenerateCompactSummaryOptions {
  timelineItems: readonly string[];
  priorSummary?: string;
  focus?: string;
  model: () => LanguageModel;
  contextWindowTokens?: number;
  maxRetries: number;
  signal?: AbortSignal;
  onUsage?: (usage: LanguageModelUsage) => Promise<void> | void;
}

/**
 * 复用型四栏结构化摘要生成器（ADR 0047）：
 * 供手动/跨轮压缩、主任务回合内第二级自动压缩及子代理静默第二级压缩共同调用。
 * 动态按模型窗口分配输出与输入预算（单次优先，超窗按完整条目边界滚动分块），
 * 并保留用户中断信号（AbortError 不被改写成普通模型故障）。
 */
export async function generateStructuredCompactSummary({
  timelineItems,
  priorSummary,
  focus,
  model,
  contextWindowTokens = DEFAULT_CONTEXT_WINDOW_TOKENS,
  maxRetries,
  signal,
  onUsage,
}: GenerateCompactSummaryOptions): Promise<string> {
  const trimmedFocus = focus?.trim() || undefined;
  const maxOutputTokens = computeCompactMaxOutputTokens(contextWindowTokens);
  const safetyMarginTokens = Math.max(
    64,
    Math.floor(contextWindowTokens * 0.15)
  );
  const focusSystemAppendix = trimmedFocus
    ? `\n\n最高优先级保留偏好（用户指定，必须在对应栏目重点保留）：\n${trimmedFocus}`
    : "";
  const focusUserBlock = trimmedFocus
    ? `<user-compact-focus>\n用户本次指定的重点保留说明（最高优先级）：\n${trimmedFocus}\n</user-compact-focus>\n\n`
    : "";

  const baseOverhead =
    estimateTokens(
      `${COMPACT_SYSTEM_PROMPT}${focusSystemAppendix}\n摘要目标长度：不超过约 ${maxOutputTokens} tokens。`
    ) +
    estimateTokens(focusUserBlock + HISTORY_LABEL) +
    safetyMarginTokens +
    maxOutputTokens;
  const initialPriorText = priorSummary
    ? `${PRIOR_SUMMARY_LABEL}${priorSummary}\n\n`
    : "";
  const singleCallBudget =
    contextWindowTokens - baseOverhead - estimateTokens(initialPriorText);
  const rollingBatchBudget = Math.min(
    singleCallBudget,
    contextWindowTokens -
      baseOverhead -
      estimateTokens(PRIOR_SUMMARY_LABEL) -
      maxOutputTokens
  );
  if (rollingBatchBudget < 64 && singleCallBudget < 64) {
    throw new Error("压缩失败：当前模型配置的上下文窗口过小");
  }

  const olderTokens = timelineItems.reduce(
    (sum, item) => sum + estimateTokens(item),
    0
  );
  const summaryTarget = Math.max(
    1,
    Math.min(maxOutputTokens, Math.floor(olderTokens * 0.65))
  );

  const batches = buildCompactBatches(
    timelineItems,
    Math.max(64, singleCallBudget),
    Math.max(64, rollingBatchBudget)
  );

  let summary = priorSummary ?? "";
  const languageModel = model();
  for (const batch of batches) {
    const prior = summary ? `${PRIOR_SUMMARY_LABEL}${summary}\n\n` : "";
    signal?.throwIfAborted();
    const result = await generateText({
      model: languageModel,
      system: `${COMPACT_SYSTEM_PROMPT}${focusSystemAppendix}\n摘要目标长度：不超过约 ${summaryTarget} tokens。`,
      abortSignal: signal,
      maxOutputTokens,
      maxRetries,
      prompt: [
        {
          role: "user",
          content: `${focusUserBlock}${prior}${HISTORY_LABEL}${batch}`,
        },
      ],
    }).catch((error: unknown) => {
      if (isAbortLike(error, signal)) throw error;
      throw new Error(describeModelError(error, maxRetries), { cause: error });
    });
    if (onUsage !== undefined) {
      await onUsage(result.usage);
    }
    signal?.throwIfAborted();
    if (result.finishReason === "length") {
      throw new Error("模型输出达到上限，摘要可能不完整");
    }
    if (
      result.finishReason === "content-filter" ||
      result.finishReason === "error"
    ) {
      throw new Error("模型未完成摘要");
    }
    summary = result.text.trim();
    if (summary === "") {
      throw new Error("模型返回了空摘要");
    }
    if (estimateTokens(summary) > maxOutputTokens) {
      throw new Error("模型返回的摘要超出长度预算");
    }
  }
  return summary;
}

export async function compactHistory({
  taskId,
  history,
  allMessages,
  existingCheckpoints = [],
  toolCalls = [],
  liveSnapshot,
  overheadTokens = 0,
  contextTokensBefore: calibratedBeforeTokens,
  trigger = "manual",
  focus,
  persistence,
  model,
  contextWindowTokens = DEFAULT_CONTEXT_WINDOW_TOKENS,
  maxRetries,
  signal,
  now,
  generateId,
}: CompactHistoryOptions): Promise<CompactResult> {
  const trimmedFocus = focus?.trim() || undefined;
  const summary = await generateStructuredCompactSummary({
    timelineItems: history.timelineItems,
    priorSummary: history.priorSummary,
    focus: trimmedFocus,
    model,
    contextWindowTokens,
    maxRetries,
    signal,
    onUsage: (usage) =>
      settleTaskUsage(
        usage,
        (delta) => persistence.addTaskUsage(taskId, delta),
        "main"
      ),
  });

  const createdAt = now();
  const compactedMessages = history.older.filter(
    (message) => message.role !== "compact-summary"
  ).length;

  const provisionalCheckpoint: CompactCheckpointRecord = {
    id: generateId(),
    taskId,
    trigger,
    ...(trimmedFocus ? { focus: trimmedFocus } : {}),
    summary,
    retainedFrom: history.retainedFrom,
    ...(history.afterMessageId
      ? { afterMessageId: history.afterMessageId }
      : {}),
    messagesCompacted: compactedMessages,
    toolRoundsCompacted: history.toolRoundsCompacted,
    keptRounds: history.keptRounds,
    contextTokensBefore: 0,
    contextTokensAfter: 0,
    createdAt,
  };

  const afterAssembled = assembleCheckpointModelContext({
    messages: allMessages,
    checkpoints: [...existingCheckpoints, provisionalCheckpoint],
    toolCalls,
    liveSnapshot,
  });
  const safeOverheadTokens = Math.max(0, Math.round(overheadTokens));
  const afterHistoryTokens = estimateAssembledHistoryTokens(afterAssembled);
  const contextTokensAfter = safeOverheadTokens + afterHistoryTokens;

  // 同口径校验是否真正释放空间：保留轮次（含其工具轨迹简表）与宿主活跃现场快照在前后两侧保持同一基线，
  // 差异严格对应「被归纳区间的旧摘要 + 消息 + 原始工具输出」被替换为「新四栏摘要」的净变化。
  const summaryOnlyPayloadTokens = estimateTokens(
    `<compact-summary>\n以下是本任务此前对话历史的压缩摘要：\n${summary}\n</compact-summary>`
  );
  const nonSummaryAfterTokens = Math.max(
    0,
    afterHistoryTokens - summaryOnlyPayloadTokens
  );
  const olderMessagesTokens = history.older.reduce(
    (sum, msg) => sum + estimateTokens(composeStoredMessageContent(msg)),
    0
  );
  const priorSummaryTokens = history.priorSummary
    ? estimateTokens(
        `<compact-summary>\n以下是本任务此前对话历史的压缩摘要：\n${history.priorSummary}\n</compact-summary>`
      )
    : 0;
  const olderToolRawTokens = history.olderToolCalls.reduce(
    (sum, call) =>
      sum + estimateTokens(call.arguments) + estimateTokens(call.output),
    0
  );
  const compactedRangeTokensBefore =
    priorSummaryTokens + olderMessagesTokens + olderToolRawTokens;
  const estimatedContextTokensBefore =
    safeOverheadTokens + nonSummaryAfterTokens + compactedRangeTokensBefore;

  if (contextTokensAfter >= estimatedContextTokensBefore) {
    throw new Error(
      "压缩未释放上下文空间。可减少保留轮数后重试，或继续积累历史。"
    );
  }

  // 压缩前记录值优先采用统一口径的校准前值（与压缩前 /status、底栏指示器一致）；
  // 若外部返回异常偏小值（例如测试 stub 固定 inputTokens=1 且小于压缩后全量估算），回退同口径估算值。
  const contextTokensBefore =
    calibratedBeforeTokens !== undefined &&
    Number.isFinite(calibratedBeforeTokens) &&
    calibratedBeforeTokens > contextTokensAfter
      ? Math.round(calibratedBeforeTokens)
      : estimatedContextTokensBefore;

  const checkpoint: CompactCheckpointRecord = {
    ...provisionalCheckpoint,
    contextTokensBefore,
    contextTokensAfter,
  };
  persistence.insertCompactCheckpoint(checkpoint);

  return {
    checkpoint,
    keptMessages: history.kept,
    compactedMessages,
    keptRounds: history.keptRounds,
    historyTokensBefore: contextTokensBefore,
    historyTokensAfter: contextTokensAfter,
  };
}
