// CodexLike Agent Core 公共出口。
// 本包是纯 TypeScript 的 agent 运行时，禁止 import 任何 Electron API（ADR-0002）。
//
// 出口分两层：
// - `.`（本文件）：浏览器可打包——只含类型与 provider/校验的值导出，
//   不引入任何 Node 内置模块（渲染进程的 ui 包从这里值导入）；
// - `./node`（node.ts）：Node 宿主（Electron 主进程）专用，
//   含任务对象、任务管理器与 SQLite 持久化（依赖 node:sqlite 等 Node API）。
//
export type {
  ModelEntry,
  ModelEntryInput,
  ProviderProfile,
  ProviderProfileErrors,
  ProviderProfileInput,
  ResolvedModel,
} from "./provider/provider-profile";
export {
  validateProviderProfile,
  firstModelOf,
  resolveModelOf,
  modelIdOf,
  modelDisplayNameOf,
  normalizeModelEntry,
  normalizeModelEntries,
  findModelEntryOf,
  hasModelOf,
  resolveModelDisplayNameOf,
  resolveContextWindowOf,
} from "./provider/provider-profile";
export type {
  ProviderPreset,
  ProviderPresetCategory,
  ProviderPresetEndpoint,
  ProviderPresetId,
  RecommendedModel,
} from "./provider/presets";
export {
  PROVIDER_PRESETS,
  findProviderPreset,
  inferPresetIdFromBaseURL,
  resolveProviderPreset,
  findPresetModelWindow,
} from "./provider/presets";
export type {
  ConnectionProbeErrorKind,
  ConnectionProbeResult,
  FetchRemoteModelsErrorKind,
  FetchRemoteModelsInput,
  FetchRemoteModelsResult,
  ProviderProbeOptions,
  RemoteModelCandidate,
  TestModelConnectionInput,
} from "./provider/discovery";
export {
  fetchRemoteModels,
  isLikelyChatModel,
  testModelConnection,
} from "./provider/discovery";

export type {
  CreateLanguageModelOptions,
  ThinkingEffort,
} from "./provider/language-model";

export type { ThinkingProvider, ThinkingCapability } from "./provider/thinking";
export {
  THINKING_PROVIDERS,
  parseThinkingProvider,
  thinkingCapability,
  effectiveThinkingEffort,
} from "./provider/thinking";
export {
  createLanguageModelFromProfile,
  parseThinkingEffort,
  THINKING_EFFORTS,
} from "./provider/language-model";

export type {
  WorkbenchTarget,
  WorkbenchValue,
  WorkbenchEntry,
  TaskPreferences,
  ReadingPosition,
  SavedQuestionDraft,
} from "./task/workbench-state";
export type { CollaborationMode } from "./task/collaboration-mode";
export { parseCollaborationMode } from "./task/collaboration-mode";
export { workbenchKey } from "./task/workbench-state";

// 任务域类型：type-only 再导出，浏览器侧 import type 会被完全擦除
// （ApprovalMode 定义在 ./task/approval，经下方审批域出口统一导出）
export type {
  ApprovalDecisionRecord,
  CompactCheckpointRecord,
  CompactRecord,
  CompactResult,
  CompactRetainedAnchor,
  CompactStats,
  CompactTrigger,
  CompactedMessagesPage,
  MentionAttachment,
  McpResourceAttachment,
  MessageRole,
  ProjectRecord,
  SubagentMessageRecord,
  SubagentRecord,
  SubagentSnapshot,
  SubagentStatus,
  SubagentToolCallRecord,
  TaskEvent,
  TaskRecord,
  TaskStatus,
  StoredMessage,
  TranscriptItem,
  WorkspaceMode,
} from "./task/types";

export type { TaskSearchResult } from "./task/search";

// 目标模式（ADR 0035，GLOSSARY「目标」「目标模式」「完成判定」）：目标实体类型、
// 六态状态机与判定结论形状均浏览器安全——ui 进度行 / 标记行与 desktop 编排器
// 共用同一词汇（状态称谓单一来源）。判定模型调用在 ./node 出口。
export type {
  GoalRecord,
  GoalStatus,
  GoalVerdict,
  GoalVerificationOutcome,
  GoalVerificationRecord,
} from "./goal/types";
export {
  GOAL_MAX_IDLE_ROUNDS,
  GOAL_MAX_VERIFICATION_FAILURES,
  GOAL_STATUSES,
  GOAL_STATUS_NAMES,
  GOAL_TEXT_MAX_LENGTH,
  GOAL_VERIFICATION_OUTCOMES,
} from "./goal/types";
export type { GoalTransition } from "./goal/state-machine";
export {
  advanceGoal,
  canTransitionGoal,
  isGoalEditable,
  isGoalOpen,
} from "./goal/state-machine";
// 目标模式护栏（ADR 0035，票 05）：token 预算的对账口径——目标是任务上的实体，
// 消耗 = 任务用量账目（GLOSSARY「任务用量」四列之和）− 目标设定时拍下的基线。
// 纯函数、浏览器安全：宿主编排器（判定后对账）与界面（进度行的用量显示）共用
export {
  goalSpentTokens,
  isGoalBudgetExceeded,
  taskUsageTokens,
} from "./goal/budget";

