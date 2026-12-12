import {
  parseCollaborationMode,
  type CollaborationMode,
} from "./collaboration-mode";
import { randomUUID } from "node:crypto";

import {
  streamText,
  type LanguageModel,
  type ModelMessage,
  type ToolModelMessage,
  type ToolResultPart,
} from "ai";

import {
  assembleCheckpointModelContext,
  formatLiveContextSnapshot,
  type LiveContextSnapshotInput,
} from "../context/checkpoint-context";
import {
  createContextUsageTracker,
  estimateModelMessageTokens,
  estimateModelMessagesTokens,
  normalizeAutoCompactThresholdPercent,
  resolveAutoCompactThresholdTokens,
  shouldTriggerAutoCompact,
  type ContextUsageSnapshot,
} from "../context/context-usage";
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from "../context/context-warning";
import {
  composeStoredMessageContent,
  projectMcpResourceMessage,
} from "../context/stored-message";
import type { TerminalSessionRecord } from "../terminal/types";
import { createInteractionController } from "../interaction/controller";
import { createEventBuffer } from "../interaction/event-buffer";
import { createQuestionsTool } from "../interaction/questions";
import type {
  InteractionRecord,
  InteractionRequest,
} from "../interaction/types";
import { extractSkillNames } from "../composer/skill-reference";
import type {
  AgentResourceSnapshot,
  ResourceSnapshotSummary,
  TaskResourceState,
} from "../context/resource-types";
import {
  createLanguageModelFromProfile,
  parseThinkingEffort,
  type CreateLanguageModelOptions,
  type ThinkingEffort,
} from "../provider/language-model";
import type { ProviderProfile } from "../provider/provider-profile";
import {
  findModelEntryOf,
  resolveContextWindowOf,
  resolveModelOf,
} from "../provider/provider-profile";
import { runTool, toModelTools } from "../tools/registry";
import {
  captureToolResult,
  createReadToolResultTool,
  startToolResultCapture,
  previewToolArguments,
} from "../tools/result-snapshot";
import type {
  ToolCallRecord,
  ToolDefinition,
  ToolResult,
} from "../tools/types";
import { createUpdatePlanTool } from "../tools/update-plan";

import {
  decideApproval,
  type ApprovalDecision,
  type ApprovalMode,
  type ApprovalRequest,
} from "./approval";
import {
  compactHistory,
  formatPriorHistoryForCompactor,
  prepareCompactHistory,
  type CompactHistory,
} from "./compact";
import { describeModelError, isAbortLike } from "./errors";
import {
  ContextOverflowError,
  createTurnAutoCompactController,
  deterministicEmergencySlim,
  flattenTurnMessages,
  type TurnContextState,
  type TurnToolRound,
  type TurnToolRoundCallMeta,
} from "./turn-auto-compact";
import type { TaskPersistence } from "./persistence";
import { settleTaskUsage } from "./usage";
import {
  createSubagentOrchestrator,
  type SubagentOrchestrator,
  type SubagentsConfig,
} from "./subagent";
import {
  assembleMainTaskTools,
  buildTaskLiveSnapshot,
  computeMainTaskOverhead,
  resolveTaskCollaborationMode,
} from "./task-context-assembly";
import {
  DEFAULT_AUTO_COMPACT_ENABLED,
  DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT,
  DEFAULT_COMPACT_KEEP_ROUNDS,
  DEFAULT_MAX_TOOL_ROUNDS,
  DEFAULT_MODEL_MAX_RETRIES,
} from "./execution-settings";
import type {
  CompactCheckpointRecord,
  CompactResult,
  MentionAttachment,
  TaskEvent,
  TaskRecord,
  StoredMessage,
} from "./types";

/** 发送消息的输入：文本 + 本条消息使用的 Provider Profile（模型选择器「对下一条生效」） */
export interface SendMessageOptions {
  text: string;
  profile: ProviderProfile;
  /**
   * 本条消息使用的具体模型（票 02，ADR 0024 二元组）：经 resolveModelOf
   * 归一——缺省（新建任务默认）或已从 Profile 列表删除（存量记录失效）
   * 回退列表第一项；归一结果随任务落库（TaskRecord.model）并传给
   * languageModelFor（options.model）。本回合（含工具多轮）全程复用。
   */
  model?: string;
  /** @引用 的工作区文件；内容附加进本条消息的模型上下文（落库与回显保持原文） */
  mcpResources?: import("./types").McpResourceAttachment[];
  mentions?: MentionAttachment[];
  /**
   * 思考档位（GLOSSARY「思考档位」）：发送入口固定快照，本条消息的全部工具轮次
   * 复用同一档位；缺省按 auto 处理（未传该字段的既有调用方不受影响）。
   */
  collaborationMode?: CollaborationMode;
  thinkingEffort?: ThinkingEffort;
  /** 宿主在接收发送时固定；缺省取任务的下次发送偏好。 */
  approvalMode?: ApprovalMode;
  /**
   * 内部输入（目标模式的续跑轮，ADR 0035）：text 是宿主构造的续跑指令而非
   * 用户发言——进入模型上下文（user 角色）并随任务落库为 goal-continuation
   * 角色，但不发 user-message 事件（消息流不产生用户气泡），改发
   * goal-continuation 事件。轮内的工具、审批、中断与普通回合完全相同。
   */
  goalContinuation?: true;
  /** 中断信号：中断后已生成的部分文本保留为助手消息 */
  signal?: AbortSignal;
}

export interface CreateAgentTaskOptions {
  /** 任务记录（新建写入或恢复读出，由调用方负责持久化） */
  record: TaskRecord;
  persistence: TaskPersistence;
  /** 恢复任务时传入既有消息；新任务为空 */
  history?: StoredMessage[];
  /** AGENTS.md 等组装的系统提示；空串/省略时不注入 system 角色 */
  systemPrompt?: string;
  /** 每条消息互斥内创建资源快照；正文与工具加载状态仅本轮有效。 */
  resources?: () => AgentResourceSnapshot;
  /**
   * Provider Profile → 语言模型 的工厂；测试注入 mock，默认走 OpenAI 兼容构造。
   * options 携带本条消息的思考档位快照（sendMessage 入口固定，逐轮构造时传入；
   * compact 等辅助调用传空对象 = 不附加控制参数）。
   */
  languageModelFor?: (
    profile: ProviderProfile,
    options: CreateLanguageModelOptions
  ) => LanguageModel;
  /**
   * 任务可用的工具（spec「工具注册表」）。空数组或缺省 = 纯对话（02 的行为）。
   * 支持工厂函数：每条消息发送时逐次解析——设置页对 MCP 工具的启停、
   * server 连接状态变化对后续消息即时生效（工单 12），无需重建任务。
   * 工具执行前经审批门（GLOSSARY「审批模式」）：ask 全询问、assist 仅风险命令审批、
   * full-access 全放行（见 decideApproval）。
   */
  tools?: ToolDefinition[] | (() => ToolDefinition[]);
  /**
   * 工具结果的图片附件（截图）是否回填模型（工单 11）：true（默认）作为 image 内容块
   * 附给多模态端点；false 纯文本降级（output 内已含文件路径说明，模型仍可工作）。
   */
  attachToolImages?: boolean;
  /**
   * 子代理编排配置（工单 13，GLOSSARY「子代理」）：传入即向工具表追加 spawn_subagent。
   * 子代理：独立上下文、完整工具集（剔除 spawn_subagent 防递归）、并发上限（超出的
   * 委派 FIFO 排队）；子代理工具调用同样过当前审批模式；报告以工具结果回流主任务。
   */
  subagents?: SubagentsConfig;
  /**
   * 主任务工具轮次上限的逐次解析取值函数（执行设置 ADR 0017，GLOSSARY「工具轮次」；
   * 先例为子代理并发设置的 resolver 范式，agent-core 不依赖任何存储实现）。
   * 每个回合（sendMessage）开始时读取一次并快照——进行中回合不受中途调小影响，
   * 下一次发送按当时值重新解析；未注入（纯对话/测试）用 DEFAULT_MAX_TOOL_ROUNDS。
   * 宿主保证返回合法值（设置层校验 10–1000），agent-core 不重复校验。
   */
  toolRoundsLimit?: () => number;
  /**
   * /compact 保留最近原始对话轮数的逐次解析取值函数（执行设置票 03，ADR 0017，
   * GLOSSARY「执行设置」；先例为主任务 toolRoundsLimit 的 resolver 范式，
   * agent-core 不依赖任何存储实现）。compact 无「进行中」状态：每次执行
   * /compact 时读取一次（逐次读取，无回合快照语义）——下次压缩立即采用新值。
   * 未注入用 DEFAULT_COMPACT_KEEP_ROUNDS；宿主保证返回合法值（设置层校验
   * 1–10），agent-core 不重复校验。
   */
  compactKeepRounds?: () => number;
  /**
   * 模型请求重试次数的逐次解析取值函数（GLOSSARY「执行设置」，ADR 0024
   * 「重试不做 failover」；先例为 toolRoundsLimit 的 resolver 范式，agent-core
   * 不依赖任何存储实现）。作用于任务的全部模型请求：对话每个回合（sendMessage）
   * 开始时读取一次并快照（进行中回合不受中途调整影响，下一次发送按当时值重新
   * 解析），compact 每次执行时读取（无「进行中」状态，下次压缩立即采用新值）。
   * 未注入用 DEFAULT_MODEL_MAX_RETRIES（=2，与 SDK 默认一致）；宿主保证返回
   * 合法值（设置层校验 0–10），agent-core 不重复校验。
   */
  modelMaxRetries?: () => number;
  /**
   * 自动压缩开关的逐次解析取值函数（ADR 0047，局部修订 ADR 0017）：
   * 供主任务跨轮与单回合工具循环在每次模型调用前低开销查询（不跨 IPC）。
   * 未注入默认 true（DEFAULT_AUTO_COMPACT_ENABLED）。
   */
  autoCompactEnabled?: () => boolean;
  /**
   * 自动压缩触发水位的逐次解析取值函数（百分比整数 50–95，默认 80）：
   * 每次模型调用前低开销查询，与模型上下文窗口相乘确定触发线。
   */
  autoCompactThresholdPercent?: () => number;
  /** 宿主存活终端会话查询口（检查点活跃现场快照用；缺省回退持久层 terminal_sessions） */
  runningTerminals?: () => TerminalSessionRecord[];
  /** 初始审批模式（缺省用 record.approvalMode） */
  approvalMode?: ApprovalMode;
  /** 时间与 id 生成注入（测试用固定值） */
  now?: () => string;
  generateId?: () => string;
}

