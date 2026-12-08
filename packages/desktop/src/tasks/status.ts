import {
  assembleCheckpointModelContext,
  composeStoredMessageContent,
  estimateAssembledHistoryTokens,
  estimateTokens,
  type AgentsMdDiscovery,
  type ApprovalMode,
  type CompactCheckpointRecord,
  type CompactRecord,
  type CompactTrigger,
  type ContextUsageSnapshot,
  type LiveContextSnapshotInput,
  type TaskRecord,
  type StoredMessage,
  type ResourceSnapshotSummary,
  type ToolCallRecord,
} from "@codexlike/agent-core/node";

/** /status 展示的任务状态（工单 07；审批模式自工单 04 起显示真实档位） */
export interface TaskStatusInfo {
  /** 最近一次发送消息所用模型 */
  model: string | null;
  providerProfileName: string | null;
  /**
   * 统一口径上下文用量（ADR 0047）：以最近一次主执行模型真实 inputTokens 为锚点并叠加增量，
   * 无锚点/检查点后/资源或工具表变更时回退含系统提示与工具定义的全量估算。
   * 供 /status、输入框工具栏指示器与高水位告警共同消费。
   */
  estimatedContextTokens: number;
  /** 统一口径上下文用量明细快照（含校准/估算来源与开销拆分，ADR 0047） */
  contextUsage?: ContextUsageSnapshot;
  /**
   * 最近一次发送消息所用模型的上下文窗口（tokens，来自 Provider Profile 的可选配置）；
   * Profile 未配置或已删除时为 null——UI 按 agent-core 默认值（128k）计算告警阈值。
   */
  contextWindowTokens: number | null;
  /** 进入上下文估算的消息条数（user + assistant + compact-summary） */
  messageCount: number;
  /**
   * 任务用量（GLOSSARY「任务用量」，ADR 0029）：任务诞生起累计的真实 usage
   * （非估算）——input/output 为任务总量（子代理并入），subagent* 为其中子代理
   * 份额；旧库/新建任务四列缺失等价 0（不回补估算）。
   */
  usage: {
    inputTokens: number;
    outputTokens: number;
    subagentInputTokens: number;
    subagentOutputTokens: number;
  };
  /** AGENTS.md 来源摘要；未发现任何文件为 null */
  agentsMd: { sources: string[]; truncated: boolean } | null;
  /** 当前运行快照或下轮预览；不包含技能正文。 */
  resources?: ResourceSnapshotSummary;
  resourcePhase?: "active" | "preview";
  /** 最近完成轮的审计摘要，不计入当前上下文用量。 */
  lastResources?: ResourceSnapshotSummary | null;
  /** /compact 或自动压缩标记（最近一次检查点/压缩记录）；从未压缩为 null */
  compacted: {
    at: string;
    /** 触发方式（自动 / 手动）；升级前旧版 compact_records 无此字段 */
    trigger?: CompactTrigger;
    messagesCompacted: number;
    stats?: CompactRecord["stats"];
  } | null;
  /** 审批模式：ask / assist / full-access */
  approvalMode: ApprovalMode;
}

/**
 * 组装 /status 数据（纯函数，输入来自持久层与 AGENTS.md 发现）。
 */
