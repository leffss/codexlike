import type { ModelMessage } from "ai";

import {
  GOAL_STATUS_NAMES,
  type GoalRecord,
  type GoalVerificationRecord,
} from "../goal/types";
import { latestProposedPlan } from "../task/proposed-plan";
import type { CompactCheckpointRecord, StoredMessage } from "../task/types";
import type { TerminalSessionRecord } from "../terminal/types";
import type { ToolCallRecord } from "../tools/types";
import { composeStoredMessageContent, toModelMessage } from "./stored-message";
import { estimateTokens } from "./tokens";

export const TURN_TOOL_TRAJECTORY_MAX_BYTES = 2048;

const utf8Encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function singleLine(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${Array.from(normalized).slice(0, maxChars).join("")}…`;
}

/** 提取工具调用关键目标参数摘要（路径 / 命令 / 查询词 / 会话等），供保留轮简表与压缩器输入共用。 */
export function summarizeToolCallArguments(
  rawArguments: string,
  maxChars = 120
): string {
  const trimmed = rawArguments.trim();
  if (!trimmed || trimmed === "{}") return "";
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      const obj = parsed as Record<string, unknown>;
      const priorityKeys = [
        "path",
        "filePath",
        "file_path",
        "command",
        "pattern",
        "query",
        "url",
        "task",
        "sessionId",
        "name",
        "ref",
      ];
      const parts: string[] = [];
      for (const key of priorityKeys) {
        const val = obj[key];
        if (typeof val === "string" && val.trim() !== "") {
          parts.push(`${key}=${JSON.stringify(singleLine(val, 80))}`);
        }
      }
      if (Array.isArray(obj.steps)) {
        parts.push(`steps=${obj.steps.length}项`);
      }
      if (parts.length > 0) {
        return singleLine(parts.join(", "), maxChars);
      }
    }
  } catch {
    // 参数本身已被截断或非标准 JSON 时回退单行文本预览
  }
  return singleLine(trimmed, maxChars);
}

/**
 * 将已完成消息（已过滤 error）按回合起点（user / goal-continuation）切分为交换单元，
 * 并把任务的工具调用记录按时间归属到对应交换单元的首条消息 id 上。
 */
export function groupMessageExchanges(
  messages: readonly StoredMessage[],
  toolCalls: readonly ToolCallRecord[] = []
): {
  exchanges: StoredMessage[][];
  toolCallsByStartId: Map<string, ToolCallRecord[]>;
} {
  const nonError = messages.filter((m) => m.role !== "error");
  const exchanges: StoredMessage[][] = [];
  for (const message of nonError) {
    if (
      exchanges.length === 0 ||
      message.role === "user" ||
      message.role === "goal-continuation"
    ) {
      exchanges.push([message]);
    } else {
      exchanges[exchanges.length - 1]!.push(message);
    }
  }

  const toolCallsByStartId = new Map<string, ToolCallRecord[]>();
  const interactiveExchanges = exchanges.filter((group) => {
    const head = group[0];
    return (
      head !== undefined &&
      (head.role === "user" || head.role === "goal-continuation")
    );
  });
  if (interactiveExchanges.length === 0 || toolCalls.length === 0) {
    return { exchanges, toolCallsByStartId };
  }

  for (const call of toolCalls) {
    let matchedStartId = interactiveExchanges[0]![0]!.id;
    for (let i = 0; i < interactiveExchanges.length; i += 1) {
      const currentHead = interactiveExchanges[i]![0]!;
      const nextHead = interactiveExchanges[i + 1]?.[0];
      if (call.createdAt < currentHead.createdAt) {
        break;
      }
      matchedStartId = currentHead.id;
      if (
        nextHead !== undefined &&
        nextHead.createdAt >= currentHead.createdAt &&
        call.createdAt < nextHead.createdAt
      ) {
        break;
      }
    }
    const bucket = toolCallsByStartId.get(matchedStartId);
    if (bucket) bucket.push(call);
    else toolCallsByStartId.set(matchedStartId, [call]);
  }

  return { exchanges, toolCallsByStartId };
}

/**
 * 为跨轮保留区间内的单个已完成轮次生成受小预算封顶的确定性工具轨迹简表（ADR 0047）。
 * 无工具调用时返回空串（纯文本对话轮次保持原样不附加标签）。
 */
export function formatTurnToolTrajectory(
  calls: readonly ToolCallRecord[],
  maxBytes = TURN_TOOL_TRAJECTORY_MAX_BYTES
): string {
  if (calls.length === 0) return "";
  const header = "<turn-tool-trajectory>\n本轮已执行工具轨迹简表：";
  const footer = "\n</turn-tool-trajectory>";
  const lines: string[] = [];
  let usedBytes = utf8Bytes(header) + utf8Bytes(footer);

  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i]!;
    const argSummary = summarizeToolCallArguments(call.arguments, 96);
    const status = call.isError ? "失败" : "成功";
    const refTag = call.snapshot?.ref ? ` [ref=${call.snapshot.ref}]` : "";
    const errorHint =
      call.isError && call.output.trim()
        ? ` — ${singleLine(call.output, 72)}`
        : "";
    const line = `\n- ${i + 1}. ${call.toolName}(${argSummary}) -> ${status}${refTag}${errorHint}`;
    const remaining = calls.length - i - 1;
    const omissionReserve =
      remaining > 0
        ? utf8Bytes(`\n- …（其余 ${remaining} 次工具调用已省略）`)
        : 0;
    if (
      lines.length > 0 &&
      usedBytes + utf8Bytes(line) + omissionReserve > maxBytes
    ) {
      lines.push(`\n- …（其余 ${calls.length - i} 次工具调用已省略）`);
      break;
    }
    lines.push(line);
    usedBytes += utf8Bytes(line);
  }

  return `${header}${lines.join("")}${footer}`;
}

export interface LiveContextSnapshotInput {
  toolCalls?: readonly ToolCallRecord[];
  /** 读取未截断的完整工具参数（例如从 tool_result_snapshots 读取超 1024 字节的 update_plan 参数） */
  resolveFullToolArguments?: (call: ToolCallRecord) => string | undefined;
  runningTerminals?: readonly TerminalSessionRecord[];
  goal?: GoalRecord | null;
  goalVerifications?: readonly GoalVerificationRecord[];
  /**
   * 当前回合开始前的已完成消息历史（用于提取产生于检查点之前且尚未被新用户发言或新普通回复覆盖的 <proposed_plan>）。
   */
  priorMessagesForPlan?: readonly StoredMessage[];
}

function extractLatestWorkPlanSection(
  toolCalls: readonly ToolCallRecord[],
  resolveFullToolArguments?: (call: ToolCallRecord) => string | undefined
): string | null {
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const call = toolCalls[i]!;
    if (call.toolName !== "update_plan" || call.isError) continue;
    const raw = resolveFullToolArguments?.(call) ?? call.arguments;
    try {
      const parsed = JSON.parse(raw) as {
        steps?: { content?: unknown; status?: unknown }[];
      };
      if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) continue;
      const lines = parsed.steps
        .filter(
          (step): step is { content: string; status: string } =>
            typeof step?.content === "string" &&
            step.content.trim() !== "" &&
            typeof step?.status === "string"
        )
        .map((step) => `- [${step.status}] ${step.content.trim()}`);
      if (lines.length > 0) {
        return `### 当前工作计划\n${lines.join("\n")}`;
      }
    } catch {
      // 若单条损坏则继续向前查找最近一次合法的工作计划记录
    }
  }
  return null;
}

