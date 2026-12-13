/**
 * 工具域类型（GLOSSARY「工具注册表」）。
 * 全部可 JSON 序列化：ToolCallRecord 与任务事件、IPC、UI 卡片共用。
 * 本文件浏览器安全（无 Node 内置模块），实现（fs/child_process）在 ./node 出口。
 */
import type { ApprovalMode } from "../task/approval";
import type { ProviderProfile } from "../provider/provider-profile";
import type { ThinkingEffort } from "../provider/language-model";

/**
 * 权限类别（GLOSSARY「审批模式」三档的判定输入）：
 * - `readonly`：只读操作（read_file、glob、grep），任何审批模式下放行；
 * - `write`：工作区内写入（write_file、apply_patch）；
 * - `command`：终端命令（run_terminal_command）与其它任意副作用；
 * - `network`：联网操作（web_search）——ask 档审批，assist / full-access 放行。
 */
export type ToolPermission = "readonly" | "write" | "command" | "network";

/** 工具执行上下文：任务循环在每次调用时提供（工作区边界与任务级资源随之逐任务生效） */
export interface ToolExecutionContext {
  /** 任务绑定的工作区目录（绝对路径） */
  workspacePath: string;
  /** 当前审批模式：full-access 档文件工具放开工作区边界（ADR 0004），其余档强制边界 */
  approvalMode: ApprovalMode;
  /** 调用所属任务：任务级资源（如浏览器 context/Cookie）按它隔离复用 */
  taskId: string;
  /** 任务中断信号：长任务应尊重（终端命令用于超时外的人工打断） */
  signal?: AbortSignal;
  /**
   * 本次 sendMessage 的 Provider Profile（工单 13）：
   * spawn_subagent 在「子代理模型 = 同主模型」时以此回退；其余工具可忽略。
   */
  profile?: ProviderProfile;
  /**
   * 本次 sendMessage 归一后的具体模型（票 02，ADR 0024 二元组）：与 profile
   * 同一通道转发——「子代理模型 = 同主模型」跟随主任务当前所用模型
   * （同 Profile 同模型）；其余工具可忽略。
   */
  model?: string;
  /**
   * 本次 sendMessage 固定的思考档位快照（GLOSSARY「思考档位」，思考档位 03）：
   * 与 profile 同一通道由主任务工具执行入口转发；spawn_subagent 委派入队时
   * 以此捕获快照（排队/运行/全部工具轮次均用它），其余工具可忽略。
   */
  collaborationMode?: import("../task/collaboration-mode").CollaborationMode;
  thinkingEffort?: ThinkingEffort;
  /**
   * 宿主为本次调用生成的独立 ID：绑定记录、交互、委派报告及截图文件名。
   * 不使用 provider 的协议 ID（它可能跨生成轮或任务重复）；协议配对由循环独立维护。
   */
  toolCallId?: string;
  /**
   * 本次调用所属工具轮次 id（ADR 0041）：与 tool-call / tool-result 事件和
   * 落库记录同源。spawn_subagent 随 subagent-queued / subagent-start 事件
   * 转发，使只含委派的轮次也参与呈现层轮次编号；其余工具可忽略。
   */
  toolRoundId?: string;
  /**
   * 运行时身份（绝不取自模型参数）：主任务为 null、子代理为其 id。
   * 终端会话创建者归属（ADR 0033 修订）与主代理专属工具判定共用。
   */
  executorId?: string | null;
  /** Host tools may request explicit, single-use approval from the main task. */
  requestManualApproval?: (description: string) => Promise<boolean>;
  /** Host-only human interaction; never supplied by model arguments. */
  /** MCP executor lifetime; normal message completion does not end the main task session. */
  mcpSessionSignal?: AbortSignal;
  requestMcpElicitation?: (
    input: import("../interaction/mcp-elicitation").McpElicitationInput,
    signal?: AbortSignal
  ) => Promise<import("../interaction/mcp-elicitation").McpElicitationResponse>;
}

/** 工具结果附带的图片（截图）：多模态端点作为 image 内容块附给模型，端点不支持时忽略 */
export interface ToolResultImage {
  /** IANA media type（如 image/png） */
  mediaType: string;
  /** 图片二进制的 base64（不含 data: 前缀） */
  data: string;
}