export interface AgentTask {
  readonly id: string;
  readonly pendingInteractions: InteractionRecord[];
  respondInteraction(requestId: string, response: unknown): boolean;
  cancelInteractions(reason: string): void;
  /** 任务记录快照（可序列化；最新状态以 TaskManager.list 为准） */
  readonly record: TaskRecord;
  /** 当前运行快照实时摘要与最近一轮摘要；不包含正文，不随持久化恢复。 */
  readonly resourceState: TaskResourceState;
  /**
   * 统一口径上下文用量（ADR 0047）：以最近一次主执行模型真实 inputTokens 为锚点并叠加增量，
   * 首次调用前、生成新检查点后或系统资源/工具表变更时回退含系统提示与工具定义的全量估算。
   * 低开销同步读取，供自动压缩判断、/status、检查点前后统计与输入框指示器共用。
   */
  contextUsage(options?: {
    resourceSnapshot?: AgentResourceSnapshot;
  }): ContextUsageSnapshot;
  /**
   * 全部等待用户审批的请求（主任务与子代理并行等待时可能多个）。
   * UI 切回任务时据此恢复审批卡片。
   */
  readonly pendingApprovals: ApprovalRequest[];
  /** 第一个等待中的审批请求；无等待时为 null（向后兼容的单值视图） */
  readonly pendingApproval: ApprovalRequest | null;
  /**
   * 切换审批模式（三档，随时可调）：只对下一次发送生效。
   * 持久化由调用方（TaskManager）负责。
   */
  setApprovalMode(mode: ApprovalMode): void;
  /** 先持久化再撤销实时任务授权；失败不改变内存。 */
  revokeAutoApprove(): void;
  /**
   * 响应等待中的审批请求（审批卡片三键）：
   * - approve：本次执行；reject：拒绝并回填模型；always：兼容旧入口，仅批准本次。
   * 没有等待中的请求或 id 不匹配时返回 false。
   */
  respondApproval(requestId: string, decision: ApprovalDecision): boolean;
  /**
   * 发送一条用户消息并流式聚合模型回复为任务事件流。
   * 模型可多轮调用工具：每轮 tool-call → 审批门（可能发 interaction-request 并暂停等待
   * respondInteraction 唤醒）→ 执行（tool-result 事件）→ 结果回填继续生成，直到最终文本回复。
   * 单任务同一时刻只允许一个流（并发发送直接抛错）；
   * 出错时发 error 事件（中文提示，落库为 error 消息），任务保持可用。
   */
  sendMessage(options: SendMessageOptions): AsyncIterable<TaskEvent>;
  /**
   * /compact 手动压缩（ADR 0047，GLOSSARY「Compact」「压缩检查点」）：
   * 用当前模型把较早历史与工具轨迹归纳为四栏结构化交接摘要，追加写入双坐标压缩检查点
   * （原始消息与工具调用零删除、零改标归档）；保留最近若干轮原始对话（按压缩后安全预算自适应降级）。
   * 失败或中断不写入检查点、不插入伪造助手消息；与 sendMessage 共享互斥。
   */
  compact(options: {
    profile: ProviderProfile;
    /** 压缩所用模型（票 02 二元组）；缺省/失效回退 Profile 列表第一项 */
    model?: string;
    /** 手动 /compact <重点保留说明> 传入的定向保留偏好 */
    focus?: string;
    signal?: AbortSignal;
  }): Promise<CompactResult>;
}

/**
 * 工具结果 → 回填模型的 output（工单 11）：默认带图片附件（content 块 = 文本 +
 * file 图片，OpenAI 兼容端点转 image_url）；attachToolImages=false 或无图时纯文本
 * （降级路径依然可工作：output 文本含截图文件路径与说明）。
 */
function toolResultOutput(
  result: ToolResult,
  attachImages: boolean
): Pick<ToolResultPart, "output"> {
  if (attachImages && result.images !== undefined && result.images.length > 0) {
    return {
      output: {
        type: "content",
        value: [
          { type: "text", text: result.output },
          ...result.images.map((image) => ({
            type: "file" as const,
            data: { type: "data" as const, data: image.data },
            mediaType: image.mediaType,
          })),
        ],
      },
    };
  }
  return { output: { type: "text", value: result.output } };
}

/** /compact 保留的最近原始对话轮数默认值迁至 execution-settings.ts（执行设置票 03 单一来源） */