/**
 * 从宿主当前权威状态确定性生成活跃现场快照（仅输出非空项，ADR 0047）：
 * 工作计划、存活终端会话、活跃目标状态、以及被压入检查点前且尚未实施的计划模式完整方案。
 */
export function formatLiveContextSnapshot(
  input: LiveContextSnapshotInput | undefined,
  retainedMessageIds?: ReadonlySet<string>
): string {
  if (!input) return "";
  const sections: string[] = [];

  if (input.toolCalls && input.toolCalls.length > 0) {
    const planSection = extractLatestWorkPlanSection(
      input.toolCalls,
      input.resolveFullToolArguments
    );
    if (planSection) sections.push(planSection);
  }

  const aliveTerminals = (input.runningTerminals ?? []).filter(
    (session) => session.status === "running"
  );
  if (aliveTerminals.length > 0) {
    const lines = aliveTerminals.map((session) => {
      const titlePart = session.title ? ` | 标题=${session.title}` : "";
      return `- sessionId=${session.sessionId} | 名称=${session.name} | 来源=${session.origin}${titlePart}`;
    });
    sections.push(`### 存活终端会话\n${lines.join("\n")}`);
  }

  if (input.goal && input.goal.status !== "cleared") {
    const goal = input.goal;
    const verifications = (input.goalVerifications ?? []).filter(
      (item) => item.goalId === goal.id
    );
    const latestVerification = verifications.at(-1);
    const goalLines = [
      `- 状态：${GOAL_STATUS_NAMES[goal.status]}（已完成判定 ${verifications.length} 轮）`,
      `- 目标：${goal.text}`,
    ];
    if (latestVerification) {
      goalLines.push(
        `- 最近判定（第 ${latestVerification.round} 轮 · ${latestVerification.outcome}）：${latestVerification.reason}`
      );
      if (latestVerification.nextAction.trim()) {
        goalLines.push(`- 下一步方向：${latestVerification.nextAction.trim()}`);
      }
    }
    sections.push(`### 活跃目标状态\n${goalLines.join("\n")}`);
  }

  if (input.priorMessagesForPlan && input.priorMessagesForPlan.length > 0) {
    const plan = latestProposedPlan([...input.priorMessagesForPlan]);
    if (plan !== null && !retainedMessageIds?.has(plan.messageId)) {
      sections.push(
        `### 未实施的计划模式方案\n<proposed_plan>\n${plan.content}\n</proposed_plan>`
      );
    }
  }

  return sections.join("\n\n");
}