/** 工具执行结果：output 为兼容预览；迁移后的工具在 captured 中提供投影前内容。 */
export interface ToolResult {
  output: string;
  isError: boolean;
  /** 图片附件（截图）：output 文本同时包含路径说明，降级端点仍可工作 */
  images?: ToolResultImage[];
  /**
   * 子代理思考过程全文（票 02）：spawn_subagent 延迟 tool-result 专用——
   * 编排器随最终报告回流思考文本，随工具记录落库（reasoning 列）供恢复展示；
   * 不回填模型（回填内容只有 output）。其余工具不使用。
   */
  reasoning?: string;
  /** Captured before display truncation. Only migrated tools supply this. */
  captured?: {
    output: string;
    completeness: "complete" | "source-limited";
    sourceNote?: string;
  };
}

export interface ToolResultSnapshotInfo {
  ref: string;
  outputBytes: number;
  argumentBytes: number;
  completeness: "complete" | "source-limited";
  sourceNote?: string;
  /** Running calls expose arguments before the result is saved. */
  captureState?: "pending" | "complete";
}

/** Independent of tool-call history so Compact cannot invalidate a reference. */
export interface ToolResultSnapshot extends ToolResultSnapshotInfo {
  taskId: string;
  executorId: string | null;
  toolCallId: string;
  toolName: string;
  arguments: string;
  output: string;
  isError: boolean;
  createdAt: string;
}

export interface ToolResultPage {
  ref: string;
  field: "output" | "arguments";
  text: string;
  offset: number;
  nextOffset: number | null;
  totalBytes: number;
  completeness: "complete" | "source-limited";
  sourceNote?: string;
}

/** JSON Schema（draft-07 的 object 子集；声明为交叉类型以允许额外关键字如 additionalProperties） */
export type ToolParametersSchema = { type: "object" } & Record<string, unknown>;

/**
 * 统一工具接口：名称、JSON Schema 参数、权限类别、执行器。
 * 内置工具（本包）与 MCP 工具（工单 12）都适配为这一接口后入注册表。
 */
export interface ToolDefinition {
  /** Opt in to pre-execution argument capture and lightweight UI events. */
  resultSnapshot?: boolean;
  /** 模型可见的工具名（snake_case） */
  name: string;
  /** 给模型的工具说明 */
  description: string;
  /** 参数 JSON Schema */
  parameters: ToolParametersSchema;
  permission: ToolPermission;
  /** 执行器：args 为模型给出的参数对象；异常由注册表包装为 isError 结果 */
  execute(args: unknown, context: ToolExecutionContext): Promise<ToolResult>;
}

/** 工具调用记录（tool_calls 表一行；任务事件与 UI 卡片共用形状） */
export interface ToolCallRecord {
  /** 宿主调用实例 ID（旧记录可能使用 provider ID，读取保持原样） */
  id: string;
  taskId: string;
  toolName: string;
  /** 参数的 JSON 字符串（UI 展示时解析） */
  arguments: string;
  /** 有界结果投影；旧记录为当时保存的输出。原次详情通过 snapshot 按需读取。 */
  output: string;
  snapshot?: ToolResultSnapshotInfo;
  /** Persistence outcome, independent of the executed tool's isError. */
  resultSaveStatus?: "saved" | "failed";
  /**
   * 工具轮次 id（ADR 0041，GLOSSARY「工具轮次」）：同一轮次（一次模型响应发出
   * 的一批工具调用）的全部调用共享，相邻轮次不同。随 tool-call / tool-result
   * 事件与落库记录携带；旧记录缺省，不从时间戳或文本推断、不回填。
   */
  toolRoundId?: string;
  isError: boolean;
  /**
   * 子代理思考过程全文（票 02）：仅 spawn_subagent 委派记录携带
   * （子代理终态报告落库时一并写入），恢复路径据此重建子代理卡内思考折叠块；
   * 不回填模型上下文。旧数据无此列值时自然缺失。
   */
  reasoning?: string;
  /** ISO 8601 */
  createdAt: string;
}