// 执行设置常量（ADR 0017，GLOSSARY「执行设置」「工具轮次」）：纯常量浏览器安全，
// desktop 存储校验与 ui 表单回退共用同一默认值/范围来源
export {
  AUTO_COMPACT_THRESHOLD_PERCENT_MAX,
  AUTO_COMPACT_THRESHOLD_PERCENT_MIN,
  COMMAND_TIMEOUT_SECONDS_MAX,
  COMMAND_TIMEOUT_SECONDS_MIN,
  COMPACT_KEEP_ROUNDS_MAX,
  COMPACT_KEEP_ROUNDS_MIN,
  CONTEXT_WARNING_PERCENT_MAX,
  CONTEXT_WARNING_PERCENT_MIN,
  DEFAULT_AUTO_COMPACT_ENABLED,
  DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT,
  DEFAULT_COMMAND_TIMEOUT_SECONDS,
  DEFAULT_COMPACT_KEEP_ROUNDS,
  DEFAULT_CONTEXT_WARNING_PERCENT,
  DEFAULT_MAX_COMMAND_TIMEOUT_SECONDS,
  DEFAULT_MAX_SUBAGENT_TOOL_ROUNDS,
  DEFAULT_MAX_TOOL_ROUNDS,
  DEFAULT_MCP_CALL_TIMEOUT_SECONDS,
  DEFAULT_MCP_CONNECT_TIMEOUT_SECONDS,
  DEFAULT_MODEL_MAX_RETRIES,
  DEFAULT_TASK_CONCURRENCY_LIMIT,
  MAX_COMMAND_TIMEOUT_SECONDS_MAX,
  MAX_COMMAND_TIMEOUT_SECONDS_MIN,
  MODEL_MAX_RETRIES_MAX,
  MODEL_MAX_RETRIES_MIN,
  MCP_CALL_TIMEOUT_SECONDS_MAX,
  MCP_CALL_TIMEOUT_SECONDS_MIN,
  MCP_CONNECT_TIMEOUT_SECONDS_MAX,
  MCP_CONNECT_TIMEOUT_SECONDS_MIN,
  TASK_CONCURRENCY_LIMIT_MAX,
  TASK_CONCURRENCY_LIMIT_MIN,
  TOOL_ROUNDS_MAX,
  TOOL_ROUNDS_MIN,
} from "./task/execution-settings";

// 审批域（GLOSSARY「审批模式」）：类型与状态机纯函数均浏览器安全（ui 审批卡片 / 模式选择器共用）
export type {
  ApprovalDecision,
  ApprovalGate,
  ApprovalMode,
  ApprovalRequest,
} from "./task/approval";
export {
  APPROVAL_MODES,
  APPROVAL_MODE_NAMES,
  commandFirstWord,
  decideApproval,
  isRiskyCommand,
} from "./task/approval";

// 工具域类型（GLOSSARY「工具注册表」）：type-only，工具实现（Node 专属）在 ./node 出口
export type {
  ToolCallRecord,
  ToolDefinition,
  ToolExecutionContext,
  ToolParametersSchema,
  ToolPermission,
  ToolResult,
} from "./tools/types";

// MCP 域类型（GLOSSARY「MCP」，工单 12）：type-only，连接管理实现（Node 专属）在 ./node 出口
export type {
  McpDiscoveredTool,
  McpServerConfig,
  McpServerState,
  McpServerStatus,
} from "./mcp/types";
// 输入框解析层（纯函数，浏览器安全；ui 的命令菜单与发送分发直接值导入）
export {
  extractMentionPaths,
  parseComposerDraft,
  resolveComposerSubmission,
  SLASH_COMMANDS,
} from "./composer/parse";
export type { ComposerDraftMenu, ComposerSubmission } from "./composer/parse";
export { fuzzyMatch } from "./composer/fuzzy";
export { extractSkillNames } from "./composer/skill-reference";