/** 从工具参数中安全读取 command 字段（run_terminal_command 的命令原文） */
function commandOfToolInput(input: unknown): string | undefined {
  if (typeof input === "object" && input !== null && "command" in input) {
    const value = (input as Record<string, unknown>).command;
    if (typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

/** 创建任务对象（纯 agent-core，不依赖 Electron；持久化经接口注入） */
export function createAgentTask(options: CreateAgentTaskOptions): AgentTask {
  const { record, persistence } = options;
  // 任务按进入顺序保存完整消息历史（非破坏性，ADR 0047）；每次发送与压缩按持久层最新检查点组装上下文。
  const allMessages: StoredMessage[] = (
    options.history ?? persistence.listMessages(record.id)
  ).map((message) => structuredClone(message));
  const systemPrompt = options.systemPrompt ?? "";
  const modelFor = options.languageModelFor ?? createLanguageModelFromProfile;
  const now = options.now ?? (() => new Date().toISOString());
  const generateId = options.generateId ?? randomUUID;
  const attachToolImages = options.attachToolImages ?? true;

  function buildLiveSnapshot(
    priorMessagesForPlan: readonly StoredMessage[],
    toolCalls: readonly ToolCallRecord[]
  ): LiveContextSnapshotInput {
    return buildTaskLiveSnapshot({
      taskId: record.id,
      persistence,
      messages: priorMessagesForPlan,
      toolCalls,
      runningTerminals: options.runningTerminals?.(),
    });
  }

  // 审批状态（GLOSSARY「审批模式」）：模式随时可切（只对下一次发送生效）。
  // autoApprove 独立实时读取；遗留 always 仅批准本次，任务授权必须来自有效 scope: task 响应。
  // waiter 表（工单 13）：主任务与多个子代理可能并行等待审批，按 requestId 路由。
  let nextApprovalMode =
    options.approvalMode ?? record.approvalMode ?? "assist";
  let approvalMode = nextApprovalMode;
  // 主任务流的中断信号（子代理审批等待与之贯通；每次 sendMessage 更新）
  let activeSignal: AbortSignal | undefined;
  let currentResources: AgentResourceSnapshot | undefined;
  let lastResources: ResourceSnapshotSummary | null = null;
  let lastCollaborationMode: CollaborationMode = resolveTaskCollaborationMode(
    persistence,
    record.id,
    allMessages
  );
  let lastResourceSystemPrompt = "";
  let lastResourceTools: ToolDefinition[] = [];
  const contextUsageTracker = createContextUsageTracker();
  let activeTurnContext: {
    pending: ModelMessage[];
    overheadTokens: number;
    overheadSignature: string;
    checkpointId: string | null;
  } | null = null;
  let activeController: AbortController | undefined;
  let mcpSessionController = new AbortController();
  let terminated = false;
  let activeUser: StoredMessage | undefined;
  let activeUserContext: ModelMessage | undefined;
  const events = createEventBuffer<TaskEvent>();
  const interactions = createInteractionController({
    persistence,
    now,
    emit: (event) => events.push(event),
    autoApprove: () => record.autoApprove === true,
    autoApproved() {
      record.autoApprove = true;
      events.push({
        type: "task-auto-approve-changed",
        taskId: record.id,
        autoApprove: true,
      });
    },
    waiting(waiting, persisted) {
      record.status = waiting ? "waiting-user" : "streaming";
      // 批量授权事务已保存状态；提交后只更新内存，避免第二次写库失败造成部分放行。
      if (persisted) return;
      persistence.updateTask(record.id, {
        status: record.status,
        updatedAt: now(),
      });
    },
    answered(snapshot) {
      if (!activeUser || !activeUserContext) return;
      (activeUser.questionAnswers ??= []).push(snapshot);
      activeUserContext.content = composeStoredMessageContent(activeUser);
    },
  });
  function pendingApprovalList(): ApprovalRequest[] {
    return interactions.pending.flatMap(({ request }) =>
      request.kind === "approval"
        ? [
            {
              id: request.id,
              taskId: request.taskId,
              toolName: request.toolName,
              command: request.command,
              commandWord: request.commandWord,
              createdAt: request.createdAt,
              ...(request.source.kind === "subagent"
                ? { subagentId: request.source.subagentId }
                : {}),
            },
          ]
        : []
    );
  }
  function requestInteraction(
    request:
      | Omit<
          Extract<InteractionRequest, { kind: "mcp-form" }>,
          "id" | "taskId" | "turnId" | "createdAt"
        >
      | Omit<
          Extract<InteractionRequest, { kind: "mcp-url" }>,
          "id" | "taskId" | "turnId" | "createdAt"
        >
      | Omit<
          Extract<InteractionRequest, { kind: "questions" }>,
          "id" | "taskId" | "turnId" | "createdAt"
        >
      | Omit<
          Extract<InteractionRequest, { kind: "approval" }>,
          "id" | "taskId" | "turnId" | "createdAt"
        >,
    interactionSignal?: AbortSignal
  ) {
    if (!activeUser || terminated)
      return Promise.resolve<InteractionRecord>({
        request: {
          ...request,
          id: generateId(),
          taskId: record.id,
          turnId: activeUser?.id ?? "",
          createdAt: now(),
        },
        status: "cancelled",
        response: null,
        resolvedAt: now(),
        cancelReason: "本轮已结束",
      });
    return interactions.request(
      {
        ...request,
        id: generateId(),
        taskId: record.id,
        turnId: activeUser.id,
        createdAt: now(),
      },
      interactionSignal && activeSignal
        ? AbortSignal.any([interactionSignal, activeSignal])
        : (interactionSignal ?? activeSignal)
    );
  }
  const questionsTool = createQuestionsTool((questions, toolCallId) =>
    requestInteraction({
      kind: "questions",
      questions,
      toolCallId,
      source: { kind: "main" },
    })
  );
  // 工作计划工具（ADR 0016）：无外部依赖——状态即工具调用记录本身
  const planTool = createUpdatePlanTool();
  let orchestrator: SubagentOrchestrator | null = null;
  if (options.subagents !== undefined) {
    const subagentsConfig: SubagentsConfig = {
      ...options.subagents,
      autoCompactEnabled:
        options.subagents.autoCompactEnabled ?? options.autoCompactEnabled,
      autoCompactThresholdPercent:
        options.subagents.autoCompactThresholdPercent ??
        options.autoCompactThresholdPercent,
    };
    orchestrator = createSubagentOrchestrator(subagentsConfig, {
      taskId: record.id,
      workspacePath: record.workspacePath,
      persistence,
      approvalMode: () => approvalMode,
      resources: () => currentResources,
      requestInteraction,
      emit: (event) => events.push(event),
      now,
      generateId,
    });
  }

  const readToolResultTool = createReadToolResultTool(persistence, record.id);

  // 工具表：宿主工具（工单 12 逐条消息解析）+ 内置/子代理/资源工具（与冷态估算共享同一装配）
  function resolveBaseTools(): ToolDefinition[] {
    return typeof options.tools === "function"
      ? options.tools()
      : (options.tools ?? []);
  }

  function buildToolsMap(
    resourceTools: readonly ToolDefinition[],
    strictConflicts: boolean
  ): Map<string, ToolDefinition> {
    return assembleMainTaskTools({
      baseTools: resolveBaseTools(),
      questionsTool,
      planTool,
      readToolResultTool,
      subagentTool: orchestrator?.tool,
      resourceTools,
      strictConflicts,
    });
  }

  function computeOverhead(params: {
    resourceSystemPrompt: string;
    explicitBody?: string;
    collaborationMode: CollaborationMode;
    toolsByName: ReadonlyMap<string, ToolDefinition>;
  }) {
    return computeMainTaskOverhead({
      baseSystemPrompt: systemPrompt,
      resourceSystemPrompt: params.resourceSystemPrompt,
      explicitBody: params.explicitBody,
      collaborationMode: params.collaborationMode,
      toolsByName: params.toolsByName,
      subagentTool: orchestrator?.tool,
    });
  }

  function measureContextUsage(query?: {
    resourceSnapshot?: AgentResourceSnapshot;
  }): ContextUsageSnapshot {
    if (activeTurnContext !== null) {
      const messagesTokens = estimateModelMessagesTokens(
        activeTurnContext.pending
      );
      return contextUsageTracker.measure({
        overheadTokens: activeTurnContext.overheadTokens,
        overheadSignature: activeTurnContext.overheadSignature,
        messagesTokens,
        checkpointId: activeTurnContext.checkpointId,
      });
    }

    const resourceSystemPrompt =
      query?.resourceSnapshot?.systemPrompt ?? lastResourceSystemPrompt;
    const resourceTools = query?.resourceSnapshot
      ? query.resourceSnapshot.createExecution("main").tools
      : lastResourceTools;
    const toolsByName = buildToolsMap(resourceTools, false);
    const overhead = computeOverhead({
      resourceSystemPrompt,
      collaborationMode: lastCollaborationMode,
      toolsByName,
    });
    const checkpoints = persistence.listCompactCheckpoints(record.id);
    const persistedToolCalls = persistence.listToolCalls(record.id);
    const assembled = assembleCheckpointModelContext({
      messages: allMessages,
      checkpoints,
      toolCalls: persistedToolCalls,
      liveSnapshot: buildLiveSnapshot(allMessages, persistedToolCalls),
    });
    const messagesTokens = estimateModelMessagesTokens(assembled.modelMessages);
    return contextUsageTracker.measure({
      overheadTokens: overhead.overheadTokens,
      overheadSignature: overhead.overheadSignature,
      messagesTokens,
      checkpointId: assembled.latestCheckpoint?.id ?? null,
    });
  }

  let busy = false;

  return {
    id: record.id,
    record,
    get resourceState() {
      return {
        active: currentResources?.summary() ?? null,
        last: lastResources,
      };
    },
    contextUsage: measureContextUsage,
    get pendingApprovals() {
      return pendingApprovalList();
    },
    get pendingApproval() {
      return pendingApprovalList()[0] ?? null;
    },

    setApprovalMode(mode) {
      nextApprovalMode = mode;
      record.approvalMode = mode;
    },

    revokeAutoApprove() {
      persistence.updateTask(record.id, { autoApprove: false });
      record.autoApprove = false;
      events.push({
        type: "task-auto-approve-changed",
        taskId: record.id,
        autoApprove: false,
      });
    },

    get pendingInteractions() {
      return interactions.pending;
    },
    respondInteraction: (id, response) => interactions.respond(id, response),
    cancelInteractions(reason) {
      mcpSessionController.abort();
      try {
        interactions.cancel(reason);
      } finally {
        if (busy) {
          terminated = true;
          record.status = "idle";
          try {
            persistence.updateTask(record.id, {
              status: "idle",
              updatedAt: now(),
            });
          } finally {
            activeController?.abort();
          }
        }
      }
    },
    respondApproval(requestId, decision) {
      if (!pendingApprovalList().some((request) => request.id === requestId))
        return false;
      return interactions.respond(requestId, {
        kind: "approval",
        decision: decision === "always" ? "approve" : decision,
      });
    },

    async *sendMessage({
      text,
      profile,
      model: requestedModel,
      mentions,
      mcpResources,
      collaborationMode: requestedCollaborationMode,
      thinkingEffort,
      approvalMode: requestedApprovalMode,
      goalContinuation = false,
      signal,
    }) {
      if (busy) {
        throw new Error("上一条消息仍在回复中，请等待完成后再发送");
      }
      // 任务级模型解析（票 02）：本条消息的二元组在此归一——缺省与失效
      // （已从 Profile 列表删除）一律回退列表第一项（ADR 0024，无「默认
      // 模型」跟随概念），本回合全部轮次与子代理「同主模型」回退均用它。
      const model = resolveModelOf(profile, requestedModel);
      // 思考档位快照（spec「生效边界」）：发送入口一次性固定，未传等价 auto；
      // 枚举外的值在此拒绝——不把伪造控制值发往服务端（与 provider 工厂同一校验）
      const collaborationMode = parseCollaborationMode(
        requestedCollaborationMode
      );
      const effort = parseThinkingEffort(thinkingEffort);
      // 工具轮次上限快照（执行设置 ADR 0017）：回合开始时读取一次——进行中回合
      // 不受中途调小影响，下一次发送按当时值重新解析；未注入用默认 200
      const toolRoundsLimit =
        options.toolRoundsLimit?.() ?? DEFAULT_MAX_TOOL_ROUNDS;
      // 模型请求重试次数快照（GLOSSARY「执行设置」，ADR 0024）：回合开始时读取
      // 一次——本回合全部 streamText（含工具多轮）与失败文案用同一值；进行中
      // 回合不受中途调整影响，下一次发送按当时值重新解析
      const modelMaxRetries =
        options.modelMaxRetries?.() ?? DEFAULT_MODEL_MAX_RETRIES;
      // 每次发送冻结主执行及其子代理的权限与模型，偏好修改只用于下次发送。
      approvalMode = requestedApprovalMode ?? nextApprovalMode;
      profile = { ...profile };
      busy = true;
      // 主任务流的中断信号：子代理运行与审批等待与之贯通（中断一并中止，工单 13）
      terminated = false;
      activeController = new AbortController();
      const upstreamSignal = signal;
      if (mcpSessionController.signal.aborted)
        mcpSessionController = new AbortController();
      const onAbort = () => {
        mcpSessionController.abort();
        activeController?.abort();
      };
      upstreamSignal?.addEventListener("abort", onAbort, { once: true });
      if (upstreamSignal?.aborted) onAbort();
      signal = activeController.signal;
      activeSignal = signal;
      try {
        const snapshot = (currentResources = options.resources?.());
        const execution = snapshot?.createExecution("main");
        // 显式引用全部验证成功后才落库用户消息；正文只进入本轮 system，不污染历史。
        const explicitBody =
          execution?.loadExplicit(extractSkillNames(text)) ?? "";
        // 首次上下文估算与逐次模型请求均解析工具；资源工具重名必须显式拒绝。
        let toolsByName = buildToolsMap(execution?.tools ?? [], true);
        let turnOverhead = computeOverhead({
          resourceSystemPrompt: snapshot?.systemPrompt ?? "",
          explicitBody,
          collaborationMode,
          toolsByName,
        });
        let turnSystemPrompt = turnOverhead.turnSystemPrompt;
        lastCollaborationMode = collaborationMode;
        lastResourceSystemPrompt = snapshot?.systemPrompt ?? "";
        lastResourceTools = execution?.tools ?? [];
        let modelTools =
          toolsByName.size > 0
            ? toModelTools([...toolsByName.values()])
            : undefined;

        // 模型选择对本次及后续消息生效，落库（二元组：Profile + 归一后的具体模型）
        persistence.updateTask(record.id, {
          providerProfileId: profile.id,
          model,
          status: "streaming",
          updatedAt: now(),
        });

        const makeImageBudget = () => ({
          model,
          supported: findModelEntryOf(profile, model)?.imageInput === true,
          remainingBytes: 2 * 1024 * 1024,
          remaining: Math.min(
            256 * 1024,
            Math.floor(
              (resolveContextWindowOf(profile, model) ??
                DEFAULT_CONTEXT_WINDOW_TOKENS) / 4
            )
          ),
        });
        const imageBudget = makeImageBudget();
        const priorMessages = [...allMessages];
        const persistedToolCalls = persistence.listToolCalls(record.id);
        const assembledPrior = assembleCheckpointModelContext({
          mcpImageBudget: imageBudget,
          messages: priorMessages,
          checkpoints: persistence.listCompactCheckpoints(record.id),
          toolCalls: persistedToolCalls,
          liveSnapshot: buildLiveSnapshot(priorMessages, persistedToolCalls),
        });

        // 续跑轮是内部输入（ADR 0035）：落库为独立的 goal-continuation 角色、以 user
        // 角色进入上下文（重启恢复与压缩同构），但不发 user-message——消息流里
        // 没有用户气泡，「谁在说话」得以诚实呈现
        const userMessage: StoredMessage = {
          id: generateId(),
          taskId: record.id,
          role: goalContinuation ? "goal-continuation" : "user",
          content: text,
          collaborationMode,
          // @引用 随消息持久化：重启恢复后重组进模型上下文（快照等价性）
          mcpResources,
          mentions:
            mentions !== undefined && mentions.length > 0
              ? mentions
              : undefined,
          createdAt: now(),
        };
        const beforeActiveImages = imageBudget.remaining;
        const beforeActiveImageBytes = imageBudget.remainingBytes;
        const userEntry = projectMcpResourceMessage(userMessage, imageBudget);
        const activeImageCost = beforeActiveImages - imageBudget.remaining;
        const activeImageBytes =
          beforeActiveImageBytes - imageBudget.remainingBytes;
        userMessage.mcpResources = userEntry.stored.mcpResources;
        persistence.insertMessage(userMessage);
        activeUser = userEntry.stored;
        activeUserContext = userEntry.model;
        allMessages.push(userEntry.stored);
        yield goalContinuation
          ? { type: "goal-continuation", message: userMessage }
          : { type: "user-message", message: userMessage };

        const assistantMessageId = generateId();
        yield {
          type: "assistant-start",
          messageId: assistantMessageId,
          collaborationMode,
        };

        let accumulated = "";
        // 思考与正文分离累积（票 02）：随终态 assistant 消息落库（reasoning 字段），
        // 仅为恢复后展示；不进入对话上下文（context 只 push 正文）
        let reasoningAccumulated = "";
        let aborted = false;
        try {
          // 工具循环：模型调工具 → 执行 → 结果回填 → 继续生成，直到最终文本（或中断/上限）
          // 初始上下文 = 最新检查点组装后的历史消息 + 本条用户消息；system 为 AGENTS.md 注入
          const contextWindowTokens =
            resolveContextWindowOf(profile, model) ??
            DEFAULT_CONTEXT_WINDOW_TOKENS;
          const readAutoCompactEnabled = () =>
            options.autoCompactEnabled?.() ?? DEFAULT_AUTO_COMPACT_ENABLED;
          const readAutoCompactThresholdPercent = () =>
            normalizeAutoCompactThresholdPercent(
              options.autoCompactThresholdPercent?.() ??
                DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT
            );

          let turnState: TurnContextState = {
            prefixMessages: [...assembledPrior.modelMessages],
            triggerMessage: userEntry.model,
            toolRounds: [],
            priorSummary: assembledPrior.latestCheckpoint?.summary,
          };
          let pending: ModelMessage[] = flattenTurnMessages(turnState);
          activeTurnContext = {
            pending,
            overheadTokens: turnOverhead.overheadTokens,
            overheadSignature: turnOverhead.overheadSignature,
            checkpointId: assembledPrior.latestCheckpoint?.id ?? null,
          };
          const syncTurnState = (next: TurnContextState) => {
            turnState = next;
            pending = flattenTurnMessages(next);
            if (activeTurnContext !== null) {
              activeTurnContext.pending = pending;
            }
          };

          const turnAutoCompact = createTurnAutoCompactController({
            contextWindowTokens,
            model: () => modelFor(profile, { model }),
            maxRetries: modelMaxRetries,
            signal,
            onUsage: (usage) =>
              settleTaskUsage(
                usage,
                (delta) => persistence.addTaskUsage(record.id, delta),
                "main"
              ),
          });
          let priorCompactedInThisTurn = false;

          // 跨轮边界自动压缩（ADR 0047）：新回合首轮主模型请求前评估预计上下文用量；
          // 达水位且自动压缩开启时先生成跨轮检查点再以新上下文发起请求（关闭时零操作）。
          const crossTurnEnabled = readAutoCompactEnabled();
          const crossTurnThresholdPercent = readAutoCompactThresholdPercent();
          const crossTurnUsage = measureContextUsage();
          const hasPriorConversation = priorMessages.some(
            (m) => m.role === "user" || m.role === "goal-continuation"
          );
          if (
            hasPriorConversation &&
            shouldTriggerAutoCompact(
              crossTurnUsage.tokens,
              contextWindowTokens,
              {
                enabled: crossTurnEnabled,
                thresholdPercent: crossTurnThresholdPercent,
              }
            )
          ) {
            const keepRounds =
              options.compactKeepRounds?.() ?? DEFAULT_COMPACT_KEEP_ROUNDS;
            const thresholdTokens = resolveAutoCompactThresholdTokens(
              contextWindowTokens,
              crossTurnThresholdPercent
            );
            const triggerTokens = estimateModelMessageTokens(userEntry.model);
            const targetRetainedBudgetTokens = Math.max(
              0,
              Math.floor(thresholdTokens * 0.65) -
                turnOverhead.overheadTokens -
                triggerTokens
            );
            const existingCheckpoints = persistence.listCompactCheckpoints(
              record.id
            );
            const currentToolCalls = persistence.listToolCalls(record.id);
            let prepared: CompactHistory | null = null;
            try {
              prepared = prepareCompactHistory({
                messages: priorMessages,
                checkpoints: existingCheckpoints,
                toolCalls: currentToolCalls,
                keepRounds,
                contextWindowTokens,
                targetRetainedBudgetTokens,
              });
            } catch {
              prepared = null;
            }
            if (prepared !== null) {
              // 压缩前/后用量严格同口径（均针对本回合新输入之前的 priorMessages + overhead），
              // 避免把尚未归纳的本轮新用户消息算进 contextTokensBefore 造成虚假缩减差值。
              const priorContextUsage = contextUsageTracker.measure({
                overheadTokens: turnOverhead.overheadTokens,
                overheadSignature: turnOverhead.overheadSignature,
                messagesTokens: estimateModelMessagesTokens(
                  assembledPrior.modelMessages
                ),
                checkpointId: assembledPrior.latestCheckpoint?.id ?? null,
              });
              yield { type: "auto-compact-start", phase: "cross-turn" };
              try {
                const compactResult = await compactHistory({
                  taskId: record.id,
                  history: prepared,
                  allMessages: priorMessages,
                  existingCheckpoints,
                  toolCalls: currentToolCalls,
                  liveSnapshot: buildLiveSnapshot(
                    priorMessages,
                    currentToolCalls
                  ),
                  overheadTokens: turnOverhead.overheadTokens,
                  contextTokensBefore: priorContextUsage.tokens,
                  trigger: "auto",
                  persistence,
                  model: () => modelFor(profile, { model }),
                  contextWindowTokens,
                  maxRetries: modelMaxRetries,
                  signal,
                  now,
                  generateId,
                });
                signal.throwIfAborted();
                contextUsageTracker.reset();
                const nextCheckpoints = [
                  ...existingCheckpoints,
                  compactResult.checkpoint,
                ];
                const reassembled = assembleCheckpointModelContext({
                  mcpImageBudget: {
                    ...makeImageBudget(),
                    remainingBytes: Math.max(
                      0,
                      makeImageBudget().remainingBytes - activeImageBytes
                    ),
                    remaining: Math.max(
                      0,
                      makeImageBudget().remaining - activeImageCost
                    ),
                  },
                  messages: priorMessages,
                  checkpoints: nextCheckpoints,
                  toolCalls: currentToolCalls,
                  liveSnapshot: buildLiveSnapshot(
                    priorMessages,
                    currentToolCalls
                  ),
                });
                activeTurnContext.checkpointId = compactResult.checkpoint.id;
                syncTurnState({
                  prefixMessages: [...reassembled.modelMessages],
                  triggerMessage: userEntry.model,
                  toolRounds: [],
                  priorSummary: compactResult.checkpoint.summary,
                });
                const postCrossTurnUsage = measureContextUsage();
                turnAutoCompact.recordTier2Attempt(
                  0,
                  postCrossTurnUsage.tokens
                );
                yield {
                  type: "compact-checkpoint",
                  checkpoint: compactResult.checkpoint,
                };
                yield {
                  type: "auto-compact-end",
                  phase: "cross-turn",
                  outcome: "checkpoint",
                };
              } catch (error) {
                if (isAbortLike(error, signal)) {
                  yield {
                    type: "auto-compact-end",
                    phase: "cross-turn",
                    outcome: "aborted",
                  };
                  throw error;
                }
                const liveSnapshotText = formatLiveContextSnapshot(
                  buildLiveSnapshot(priorMessages, currentToolCalls)
                );
                const slim = deterministicEmergencySlim(turnState, {
                  overheadTokens: turnOverhead.overheadTokens,
                  contextWindowTokens,
                  thresholdTokens,
                  liveSnapshotText,
                });
                contextUsageTracker.reset();
                syncTurnState(slim.state);
                turnAutoCompact.recordTier2Attempt(0, slim.estimatedTokens);
                yield {
                  type: "auto-compact-end",
                  phase: "cross-turn",
                  outcome: "fallback",
                };
                if (slim.exceedsWindow) {
                  throw new ContextOverflowError(
                    slim.estimatedTokens,
                    contextWindowTokens
                  );
                }
              }
            } else if (crossTurnUsage.tokens >= contextWindowTokens) {
              const liveSnapshotText = formatLiveContextSnapshot(
                buildLiveSnapshot(priorMessages, currentToolCalls)
              );
              const slim = deterministicEmergencySlim(turnState, {
                overheadTokens: turnOverhead.overheadTokens,
                contextWindowTokens,
                thresholdTokens,
                liveSnapshotText,
              });
              contextUsageTracker.reset();
              syncTurnState(slim.state);
              if (slim.exceedsWindow) {
                throw new ContextOverflowError(
                  slim.estimatedTokens,
                  contextWindowTokens
                );
              }
            }
          }

          let round = 0;

          while (true) {
            if (signal.aborted) {
              aborted = true;
              break;
            }
            // Capability factories are live: a single message can span configuration changes.
            toolsByName = buildToolsMap(execution?.tools ?? [], true);
            modelTools = toolsByName.size
              ? toModelTools([...toolsByName.values()])
              : undefined;
            turnOverhead = computeOverhead({
              resourceSystemPrompt: snapshot?.systemPrompt ?? "",
              explicitBody,
              collaborationMode,
              toolsByName,
            });
            turnSystemPrompt = turnOverhead.turnSystemPrompt;
            activeTurnContext.overheadTokens = turnOverhead.overheadTokens;
            activeTurnContext.overheadSignature =
              turnOverhead.overheadSignature;
            const callBaselineEstimatedTokens =
              activeTurnContext.overheadTokens +
              estimateModelMessagesTokens(pending);
            const callCheckpointId = activeTurnContext.checkpointId;
            // 档位快照逐轮复用：本条消息的全部工具往返都构造自同一档位
            const result = streamText({
              model: modelFor(profile, { thinkingEffort: effort, model }),
              system: turnSystemPrompt === "" ? undefined : turnSystemPrompt,
              messages: pending,
              abortSignal: signal,
              tools: modelTools,
              // 重试次数（执行设置）：回合开始快照，本回合全部轮次复用
              maxRetries: modelMaxRetries,
            });

            const toolCalls: {
              hostCallId: string;
              providerCallId: string;
              toolName: string;
              input: unknown;
              invalid?: boolean;
              error?: unknown;
            }[] = [];
            for await (const part of result.fullStream) {
              if (part.type === "reasoning-delta") {
                // 思考与正文分离：作为事件流出（运行期展示）并累积全文
                // （随终态消息落库，票 02）；不进入对话上下文
                reasoningAccumulated += part.text;
                yield {
                  type: "assistant-reasoning",
                  messageId: assistantMessageId,
                  delta: part.text,
                };
              } else if (part.type === "text-delta") {
                accumulated += part.text;
                yield {
                  type: "assistant-delta",
                  messageId: assistantMessageId,
                  delta: part.text,
                };
              } else if (part.type === "tool-call") {
                // ID 映射只属于当前生成轮的调用实例；provider ID 仅用于协议配对。
                toolCalls.push({
                  hostCallId: generateId(),
                  providerCallId: part.toolCallId,
                  toolName: part.toolName,
                  input: part.input,
                  invalid: part.invalid,
                  error: part.error,
                });
              } else if (part.type === "error") {
                throw part.error;
              } else if (part.type === "abort") {
                aborted = true;
              }
            }

            // 任务用量（GLOSSARY「任务用量」，ADR 0029）与主模型上下文锚点校准（ADR 0047）：
            // 本轮 streamText 的真实 usage 逐次入账，同时以主执行模型有效 inputTokens 校准
            // 当前上下文基线锚点（辅助调用绝不走此处）。
            const settledUsage = await Promise.resolve(result.usage).catch(
              () => undefined
            );
            if (settledUsage !== undefined) {
              await settleTaskUsage(
                settledUsage,
                (delta) => persistence.addTaskUsage(record.id, delta),
                "main"
              );
              if (
                !aborted &&
                typeof settledUsage.inputTokens === "number" &&
                Number.isFinite(settledUsage.inputTokens) &&
                settledUsage.inputTokens > 0
              ) {
                contextUsageTracker.calibrate({
                  inputTokens: settledUsage.inputTokens,
                  baselineEstimatedTokens: callBaselineEstimatedTokens,
                  overheadTokens: activeTurnContext.overheadTokens,
                  overheadSignature: activeTurnContext.overheadSignature,
                  checkpointId: callCheckpointId,
                  recordedAt: now(),
                });
              }
            }

            if (aborted || toolCalls.length === 0) {
              break;
            }
            round += 1;
            if (round > toolRoundsLimit) {
              // 达到轮次上限（执行设置 ADR 0017：提示携带本回合快照的动态上限值，
              // 替代固定数字，让用户知道限制来自自己的配置而非固定规则）：
              // 停止工具循环，本轮剩余工具调用不再执行，已生成文本照常作为助手回复
              // 落库；落库一条 error 提示让用户知道为何停在这里
              //（role error 不进模型上下文，仅消息流可见）
              const capMessage: StoredMessage = {
                id: generateId(),
                taskId: record.id,
                role: "error",
                content: `已达到单回合工具轮次上限（${toolRoundsLimit} 轮），本轮停止执行剩余工具调用；发送消息可继续剩余工作。`,
                createdAt: now(),
              };
              persistence.insertMessage(capMessage);
              yield { type: "error", message: capMessage };
              break;
            }

            // 工具结果由宿主统一回填（工具表不提供 SDK execute）。SDK 会为
            // unknown/invalid 自动补 tool-error，不能与下方宿主结果重复进入协议。
            const assistantRoundMessages = (
              await result.response
            ).messages.filter((message) => message.role === "assistant");

            // 逐个执行工具：tool-call 事件 → 审批门（工单 04）→ 执行 → tool-result 事件 + 落库。
            // spawn_subagent 委派（工单 13）例外：execute 立即返回（子代理后台运行），
            // tool-result 延迟到本轮全部委派派发完、子代理结束后以真实报告回填。
            // 工具轮次 id（ADR 0041）：本轮（本次模型响应发出的一批工具调用）
            // 生成一次，同一轮全部调用共享；随 tool-call / tool-result 事件
            // 与落库记录携带，不从时间戳或文本推断。
            const toolRoundId = generateId();
            const resultParts: ToolModelMessage["content"] = [];
            const roundCallsMeta: TurnToolRoundCallMeta[] = [];
            const deferredDelegations: {
              base: ToolCallRecord;
              providerCallId: string;
            }[] = [];
            for (const call of toolCalls) {
              let base: ToolCallRecord = {
                id: call.hostCallId,
                taskId: record.id,
                toolName: call.toolName,
                arguments: safeJsonStringify(call.input),
                output: "",
                toolRoundId,
                isError: false,
                createdAt: now(),
              };
              const definition = toolsByName.get(call.toolName);
              if (call.toolName !== "read_tool_result")
                base = startToolResultCapture(persistence, base);
              yield {
                type: "tool-call",
                call: {
                  ...base,
                  arguments: previewToolArguments(base.arguments),
                },
              };

              // 中断可能发生在上一个事件产出与本工具执行之间（生成器在 yield 处暂停）：
              // 已 abort 的 signal 不会再触发 listener，这里显式短路，不再启动执行
              let output: string;
              let isError: boolean;
              /** 实际执行的完整结果（截图等图片附件）；被拒绝/未注册时为 null */
              let executed: ToolResult | null = null;

              if (signal.aborted) {
                // 中断短路（工单 06）：中断发生在上一个事件产出与本工具执行之间，
                // 不再启动执行，也不进入审批门（已 abort 的 signal 不会再触发
                // listener，进审批等待会永久卡死）
                output = "已被用户中断，未执行";
                isError = true;
              } else if (definition === undefined) {
                output = `工具 ${call.toolName} 未注册，可用工具：${[...toolsByName.keys()].join("、")}`;
                isError = true;
              } else if (
                collaborationMode === "plan" &&
                call.toolName === "update_plan"
              ) {
                output = "计划模式禁止使用 update_plan，请继续调查并提出方案";
                isError = true;
              } else if (call.invalid) {
                // SDK 解析/校验失败的调用不得进入审批，更不能执行副作用。
                const reason =
                  call.error instanceof Error
                    ? call.error.message
                    : String(call.error);
                output = `工具 ${call.toolName} 参数无效，未执行：${reason}`;
                isError = true;
              } else {
                // 审批门（插在 tool-call 事件与执行之间）：按真实档位判定，不含
                // autoApprove——ask 全询问 / assist 仅危险命令审批 / full-access 放行
                // （见 decideApproval）。autoApprove 开启时本应询问的调用仍走交互
                // 通道，由控制器即时批准并落库留痕（反馈2）；未开启则等待用户。
                const command = commandOfToolInput(call.input);
                const gate = decideApproval({
                  mode: approvalMode,
                  permission: definition.permission,
                  toolName: definition.name,
                  command,
                });

                if (gate.kind === "blocked") {
                  output = `工具调用被审批策略拒绝：${gate.reason}`;
                  isError = true;
                } else if (gate.kind === "ask") {
                  const interaction = yield* events.during(
                    requestInteraction({
                      kind: "approval",
                      toolCallId: call.hostCallId,
                      source: { kind: "main" },
                      toolName: call.toolName,
                      command: command ?? call.toolName,
                      commandWord: gate.commandWord,
                    })
                  );
                  const decision =
                    interaction.response?.kind === "approval"
                      ? interaction.response.decision
                      : null;
                  if (interaction.status === "cancelled" || signal.aborted) {
                    output = "工具调用已取消，未执行";
                    isError = true;
                  } else if (decision === "reject") {
                    output =
                      "工具调用被用户拒绝：用户未批准在当前任务执行该命令。可以改用只读工具继续，或向用户说明计划并询问如何调整。";
                    isError = true;
                  } else {
                    // 授权已由交互控制器提交；执行仍沿用本轮冻结的文件访问模式。
                    executed = yield* events.during(
                      runTool(definition, call.input, {
                        workspacePath: record.workspacePath,
                        taskId: record.id,
                        approvalMode,
                        // 主任务执行者身份（终端会话创建者归属，ADR 0033 修订）
                        executorId: null,
                        toolCallId: call.hostCallId,
                        // 工具轮次 id（ADR 0041）：spawn_subagent 随子代理事件透传
                        toolRoundId,
                        signal,
                        profile,
                        // 档位快照与模型随 profile 同一通道转发（spawn_subagent 入队捕获）
                        thinkingEffort: effort,
                        collaborationMode,
                        model,
                        mcpSessionSignal: mcpSessionController.signal,
                        requestMcpElicitation: async (
                          input,
                          interactionSignal
                        ) => {
                          const result = await requestInteraction(
                            {
                              ...(input.mode === "url"
                                ? { ...input, kind: "mcp-url" as const }
                                : { ...input, kind: "mcp-form" as const }),
                              toolCallId: call.hostCallId,
                              source: { kind: "main" },
                            },
                            interactionSignal
                          );
                          return !signal.aborted &&
                            result.status === "resolved" &&
                            (result.response?.kind === "mcp-form" ||
                              result.response?.kind === "mcp-url")
                            ? result.response
                            : { action: "cancel" };
                        },
                      })
                    );
                    output = executed.output;
                    isError = executed.isError;
                  }
                } else {
                  executed = yield* events.during(
                    runTool(definition, call.input, {
                      workspacePath: record.workspacePath,
                      taskId: record.id,
                      approvalMode,
                      // 主任务执行者身份（终端会话创建者归属，ADR 0033 修订）
                      executorId: null,
                      toolCallId: call.hostCallId,
                      toolRoundId,
                      signal,
                      profile,
                      thinkingEffort: effort,
                      collaborationMode,
                      model,
                      mcpSessionSignal: mcpSessionController.signal,
                      requestMcpElicitation: async (
                        input,
                        interactionSignal
                      ) => {
                        const result = await requestInteraction(
                          {
                            ...(input.mode === "url"
                              ? { ...input, kind: "mcp-url" as const }
                              : { ...input, kind: "mcp-form" as const }),
                            toolCallId: call.hostCallId,
                            source: { kind: "main" },
                          },
                          interactionSignal
                        );
                        return !signal.aborted &&
                          result.status === "resolved" &&
                          (result.response?.kind === "mcp-form" ||
                            result.response?.kind === "mcp-url")
                          ? result.response
                          : { action: "cancel" };
                      },
                      requestManualApproval: async (description) => {
                        const approval = await requestInteraction({
                          kind: "approval",
                          manualOnly: true,
                          toolCallId: call.hostCallId,
                          source: { kind: "main" },
                          toolName: call.toolName,
                          command: description,
                          commandWord: call.toolName,
                        });
                        return (
                          !signal.aborted &&
                          approval.status === "resolved" &&
                          approval.response?.kind === "approval" &&
                          approval.response.decision === "approve"
                        );
                      },
                    })
                  );
                  output = executed.output;
                  isError = executed.isError;
                }
              }

              if (
                orchestrator !== null &&
                definition === orchestrator.tool &&
                executed?.isError === false
              ) {
                // 仅已接受的委派延迟回填；即时失败保留原始错误，按普通结果落库与回填。
                deferredDelegations.push({
                  base,
                  providerCallId: call.providerCallId,
                });
                continue;
              }

              if (terminated) return;
              const completed =
                executed || base.snapshot
                  ? captureToolResult(
                      persistence,
                      base,
                      executed ?? { output, isError }
                    )
                  : { ...base, output, isError };
              output = completed.output;
              persistence.insertToolCall(completed);
              // executed：工具执行器是否确实跑过（被拒绝 / 参数无效 / 未注册 /
              // 中断的调用只有错误结果、没有执行）——目标模式的空转计数据此
              // 只认实际执行了的调用
              yield {
                type: "tool-result",
                call: completed,
                executed: executed !== null,
              };
              const hasImages =
                attachToolImages &&
                executed?.images !== undefined &&
                executed.images.length > 0;
              roundCallsMeta.push({
                providerCallId: call.providerCallId,
                hostCallId: completed.id,
                toolName: completed.toolName,
                arguments: completed.arguments,
                output: completed.output,
                isError: completed.isError,
                ...(completed.snapshot ? { snapshot: completed.snapshot } : {}),
                ...(completed.resultSaveStatus
                  ? { resultSaveStatus: completed.resultSaveStatus }
                  : {}),
                ...(hasImages ? { hasImages: true } : {}),
              });
              resultParts.push({
                type: "tool-result",
                toolCallId: call.providerCallId,
                toolName: call.toolName,
                ...toolResultOutput(
                  { output, isError, images: executed?.images },
                  attachToolImages
                ),
                // 失败语义已在 output 文本（拒绝 /「工具 X 执行失败：…」前缀），模型可读
              });
            }

            // 子代理轮末等待（工单 13）：本轮全部委派已派发（并行运行），
            // 等待其结束并实时转发进度事件（排队 → 运行 → 工具进度 → 报告）；
            // 中断时子代理随 signal 一并中止（pump 在全部收尾后返回）。
            if (orchestrator !== null && deferredDelegations.length > 0) {
              yield* events.during(orchestrator.wait());
              if (terminated) return;
              // 真实报告作为延迟 tool-result：落库、事件流出、回填下一轮生成
              for (const { base, providerCallId } of deferredDelegations) {
                const reported = orchestrator.resultFor(base.id) ?? {
                  output: "子代理未返回报告（委派未被接受）",
                  isError: true,
                };
                const completed = captureToolResult(
                  persistence,
                  base,
                  reported
                );
                persistence.insertToolCall(completed);
                // 委派已被接受、子代理跑过（即使报告为失败）：算实际执行
                yield { type: "tool-result", call: completed, executed: true };
                roundCallsMeta.push({
                  providerCallId,
                  hostCallId: completed.id,
                  toolName: completed.toolName,
                  arguments: completed.arguments,
                  output: completed.output,
                  isError: completed.isError,
                  ...(completed.snapshot
                    ? { snapshot: completed.snapshot }
                    : {}),
                  ...(completed.resultSaveStatus
                    ? { resultSaveStatus: completed.resultSaveStatus }
                    : {}),
                });
                resultParts.push({
                  type: "tool-result",
                  toolCallId: providerCallId,
                  toolName: base.toolName,
                  output: { type: "text", value: completed.output },
                });
                orchestrator.releaseResult(base.id);
              }
            }

            // 工具结果作为原子配对工具轮次并入本回合上下文，随后评估两级自动减负（ADR 0047）
            const completedRound: TurnToolRound = {
              toolRoundId,
              assistantMessages: assistantRoundMessages,
              toolMessage: { role: "tool", content: resultParts },
              calls: roundCallsMeta,
            };
            syncTurnState({
              ...turnState,
              toolRounds: [...turnState.toolRounds, completedRound],
            });

            if (!signal.aborted) {
              const midTurnEnabled = readAutoCompactEnabled();
              const midTurnThresholdPercent = readAutoCompactThresholdPercent();
              const existingCheckpointsBeforeMid =
                persistence.listCompactCheckpoints(record.id);
              const persistedCallsNow = persistence.listToolCalls(record.id);
              const priorHistoryInfo = priorCompactedInThisTurn
                ? null
                : formatPriorHistoryForCompactor({
                    messages: priorMessages,
                    checkpoints: existingCheckpointsBeforeMid,
                    toolCalls: persistedCallsNow,
                  });

              const reliefOutcome = yield* events.during(
                turnAutoCompact.relieveMidTurn({
                  state: turnState,
                  roundNumber: round,
                  enabled: midTurnEnabled,
                  thresholdPercent: midTurnThresholdPercent,
                  overheadTokens: turnOverhead.overheadTokens,
                  measureUsage: (candidate) =>
                    contextUsageTracker.measure({
                      overheadTokens: activeTurnContext!.overheadTokens,
                      overheadSignature: activeTurnContext!.overheadSignature,
                      messagesTokens: estimateModelMessagesTokens(
                        flattenTurnMessages(candidate)
                      ),
                      checkpointId: activeTurnContext!.checkpointId,
                    }),
                  buildPriorTimelineItems: () =>
                    priorHistoryInfo?.timelineItems ?? [],
                  getLiveSnapshotText: () =>
                    formatLiveContextSnapshot(
                      buildLiveSnapshot(
                        priorMessages,
                        persistence.listToolCalls(record.id)
                      )
                    ),
                  onStateUpdated: syncTurnState,
                  onResetAnchor: () => contextUsageTracker.reset(),
                  onPhaseStart: () => {
                    events.push({
                      type: "auto-compact-start",
                      phase: "intra-turn",
                    });
                  },
                  onPhaseEnd: (outcome) => {
                    events.push({
                      type: "auto-compact-end",
                      phase: "intra-turn",
                      outcome,
                    });
                  },
                  onCommitTier2: (payload) => {
                    const checkpoint: CompactCheckpointRecord = {
                      id: generateId(),
                      taskId: record.id,
                      trigger: "auto",
                      summary: payload.summary,
                      retainedFrom: {
                        boundary: "intra-turn",
                        turnMessageId: userMessage.id,
                        fromToolRoundId:
                          payload.keptRounds[0]?.toolRoundId ?? null,
                      },
                      turnId: userMessage.id,
                      afterToolRoundId: toolRoundId,
                      messagesCompacted:
                        priorHistoryInfo?.olderMessages.length ?? 0,
                      toolRoundsCompacted:
                        (priorHistoryInfo?.toolRoundsCompacted ?? 0) +
                        payload.olderRounds.length,
                      keptRounds: payload.keptRounds.length,
                      contextTokensBefore: payload.contextTokensBefore,
                      contextTokensAfter: payload.contextTokensAfter,
                      createdAt: now(),
                    };
                    persistence.insertCompactCheckpoint(checkpoint);
                    priorCompactedInThisTurn = true;
                    if (activeTurnContext !== null) {
                      activeTurnContext.checkpointId = checkpoint.id;
                    }
                    events.push({ type: "compact-checkpoint", checkpoint });
                  },
                })
              );
              syncTurnState(reliefOutcome.state);
            }
          }

          for (const event of events.drain()) yield event;
        } catch (error) {
          if (terminated) return;
          const interrupted = isAbortLike(error, signal);
          mcpSessionController.abort();
          // error 终态前必须广播取消：finally 不 yield，避免 iterator.return 被悬挂。
          interactions.cancel(interrupted ? "本轮已中断" : "本轮执行失败");
          activeController?.abort();
          if (orchestrator?.hasPending())
            yield* events.during(orchestrator.wait());
          for (const event of events.drain()) yield event;
          if (terminated) return;
          if (interrupted) {
            aborted = true;
          } else {
            // 错误路径：中文提示落库并广播；不进入对话上下文，任务可继续使用
            // （重试耗尽文案携带回合开始快照的重试次数配置值，ADR 0024）
            const errorMessage: StoredMessage = {
              id: generateId(),
              taskId: record.id,
              role: "error",
              content:
                error instanceof ContextOverflowError
                  ? error.message
                  : describeModelError(error, modelMaxRetries),
              createdAt: now(),
            };
            persistence.insertMessage(errorMessage);
            allMessages.push(structuredClone(errorMessage));
            yield { type: "error", message: errorMessage };
            return;
          }
        }

        if (terminated) return;
        const assistantMessage: StoredMessage = {
          id: assistantMessageId,
          taskId: record.id,
          role: "assistant",
          collaborationMode,
          content: accumulated,
          // 思考全文随终态消息落库（票 02，ADR 0011）：重启/切回后重建思考段；
          // 模型上下文仍只 push 正文（思考不回传 provider 的行为不变）
          reasoning: reasoningAccumulated || undefined,
          // 被用户中断的回复：持久化标记，重启恢复后 UI 仍显示中断点
          aborted: aborted || undefined,
          createdAt: now(),
        };
        persistence.insertMessage(assistantMessage);
        allMessages.push(structuredClone(assistantMessage));
        yield aborted
          ? { type: "assistant-aborted", message: assistantMessage }
          : { type: "assistant-done", message: assistantMessage };
      } finally {
        try {
          try {
            interactions.cancel("本轮已结束");
          } finally {
            activeController?.abort();
            upstreamSignal?.removeEventListener("abort", onAbort);
            if (orchestrator?.hasPending()) await orchestrator.wait();
          }
        } finally {
          // 取消已结算后的辅助写入失败，也不能跳过任务互斥与资源的释放。
          events.drain();
          activeTurnContext = null;
          activeUser = undefined;
          activeUserContext = undefined;
          activeController = undefined;
          try {
            if (currentResources !== undefined) {
              lastResources = currentResources.summary();
            }
          } finally {
            currentResources = undefined;
            activeSignal = undefined;
            busy = false;
            record.status = "idle";
            if (!terminated)
              persistence.updateTask(record.id, {
                status: "idle",
                updatedAt: now(),
              });
          }
        }
      }
    },

    async compact({ profile, model: requestedModel, focus, signal }) {
      if (busy) {
        throw new Error("任务正在回复或压缩中，请等待完成后再操作");
      }
      // 任务级模型解析（票 02）：与 sendMessage 同一归一语义（缺省/失效回退
      // 列表第一项）；压缩用任务当前所选模型，落库记录与 sendMessage 一致
      const model = resolveModelOf(profile, requestedModel);
      // 每次压缩读取一次保留轮数，作为目标上限按预算自适应降级（ADR 0017 / ADR 0047）。
      const keepRounds =
        options.compactKeepRounds?.() ?? DEFAULT_COMPACT_KEEP_ROUNDS;
      // 重试次数同样逐次读取（GLOSSARY「执行设置」，ADR 0024）：本次压缩的
      // generateText 与失败提示共用；下一次压缩按当时值重新解析
      const modelMaxRetries =
        options.modelMaxRetries?.() ?? DEFAULT_MODEL_MAX_RETRIES;
      const contextWindowTokens =
        resolveContextWindowOf(profile, model) ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
      const existingCheckpoints = persistence.listCompactCheckpoints(record.id);
      const toolCalls = persistence.listToolCalls(record.id);
      const history = prepareCompactHistory({
        messages: allMessages,
        checkpoints: existingCheckpoints,
        toolCalls,
        keepRounds,
        contextWindowTokens,
      });
      const compactResourceSnapshot = options.resources?.();
      const beforeUsage = measureContextUsage(
        compactResourceSnapshot
          ? { resourceSnapshot: compactResourceSnapshot }
          : undefined
      );
      signal?.throwIfAborted();
      busy = true;
      record.status = "streaming";
      try {
        const result = await compactHistory({
          taskId: record.id,
          history,
          allMessages,
          existingCheckpoints,
          toolCalls,
          liveSnapshot: buildLiveSnapshot(allMessages, toolCalls),
          overheadTokens: beforeUsage.overheadTokens,
          contextTokensBefore: beforeUsage.tokens,
          trigger: "manual",
          focus,
          persistence,
          // 辅助调用使用任务选择的模型和服务端默认思考档位。
          model: () => modelFor(profile, { model }),
          contextWindowTokens,
          maxRetries: modelMaxRetries,
          signal,
          now,
          generateId,
        });
        // 新压缩检查点落盘后重置旧主执行锚点：下次主模型请求前按检查点后全量估算兜底（ADR 0047）
        contextUsageTracker.reset();
        record.providerProfileId = profile.id;
        record.model = model;
        persistence.updateTask(record.id, {
          providerProfileId: profile.id,
          model,
          updatedAt: now(),
        });
        return result;
      } finally {
        busy = false;
        record.status = "idle";
      }
    },
  };
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '"<无法序列化的参数>"';
  }
}
