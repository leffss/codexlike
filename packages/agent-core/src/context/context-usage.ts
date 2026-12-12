import type { ModelMessage } from "ai";

import {
  AUTO_COMPACT_THRESHOLD_PERCENT_MAX,
  AUTO_COMPACT_THRESHOLD_PERCENT_MIN,
  DEFAULT_AUTO_COMPACT_ENABLED,
  DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT,
} from "../task/execution-settings";
import type { ToolDefinition } from "../tools/types";
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from "./context-warning";
import { estimateTokens } from "./tokens";

/** 单一口径上下文用量来源：真实主模型 inputTokens 锚点校准 vs 全量估算兜底（ADR 0047） */
export type ContextUsageSource = "calibrated" | "estimated";

/** 上下文窗口视觉水位等级（供输入框工具栏指示器与告警逻辑共用） */
export type ContextUsageLevel = "normal" | "approaching" | "high";

/** 最近一次主执行模型响应的真实输入 token 校准锚点 */
export interface ContextUsageAnchor {
  /** 主执行模型返回的真实 inputTokens */
  inputTokens: number;
  /** 该次请求发生时，对应完整请求载荷（system + tools + messages）的本地估算值 */
  baselineEstimatedTokens: number;
  /** 该次请求发生时的系统提示 + 规范/技能目录 + 工具定义开销估算 */
  overheadTokens: number;
  /** 系统提示与工具表的稳定签名；资源或工具表变更时旧锚点立即失效 */
  overheadSignature: string;
  /** 该次请求对应的最新检查点 id（无检查点为 null）；新检查点落盘后旧锚点失效 */
  checkpointId: string | null;
  /** 锚点记录时刻（ISO 8601） */
  recordedAt: string;
}

/** 统一上下文用量快照（自动压缩、检查点前/后统计、/status、输入框指示器与告警的唯一权威口径） */
export interface ContextUsageSnapshot {
  /** 下一次模型请求预计占用的上下文 token 数 */
  tokens: number;
  /** 计算来源：calibrated（锚点校准 + 增量）或 estimated（全量估算兜底） */
  source: ContextUsageSource;
  /** 已校准时的真实输入锚点；回退全量估算时为 null */
  anchorInputTokens: number | null;
  /** 全量本地估算值（overheadTokens + messagesTokens） */
  estimatedTokens: number;
  /** 系统提示 + 规范与技能目录 + 工具定义 schema 的估算 token 数 */
  overheadTokens: number;
  /** 当前有效送模对话消息（检查点摘要 + 活跃现场 + 保留区间 + 新增/回合内消息）的估算 token 数 */
  messagesTokens: number;
}

export interface ComputeContextUsageInput {
  overheadTokens: number;
  overheadSignature: string;
  messagesTokens: number;
  checkpointId: string | null;
  anchor: ContextUsageAnchor | null;
}

export interface ContextUsageTracker {
  /** 收到主执行模型有效真实 inputTokens 后更新校准锚点（辅助调用不得调用此方法） */
  calibrate(anchor: ContextUsageAnchor): void;
  /** 主动清空锚点（例如切换任务或显式重置） */
  reset(): void;
  /** 只读获取当前锚点快照 */
  currentAnchor(): ContextUsageAnchor | null;
  /** 按单一口径计算当前预计上下文用量（零 IO、低开销，可供模型调用前直接查询） */
  measure(
    input: Omit<ComputeContextUsageInput, "anchor">
  ): ContextUsageSnapshot;
}

/** 视觉附件（图片块）的保守 token 估算常量（避免 base64 字符串按文本字符误算成数十万 token） */
const IMAGE_PART_ESTIMATED_TOKENS = 1024;

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? "");
  } catch {
    return "";
  }
}

/** 估算工具定义表（名称、描述与 JSON Schema 参数）的上下文 token 开销 */
export function estimateToolsSchemaTokens(
  tools: readonly Pick<ToolDefinition, "name" | "description" | "parameters">[]
): number {
  if (tools.length === 0) return 0;
  let total = 0;
  for (const tool of tools) {
    total +=
      estimateTokens(tool.name) +
      estimateTokens(tool.description) +
      estimateTokens(safeStringify(tool.parameters)) +
      12;
  }
  return total;
}