/** 按最新检查点的保留起点坐标（retainedFrom）截取应当进入模型上下文的原始消息序列。 */
export function sliceRetainedMessagesFromCheckpoint(
  messages: readonly StoredMessage[],
  checkpoint: CompactCheckpointRecord
): StoredMessage[] {
  const nonError = messages.filter((m) => m.role !== "error");
  if (checkpoint.retainedFrom.boundary === "intra-turn") {
    const { turnMessageId } = checkpoint.retainedFrom;
    const idx = nonError.findIndex((m) => m.id === turnMessageId);
    return idx >= 0 ? nonError.slice(idx) : [];
  }

  const { messageId } = checkpoint.retainedFrom;
  if (messageId !== null) {
    const idx = nonError.findIndex((m) => m.id === messageId);
    return idx >= 0 ? nonError.slice(idx) : [];
  }

  if (checkpoint.afterMessageId) {
    const afterIdx = messages.findIndex(
      (m) => m.id === checkpoint.afterMessageId
    );
    if (afterIdx >= 0) {
      return messages.slice(afterIdx + 1).filter((m) => m.role !== "error");
    }
  }
  return nonError.filter((m) => m.createdAt > checkpoint.createdAt);
}

/** 构造宿主确定性活跃现场快照 XML 块（无非空内容时返回空串）。 */
export function composeActiveContextSnapshotBlock(
  liveSnapshotText = ""
): string {
  if (liveSnapshotText.trim() === "") return "";
  return `<active-context-snapshot>\n以下是宿主从当前任务权威状态提取的活跃现场快照：\n${liveSnapshotText}\n</active-context-snapshot>`;
}

/** 构造压缩摘要 + 活跃现场快照的统一模型载荷（检查点组装、回合内压缩与子代理共用）。 */
export function composeCompactSummaryPayload(
  summary: string,
  liveSnapshotText = ""
): string {
  const summaryBlock = `<compact-summary>\n以下是本任务此前对话历史的压缩摘要：\n${summary}\n</compact-summary>`;
  const snapshotBlock = composeActiveContextSnapshotBlock(liveSnapshotText);
  return snapshotBlock ? `${summaryBlock}\n\n${snapshotBlock}` : summaryBlock;
}

/** 构造检查点注入模型的首条 user 载荷（结构化四栏摘要 + 非空活跃现场快照）。 */
export function composeCheckpointModelPayload(
  checkpoint: CompactCheckpointRecord,
  liveSnapshotText = ""
): string {
  return composeCompactSummaryPayload(checkpoint.summary, liveSnapshotText);
}

export interface AssembleCheckpointContextOptions {
  /** 已落库的对话历史（不含当前回合刚开始发送的 activeUser 消息，或空闲态全量消息） */
  mcpImageBudget?: import("./stored-message").McpImageInputBudget;
  messages: readonly StoredMessage[];
  checkpoints: readonly CompactCheckpointRecord[];
  toolCalls?: readonly ToolCallRecord[];
  liveSnapshot?: LiveContextSnapshotInput;
}

export interface AssembledCheckpointContext {
  latestCheckpoint: CompactCheckpointRecord | null;
  retainedMessages: StoredMessage[];
  modelMessages: ModelMessage[];
}

/**
 * 从最新双坐标压缩检查点组装模型对话上下文（ADR 0047）：
 * - 无检查点：按非 error 原始消息原样映射（兼容旧库 compact-summary 消息）；
 * - 有检查点：`[检查点四栏摘要 + 宿主活跃现场快照, ...保留轮次（每轮附轻量确定性工具轨迹简表）]`。
 */