// 规范与技能元数据（浏览器安全；正文发现/加载实现只从 /node 导出）
export type {
  AgentInstructionSource,
  AgentResourceSnapshot,
  ResourceCatalog,
  ResourceDiagnostic,
  ResourceExecution,
  ResourceSnapshotSummary,
  TaskResourcesView,
  TaskResourceState,
  SkillDescriptor,
  SkillLoadRecord,
} from "./context/resource-types";

// 上下文用量估算（/status、compact、自动压缩与输入框指示器共用的稳定接口，ADR 0047）
export { estimateTokens } from "./context/tokens";
export { composeStoredMessageContent } from "./context/stored-message";
export {
  buildOverheadSignature,
  classifyContextUsageLevel,
  computeContextUsage,
  createContextUsageTracker,
  estimateModelMessageTokens,
  estimateModelMessagesTokens,
  estimateToolsSchemaTokens,
  normalizeAutoCompactThresholdPercent,
  normalizeContextWindowTokens,
  resolveAutoCompactThresholdTokens,
  shouldTriggerAutoCompact,
} from "./context/context-usage";
export type {
  ComputeContextUsageInput,
  ContextUsageAnchor,
  ContextUsageLevel,
  ContextUsageSnapshot,
  ContextUsageSource,
  ContextUsageTracker,
} from "./context/context-usage";
export {
  TURN_TOOL_TRAJECTORY_MAX_BYTES,
  assembleCheckpointModelContext,
  composeActiveContextSnapshotBlock,
  composeCheckpointModelPayload,
  composeCompactSummaryPayload,
  estimateAssembledHistoryTokens,
  filterIntraTurnRetainedToolCalls,
  formatLiveContextSnapshot,
  formatTurnToolTrajectory,
  groupMessageExchanges,
  retainedToolCallsForExchange,
  sliceRetainedMessagesFromCheckpoint,
  summarizeToolCallArguments,
} from "./context/checkpoint-context";
export type {
  AssembleCheckpointContextOptions,
  AssembledCheckpointContext,
  LiveContextSnapshotInput,
} from "./context/checkpoint-context";
export type {
  InteractionSource,
  QuestionOption,
  InteractiveQuestion,
  ApprovalInteractionRequest,
  QuestionsInteractionRequest,
  InteractionRequest,
  QuestionAnswer,
  InteractionResponse,
  InteractionRecord,
  QuestionAnswerSnapshot,
} from "./interaction/types";
// 上下文告警（code review 修复 2）：估算 → 阈值触发的纯逻辑（spec 验收场景 4）
export {
  CONTEXT_WARNING_THRESHOLD_RATIO,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  evaluateContextWarning,
} from "./context/context-warning";
export type {
  ContextUsageWarning,
  EvaluateContextWarningOptions,
} from "./context/context-warning";
export type {
  SlashCommandDef,
  SlashCommandName,
} from "./composer/slash-command";

// git 域类型（改动面板数据形状）：type-only，git 服务实现（simple-git，Node 专属）在 ./node 出口
export type {
  GitBranchResult,
  GitChangeKind,
  GitCommitResult,
  GitFileChange,
  GitFileDiff,
  GitService,
  GitStatus,
} from "./git/git-service";
// 任务名 → 类型/<slug> 分支名与提交消息 prompt 组装（纯函数，浏览器安全）
export { taskBranchName } from "./git/branch-name";
export { buildCommitMessagePrompt } from "./git/commit-message";

// 终端会话域类型（GLOSSARY「终端会话」，ADR 0033）：type-only，管理器实现与
// PtyPort（Node 宿主专属，desktop 装配注入）在 ./node 出口；rail 数据模型与
// task-view 归并（后续票）从这里 import type
export type {
  TerminalActionFailure,
  TerminalReadResult,
  TerminalSessionEvent,
  TerminalSessionOrigin,
  TerminalSessionRecord,
  TerminalSessionStatus,
  TerminalSpawnRequest,
} from "./terminal/types";

export type {
  ToolResultSnapshotInfo,
  ToolResultSnapshot,
  ToolResultPage,
} from "./tools/types";

export {
  parseProposedPlan,
  parseProposedPlanRanges,
  latestProposedPlan,
} from "./task/proposed-plan";

export { validateMcpHttpConfig } from "./mcp/http-config";
export {
  mcpFormFields,
  validateMcpFormContent,
} from "./interaction/mcp-elicitation";
export type {
  McpFormInput,
  McpUrlInput,
  McpElicitationInput,
  McpElicitationResponse,
  McpFormContent,
  McpElicitationResult,
  McpFormField,
} from "./interaction/mcp-elicitation";