/** 构造系统提示 + 工具表的稳定签名，用于在规范/技能目录或工具定义变更时使旧锚点自动失效 */
export function buildOverheadSignature(input: {
  systemTokens: number;
  tools: readonly Pick<ToolDefinition, "name" | "description" | "parameters">[];
  toolsTokens?: number;
}): string {
  const toolsTokens =
    input.toolsTokens ?? estimateToolsSchemaTokens(input.tools);
  const sortedNames = input.tools
    .map((tool) => tool.name)
    .sort()
    .join(",");
  return `sys:${input.systemTokens}|tools:${sortedNames}:${toolsTokens}`;
}

function estimateContentPartTokens(part: unknown): number {
  if (typeof part === "string") return estimateTokens(part);
  if (typeof part !== "object" || part === null) return 0;
  const record = part as Record<string, unknown>;
  const type = record["type"];
  if (type === "text" && typeof record["text"] === "string") {
    return estimateTokens(record["text"]);
  }
  if (type === "image" || type === "file") {
    const reservation =
      typeof record["filename"] === "string"
        ? /^mcp-resource-snapshot\.(\d+)\.png$/.exec(record["filename"])
        : null;
    if (reservation) return Number(reservation[1]);
    return IMAGE_PART_ESTIMATED_TOKENS;
  }
  if (type === "tool-call") {
    const name =
      typeof record["toolName"] === "string" ? record["toolName"] : "";
    return (
      estimateTokens(name) + estimateTokens(safeStringify(record["input"])) + 8
    );
  }
  if (type === "tool-result") {
    const name =
      typeof record["toolName"] === "string" ? record["toolName"] : "";
    const output = record["output"];
    if (typeof output === "object" && output !== null) {
      const out = output as Record<string, unknown>;
      if (out["type"] === "text" && typeof out["value"] === "string") {
        return estimateTokens(name) + estimateTokens(out["value"]) + 8;
      }
      if (out["type"] === "content" && Array.isArray(out["value"])) {
        const partsSum = out["value"].reduce(
          (sum: number, item: unknown) => sum + estimateContentPartTokens(item),
          0
        );
        return estimateTokens(name) + partsSum + 8;
      }
    }
    return estimateTokens(name) + estimateTokens(safeStringify(output)) + 8;
  }
  return estimateTokens(safeStringify(part));
}

/** 估算单条 ModelMessage（纯文本、工具调用或含图片附件的工具结果）的 token 数 */
export function estimateModelMessageTokens(message: ModelMessage): number {
  if (typeof message.content === "string") {
    return estimateTokens(message.content);
  }
  if (Array.isArray(message.content)) {
    return message.content.reduce(
      (sum, part) => sum + estimateContentPartTokens(part),
      0
    );
  }
  return estimateTokens(safeStringify(message.content));
}

/** 估算完整 ModelMessage[] 序列的 token 数 */
export function estimateModelMessagesTokens(
  messages: readonly ModelMessage[]
): number {
  let total = 0;
  for (const message of messages) {
    total += estimateModelMessageTokens(message);
  }
  return total;
}

/**
 * 单一口径上下文用量纯函数计算（ADR 0047）：
 * - 当存在有效锚点且检查点未切换、系统提示/工具表签名未变化时：
 *   - 上下文增长（currentEstimated >= baselineEstimated）：`anchor.inputTokens + (currentEstimated - baselineEstimated)`；
 *   - 上下文缩减（如回合结束释放瞬态工具输出或一级存根折叠）：按校准比例 `currentEstimated * (anchor.inputTokens / baselineEstimated)` 平滑缩放；
 * - 无锚点、检查点切换或系统/工具表变化时：回退 `overheadTokens + messagesTokens` 全量估算。
 */
export function computeContextUsage(
  input: ComputeContextUsageInput
): ContextUsageSnapshot {
  const overheadTokens = Math.max(0, Math.round(input.overheadTokens));
  const messagesTokens = Math.max(0, Math.round(input.messagesTokens));
  const estimatedTokens = overheadTokens + messagesTokens;
  const anchor = input.anchor;

  const anchorValid =
    anchor !== null &&
    Number.isFinite(anchor.inputTokens) &&
    anchor.inputTokens > 0 &&
    anchor.checkpointId === input.checkpointId &&
    anchor.overheadSignature === input.overheadSignature;

  if (!anchorValid) {
    return {
      tokens: estimatedTokens,
      source: "estimated",
      anchorInputTokens: null,
      estimatedTokens,
      overheadTokens,
      messagesTokens,
    };
  }

  let tokens: number;
  if (estimatedTokens >= anchor.baselineEstimatedTokens) {
    tokens = Math.max(
      0,
      Math.round(
        anchor.inputTokens + (estimatedTokens - anchor.baselineEstimatedTokens)
      )
    );
  } else if (anchor.baselineEstimatedTokens > 0) {
    const scale = anchor.inputTokens / anchor.baselineEstimatedTokens;
    tokens = Math.max(0, Math.round(estimatedTokens * scale));
  } else {
    tokens = estimatedTokens;
  }

  return {
    tokens,
    source: "calibrated",
    anchorInputTokens: anchor.inputTokens,
    estimatedTokens,
    overheadTokens,
    messagesTokens,
  };
}