export function assembleCheckpointModelContext(
  options: AssembleCheckpointContextOptions
): AssembledCheckpointContext {
  const { messages, checkpoints, toolCalls = [], liveSnapshot } = options;
  const latestCheckpoint =
    checkpoints.length === 0 ? null : checkpoints[checkpoints.length - 1]!;

  if (latestCheckpoint === null) {
    const retainedMessages = messages.filter((m) => m.role !== "error");
    return {
      latestCheckpoint: null,
      retainedMessages,
      modelMessages: retainedMessages.map((message) =>
        toModelMessage(message, options.mcpImageBudget)
      ),
    };
  }

  const retainedMessages = sliceRetainedMessagesFromCheckpoint(
    messages,
    latestCheckpoint
  );
  const retainedIds = new Set(retainedMessages.map((m) => m.id));
  const snapshotText = formatLiveContextSnapshot(
    liveSnapshot === undefined
      ? undefined
      : {
          ...liveSnapshot,
          priorMessagesForPlan: liveSnapshot.priorMessagesForPlan ?? messages,
        },
    retainedIds
  );

  const checkpointMessage: ModelMessage = {
    role: "user",
    content: composeCheckpointModelPayload(latestCheckpoint, snapshotText),
  };

  const { toolCallsByStartId } = groupMessageExchanges(messages, toolCalls);
  const { exchanges: retainedExchanges } = groupMessageExchanges(
    retainedMessages,
    []
  );

  const retainedModelMessages: ModelMessage[] = [];
  for (const exchange of retainedExchanges) {
    const startMsg = exchange[0];
    const filteredCalls = retainedToolCallsForExchange(
      startMsg,
      toolCallsByStartId,
      latestCheckpoint
    );
    const trajectory = formatTurnToolTrajectory(filteredCalls);

    let trajectoryAttached = false;
    for (let i = 0; i < exchange.length; i += 1) {
      const msg = exchange[i]!;
      const modelMsg = toModelMessage(msg, options.mcpImageBudget);
      const isLastAssistantInExchange =
        msg.role === "assistant" &&
        !exchange.slice(i + 1).some((later) => later.role === "assistant");
      if (
        trajectory !== "" &&
        !trajectoryAttached &&
        isLastAssistantInExchange
      ) {
        retainedModelMessages.push({
          role: "assistant",
          content: `${composeStoredMessageContent(msg)}\n\n${trajectory}`,
        });
        trajectoryAttached = true;
      } else {
        retainedModelMessages.push(modelMsg);
      }
    }
    // 回合内检查点发生后若进程崩溃、尚未落盘 assistant 消息，仍补挂保留工具轨迹简表，避免丢失检查点后已执行的工具记录
    if (trajectory !== "" && !trajectoryAttached) {
      retainedModelMessages.push({
        role: "assistant",
        content: trajectory,
      });
    }
  }

  return {
    latestCheckpoint,
    retainedMessages,
    modelMessages: [checkpointMessage, ...retainedModelMessages],
  };
}

/** 按回合内检查点的保留起点（fromToolRoundId / afterToolRoundId）截取尚未被归纳的尾部工具调用。 */
export function filterIntraTurnRetainedToolCalls(
  calls: readonly ToolCallRecord[],
  checkpoint: CompactCheckpointRecord
): ToolCallRecord[] {
  if (checkpoint.retainedFrom.boundary !== "intra-turn") return [...calls];
  const { fromToolRoundId } = checkpoint.retainedFrom;
  if (fromToolRoundId !== null) {
    const startIdx = calls.findIndex(
      (call) => call.toolRoundId === fromToolRoundId
    );
    return startIdx >= 0 ? calls.slice(startIdx) : [];
  }
  if (checkpoint.afterToolRoundId) {
    let lastBeforeIdx = -1;
    for (let i = 0; i < calls.length; i += 1) {
      if (calls[i]!.toolRoundId === checkpoint.afterToolRoundId) {
        lastBeforeIdx = i;
      }
    }
    if (lastBeforeIdx >= 0) return calls.slice(lastBeforeIdx + 1);
  }
  return calls.filter((call) => call.createdAt > checkpoint.createdAt);
}

/** 读取某个交换单元在最新检查点之后仍保留（未被压入检查点摘要）的工具调用序列。 */
export function retainedToolCallsForExchange(
  head: StoredMessage | undefined,
  toolCallsByStartId: ReadonlyMap<string, ToolCallRecord[]>,
  latestCheckpoint: CompactCheckpointRecord | null
): ToolCallRecord[] {
  if (
    head === undefined ||
    (head.role !== "user" && head.role !== "goal-continuation")
  ) {
    return [];
  }
  const exchangeCalls = toolCallsByStartId.get(head.id) ?? [];
  if (
    latestCheckpoint !== null &&
    latestCheckpoint.retainedFrom.boundary === "intra-turn" &&
    head.id === latestCheckpoint.retainedFrom.turnMessageId
  ) {
    return filterIntraTurnRetainedToolCalls(exchangeCalls, latestCheckpoint);
  }
  return exchangeCalls;
}

/** 估算当前组装后的有效历史上下文 token 数（不含 system prompt，供压缩前后与 /status 统一消费）。 */
export function estimateAssembledHistoryTokens(
  assembled: Pick<AssembledCheckpointContext, "modelMessages">
): number {
  return assembled.modelMessages.reduce(
    (sum, message) =>
      sum +
      estimateTokens(
        typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.content)
      ),
    0
  );
}
