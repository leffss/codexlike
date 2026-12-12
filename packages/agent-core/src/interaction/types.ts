import type { McpFormInput, McpUrlInput } from "./mcp-elicitation";
/** 用户交互的跨进程契约：审批与问答共用生命周期，业务响应保持各自语义。 */
export type InteractionSource =
  { kind: "main" } | { kind: "subagent"; subagentId: string; task: string };

export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface InteractiveQuestion {
  id: string;
  header: string;
  question: string;
  multiSelect: boolean;
  options: QuestionOption[];
}

interface InteractionRequestBase {
  id: string;
  taskId: string;
  /** 发起本轮执行的用户消息标识，不因中途问答而产生新轮次。 */
  turnId: string;
  toolCallId: string;
  source: InteractionSource;
  createdAt: string;
}

export interface ApprovalInteractionRequest extends InteractionRequestBase {
  kind: "approval";
  /** Requires an explicit decision even when the task has automatic approval. */
  manualOnly?: boolean;
  toolName: string;
  command: string;
  commandWord: string;
}

export interface QuestionsInteractionRequest extends InteractionRequestBase {
  kind: "questions";
  questions: InteractiveQuestion[];
}

export interface McpFormInteractionRequest
  extends InteractionRequestBase, McpFormInput {
  kind: "mcp-form";
}

export interface McpUrlInteractionRequest
  extends InteractionRequestBase, McpUrlInput {
  kind: "mcp-url";
}

export type InteractionRequest =
  | ApprovalInteractionRequest
  | QuestionsInteractionRequest
  | McpFormInteractionRequest
  | McpUrlInteractionRequest;

export interface QuestionAnswer {
  questionId: string;
  status: "answered" | "skipped";
  selectedOptionIds: string[];
  text: string;
}

export type InteractionResponse =
  | { kind: "mcp-url"; action: "accept" | "decline" | "cancel" | "inspect" }
  | ({ kind: "mcp-form" } & import("./mcp-elicitation").McpElicitationResult)
  | { kind: "approval"; decision: "approve"; scope?: "once" | "task" }
  | { kind: "approval"; decision: "reject"; scope?: never }
  | { kind: "questions"; answers: QuestionAnswer[] };

export interface InteractionRecord {
  request: InteractionRequest;
  status: "pending" | "resolved" | "cancelled";
  response: InteractionResponse | null;
  resolvedAt: string | null;
  cancelReason: string | null;
  /**
   * 任务自动批准即时放行的审批（反馈2留痕）：与用户点「批准本任务后续所有
   * 请求」的批量通过区分；问答与用户手动响应不携带。
   */
  autoApproved?: boolean;
}

/** 已提交问答的可读快照，随触发它的消息保存，供后续对话与压缩使用。 */
export interface QuestionAnswerSnapshot {
  interactionId: string;
  source: InteractionSource;
  answers: {
    questionId: string;
    question: string;
    status: "answered" | "skipped";
    selectedOptions: string[];
    text: string;
  }[];
}
