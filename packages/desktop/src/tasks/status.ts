import {
  assembleCheckpointModelContext,
  composeStoredMessageContent,
  estimateAssembledHistoryTokens,
  estimateTokens,
  type AgentsMdDiscovery,
  type ApprovalMode,
  type CompactCheckpointRecord,
  type CompactRecord,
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
   * 上下文 token 用量估算：规范、技能索引与本轮已加载文本 + user/assistant 消息
   * （error 提示不进模型上下文，也不计入）。估算函数与 compact（工单 08）共用。
   * 压缩后为压缩后用量（compact-summary 摘要按上下文消息计入）。
   */
  estimatedContextTokens: number;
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
  /** /compact 已压缩标记（最近一次压缩）；从未压缩为 null（工单 08） */
  compacted: {
    at: string;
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
  let estimated: number;
  let messageCount: number;
  if (checkpoints.length > 0) {
    const assembled = assembleCheckpointModelContext({
      messages,
      checkpoints,
      toolCalls,
      liveSnapshot: input.liveSnapshot,
    });
    estimated = resourceTokens + estimateAssembledHistoryTokens(assembled);
    messageCount = assembled.retainedMessages.length + 1;
  } else {
    const contextMessages = messages.filter(
      (message) =>
        message.role === "user" ||
        message.role === "assistant" ||
        message.role === "compact-summary" ||
        message.role === "goal-continuation"
    );
    estimated =
      resourceTokens +
      contextMessages.reduce(
        (sum, message) =>
          sum + estimateTokens(composeStoredMessageContent(message)),
        0
      );
    messageCount = contextMessages.length;
  }

  const mainInputTokens = record.mainInputTokens ?? 0;
  const mainOutputTokens = record.mainOutputTokens ?? 0;
  const subagentInputTokens = record.subagentInputTokens ?? 0;
  const subagentOutputTokens = record.subagentOutputTokens ?? 0;

  return {
    model: record.model,
    providerProfileName: input.providerProfileName,
    estimatedContextTokens: estimated,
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
    compacted:
      input.latestCompact === null
        ? null
        : {
            at: input.latestCompact.createdAt,
            messagesCompacted: input.latestCompact.messagesCompacted,
            ...(input.latestCompact.stats && {
              stats: input.latestCompact.stats,
            }),
          },
    approvalMode: record.approvalMode,
  };
}