export function buildTaskStatus(input: {
  record: TaskRecord;
  messages: StoredMessage[];
  /** 双坐标压缩检查点列表（ADR 0047）；存在时按最新检查点组装有效上下文口径 */
  checkpoints?: CompactCheckpointRecord[];
  /** 工具调用记录（存在检查点时用于保留轮次工具轨迹简表与工作计划快照） */
  toolCalls?: ToolCallRecord[];
  /** 宿主活跃现场快照输入（存在检查点时计入有效上下文估算） */
  liveSnapshot?: LiveContextSnapshotInput;
  /** 统一口径上下文用量快照（来自 TaskManager.contextUsage；存在时与 /status、底栏完全同源） */
  contextUsage?: ContextUsageSnapshot;
  agentsMd?: AgentsMdDiscovery;
  resources?: ResourceSnapshotSummary;
  resourcePhase?: "active" | "preview";
  /** 最近完成轮的审计摘要，不计入当前上下文用量。 */
  lastResources?: ResourceSnapshotSummary | null;
  providerProfileName: string | null;
  /** 最近一次发送消息所用 Profile 的上下文窗口（未配置/无 Profile 传 null） */
  contextWindowTokens?: number | null;
  /** 最近一次 compact 记录（listCompacts 末条）；未压缩传 null */
  latestCompact: CompactRecord | null;
}): TaskStatusInfo {
  const {
    record,
    messages,
    resources,
    checkpoints = [],
    toolCalls = [],
  } = input;
  const agentsMd = input.agentsMd ?? {
    sections: [],
    combined: "",
    truncated: false,
  };
  const sources =
    resources?.catalog.agents.sources.map((source) => source.path) ??
    agentsMd.sections.map((section) => section.path);
  const resourceTokens =
    resources?.estimatedTokens ?? estimateTokens(agentsMd.combined);
  /**
   * 进入上下文估算的消息：存在双坐标检查点时从最新检查点组装（检查点摘要 +
   * 活跃现场快照 + 保留区间及其工具轨迹简表）；无检查点时兼容旧库
   * compact-summary 与普通对话（error 提示不进模型上下文，也不计入）。
   */
  let fallbackEstimated: number;
  let messageCount: number;
  let fallbackMessagesTokens: number;
  if (checkpoints.length > 0) {
    const assembled = assembleCheckpointModelContext({
      messages,
      checkpoints,
      toolCalls,
      liveSnapshot: input.liveSnapshot,
    });
    fallbackMessagesTokens = estimateAssembledHistoryTokens(assembled);
    fallbackEstimated = resourceTokens + fallbackMessagesTokens;
    messageCount = assembled.retainedMessages.length + 1;
  } else {
    const contextMessages = messages.filter(
      (message) =>
        message.role === "user" ||
        message.role === "assistant" ||
        message.role === "compact-summary" ||
        message.role === "goal-continuation"
    );
    fallbackMessagesTokens = contextMessages.reduce(
      (sum, message) =>
        sum + estimateTokens(composeStoredMessageContent(message)),
      0
    );
    fallbackEstimated = resourceTokens + fallbackMessagesTokens;
    messageCount = contextMessages.length;
  }

  const contextUsage: ContextUsageSnapshot = input.contextUsage ?? {
    tokens: fallbackEstimated,
    source: "estimated",
    anchorInputTokens: null,
    estimatedTokens: fallbackEstimated,
    overheadTokens: resourceTokens,
    messagesTokens: fallbackMessagesTokens,
  };
  const estimated = contextUsage.tokens;

  const latestCheckpoint =
    checkpoints.length === 0 ? null : checkpoints[checkpoints.length - 1]!;
  const latestLegacy = input.latestCompact;
  const compacted: TaskStatusInfo["compacted"] =
    latestCheckpoint !== null &&
    (latestLegacy === null ||
      latestCheckpoint.createdAt >= latestLegacy.createdAt)
      ? {
          at: latestCheckpoint.createdAt,
          trigger: latestCheckpoint.trigger,
          messagesCompacted: latestCheckpoint.messagesCompacted,
          stats: {
            keptRounds: latestCheckpoint.keptRounds,
            historyTokensBefore: latestCheckpoint.contextTokensBefore,
            historyTokensAfter: latestCheckpoint.contextTokensAfter,
          },
        }
      : latestLegacy === null
        ? null
        : {
            at: latestLegacy.createdAt,
            messagesCompacted: latestLegacy.messagesCompacted,
            ...(latestLegacy.stats && {
              stats: latestLegacy.stats,
            }),
          };

  const mainInputTokens = record.mainInputTokens ?? 0;
  const mainOutputTokens = record.mainOutputTokens ?? 0;
  const subagentInputTokens = record.subagentInputTokens ?? 0;
  const subagentOutputTokens = record.subagentOutputTokens ?? 0;

  return {
    model: record.model,
    providerProfileName: input.providerProfileName,
    estimatedContextTokens: estimated,
    contextUsage,
    contextWindowTokens: input.contextWindowTokens ?? null,
    messageCount,
    usage: {
      inputTokens: mainInputTokens + subagentInputTokens,
      outputTokens: mainOutputTokens + subagentOutputTokens,
      subagentInputTokens,
      subagentOutputTokens,
    },
    agentsMd:
      sources.length === 0
        ? null
        : {
            sources,
            truncated:
              resources?.catalog.agents.truncated ?? agentsMd.truncated,
          },
    ...(resources === undefined
      ? {}
      : {
          resources,
          resourcePhase: input.resourcePhase ?? "preview",
          lastResources: input.lastResources ?? null,
        }),
    compacted,
    approvalMode: record.approvalMode,
  };
}