/** 创建轻量级内存上下文用量跟踪器（主任务与子代理共用，零 IO） */
export function createContextUsageTracker(): ContextUsageTracker {
  let anchor: ContextUsageAnchor | null = null;
  return {
    calibrate(next) {
      if (!Number.isFinite(next.inputTokens) || next.inputTokens <= 0) {
        return;
      }
      anchor = { ...next };
    },
    reset() {
      anchor = null;
    },
    currentAnchor() {
      return anchor === null ? null : { ...anchor };
    },
    measure(input) {
      return computeContextUsage({ ...input, anchor });
    },
  };
}

/** 归一有效的模型上下文窗口大小（缺省或非法回退 128k） */
export function normalizeContextWindowTokens(
  contextWindowTokens?: number | null
): number {
  return contextWindowTokens !== undefined &&
    contextWindowTokens !== null &&
    Number.isFinite(contextWindowTokens) &&
    contextWindowTokens > 0
    ? Math.floor(contextWindowTokens)
    : DEFAULT_CONTEXT_WINDOW_TOKENS;
}

/** 归一有效的自动压缩触发水位百分比（非法/越界回退默认 80） */
export function normalizeAutoCompactThresholdPercent(
  thresholdPercent?: number
): number {
  return thresholdPercent !== undefined &&
    Number.isInteger(thresholdPercent) &&
    thresholdPercent >= AUTO_COMPACT_THRESHOLD_PERCENT_MIN &&
    thresholdPercent <= AUTO_COMPACT_THRESHOLD_PERCENT_MAX
    ? thresholdPercent
    : DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT;
}

/** 计算自动压缩触发水位对应的绝对 token 阈值 */
export function resolveAutoCompactThresholdTokens(
  contextWindowTokens?: number | null,
  thresholdPercent?: number
): number {
  const windowTokens = normalizeContextWindowTokens(contextWindowTokens);
  const percent = normalizeAutoCompactThresholdPercent(thresholdPercent);
  return Math.floor((windowTokens * percent) / 100);
}

/** 判断当前上下文用量是否达到自动压缩触发条件（供票 03 主任务与票 04 子代理共用） */
export function shouldTriggerAutoCompact(
  usageTokens: number,
  contextWindowTokens?: number | null,
  options?: {
    enabled?: boolean;
    thresholdPercent?: number;
  }
): boolean {
  const enabled = options?.enabled ?? DEFAULT_AUTO_COMPACT_ENABLED;
  if (!enabled) return false;
  const windowTokens = normalizeContextWindowTokens(contextWindowTokens);
  const percent = normalizeAutoCompactThresholdPercent(
    options?.thresholdPercent
  );
  return usageTokens / windowTokens >= percent / 100;
}

/** 计算当前上下文用量占窗口的百分比与视觉水位（正常 / 接近水位 / 高水位） */
export function classifyContextUsageLevel(
  tokens: number,
  contextWindowTokens?: number | null,
  thresholdPercent?: number
): {
  tokens: number;
  contextWindowTokens: number;
  ratio: number;
  percent: number;
  thresholdPercent: number;
  level: ContextUsageLevel;
} {
  const safeTokens = Math.max(0, Math.round(tokens));
  const windowTokens = normalizeContextWindowTokens(contextWindowTokens);
  const normalizedThreshold =
    normalizeAutoCompactThresholdPercent(thresholdPercent);
  const ratio = safeTokens / windowTokens;
  const thresholdRatio = normalizedThreshold / 100;
  const approachingRatio = Math.max(0.5, thresholdRatio - 0.15);
  const level: ContextUsageLevel =
    ratio >= thresholdRatio
      ? "high"
      : ratio >= approachingRatio
        ? "approaching"
        : "normal";
  return {
    tokens: safeTokens,
    contextWindowTokens: windowTokens,
    ratio,
    percent: Math.round(ratio * 100),
    thresholdPercent: normalizedThreshold,
    level,
  };
}
