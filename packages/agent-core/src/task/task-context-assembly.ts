import type { LiveContextSnapshotInput } from "../context/checkpoint-context";
import {
  buildOverheadSignature,
  estimateToolsSchemaTokens,
} from "../context/context-usage";
import { estimateTokens } from "../context/tokens";
import type { TerminalSessionRecord } from "../terminal/types";
import {
  SPAWN_TERMINAL,
  TERMINAL_USAGE_POLICY,
} from "../tools/terminal-sessions";
import type { ToolCallRecord, ToolDefinition } from "../tools/types";
import { PLAN_USAGE_POLICY, TOOL_STYLE_POLICY } from "../tools/update-plan";

import {
  parseCollaborationMode,
  PLAN_MODE_POLICY,
  type CollaborationMode,
} from "./collaboration-mode";
import type { TaskPersistence } from "./persistence";
import { SUBAGENT_DELEGATION_POLICY, SUBAGENT_TOOL_NAME } from "./subagent";
import type { StoredMessage } from "./types";
import { workbenchKey } from "./workbench-state";

export interface MainTaskOverhead {
  turnSystemPrompt: string;
  systemTokens: number;
  toolsTokens: number;
  overheadTokens: number;
  overheadSignature: string;
}

/**
 * 组装任务活跃现场快照输入（agent-task、TaskManager 冷态估算与 desktop /status 单一来源）。
 */
export function buildTaskLiveSnapshot(options: {
  taskId: string;
  persistence: Pick<
    TaskPersistence,
    | "listTerminalSessions"
    | "listGoals"
    | "listGoalVerifications"
    | "toolResultSnapshot"
  >;
  messages: readonly StoredMessage[];
  toolCalls: readonly ToolCallRecord[];
  runningTerminals?: readonly TerminalSessionRecord[];
}): LiveContextSnapshotInput {
  const { taskId, persistence, messages, toolCalls } = options;
  const runningTerminals = (
    options.runningTerminals ?? persistence.listTerminalSessions(taskId)
  ).filter((session) => session.status === "running");
  const goal = persistence.listGoals(taskId).at(-1) ?? null;
  const goalVerifications =
    goal === null
      ? []
      : persistence
          .listGoalVerifications(taskId)
          .filter((item) => item.goalId === goal.id);
  return {
    toolCalls,
    resolveFullToolArguments: (call) =>
      call.snapshot?.ref
        ? persistence.toolResultSnapshot(taskId, call.snapshot.ref)?.arguments
        : undefined,
    runningTerminals,
    goal,
    goalVerifications,
    priorMessagesForPlan: messages,
  };
}

/**
 * 解析任务当前生效的协作模式（优先工作台持久偏好，其次最近带协作模式标记的历史消息，缺省 default）。
 * 供冷态上下文估算与任务恢复初始化共用，避免遗漏 PLAN_MODE_POLICY。
 */
export function resolveTaskCollaborationMode(
  persistence: Pick<TaskPersistence, "readWorkbench">,
  taskId: string,
  messages: readonly StoredMessage[]
): CollaborationMode {
  const saved = persistence.readWorkbench(
    workbenchKey({ kind: "task", taskId })
  )?.value.preferences.collaborationMode;
  if (saved !== undefined) {
    return parseCollaborationMode(saved);
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const mode = messages[i]?.collaborationMode;
    if (mode !== undefined) {
      return parseCollaborationMode(mode);
    }
  }
  return "default";
}

/**
 * 组装主任务工具表（运行时与冷态估算同源，确保内置工具、read_tool_result、spawn_subagent 与资源工具一致）。
 */
export function assembleMainTaskTools(options: {
  baseTools: readonly ToolDefinition[];
  questionsTool: ToolDefinition;
  planTool: ToolDefinition;
  readToolResultTool: ToolDefinition;
  subagentTool?: ToolDefinition;
  resourceTools?: readonly ToolDefinition[];
  strictConflicts?: boolean;
}): Map<string, ToolDefinition> {
  const {
    baseTools,
    questionsTool,
    planTool,
    readToolResultTool,
    subagentTool,
    resourceTools = [],
    strictConflicts = false,
  } = options;
  if (strictConflicts) {
    if (baseTools.some((tool) => tool.name === questionsTool.name)) {
      throw new Error(`工具名称冲突：${questionsTool.name}`);
    }
    if (baseTools.some((tool) => tool.name === planTool.name)) {
      throw new Error(`工具名称冲突：${planTool.name}`);
    }
  }
  const toolsByName = new Map<string, ToolDefinition>(
    baseTools.map((tool) => [tool.name, tool])
  );
  if (!toolsByName.has(questionsTool.name)) {
    toolsByName.set(questionsTool.name, questionsTool);
  }
  if (!toolsByName.has(planTool.name)) {
    toolsByName.set(planTool.name, planTool);
  }
  if (subagentTool !== undefined) {
    toolsByName.set(subagentTool.name, subagentTool);
  }
  toolsByName.set("read_tool_result", readToolResultTool);
  for (const tool of resourceTools) {
    if (toolsByName.has(tool.name)) {
      if (strictConflicts) {
        throw new Error(`工具名称冲突：${tool.name}`);
      }
      continue;
    }
    toolsByName.set(tool.name, tool);
  }
  return toolsByName;
}

/**
 * 拼装主任务系统提示词（工作计划/计划模式策略 + 终端策略 + 子代理委派策略 + 通用风格条款）。
 * 运行时发送与冷态上下文估算共享此单一来源。
 */
export function composeMainTaskSystemPrompt(params: {
  baseSystemPrompt: string;
  resourceSystemPrompt: string;
  explicitBody?: string;
  collaborationMode: CollaborationMode;
  toolsByName: ReadonlyMap<string, ToolDefinition>;
  subagentTool?: ToolDefinition;
}): string {
  const hasSubagentTool =
    params.subagentTool !== undefined &&
    params.toolsByName.get(SUBAGENT_TOOL_NAME) === params.subagentTool;
  return [
    params.baseSystemPrompt,
    params.resourceSystemPrompt,
    params.explicitBody ?? "",
    params.collaborationMode === "plan" ? PLAN_MODE_POLICY : PLAN_USAGE_POLICY,
    params.toolsByName.has(SPAWN_TERMINAL) ? TERMINAL_USAGE_POLICY : "",
    hasSubagentTool ? SUBAGENT_DELEGATION_POLICY : "",
    TOOL_STYLE_POLICY,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** 计算主任务系统提示 + 工具定义 schema 的统一开销与签名（运行时与冷态同口径）。 */
export function computeMainTaskOverhead(params: {
  baseSystemPrompt: string;
  resourceSystemPrompt: string;
  explicitBody?: string;
  collaborationMode: CollaborationMode;
  toolsByName: ReadonlyMap<string, ToolDefinition>;
  subagentTool?: ToolDefinition;
}): MainTaskOverhead {
  const turnSystemPrompt = composeMainTaskSystemPrompt(params);
  const toolsList = [...params.toolsByName.values()];
  const systemTokens = estimateTokens(turnSystemPrompt);
  const toolsTokens = estimateToolsSchemaTokens(toolsList);
  return {
    turnSystemPrompt,
    systemTokens,
    toolsTokens,
    overheadTokens: systemTokens + toolsTokens,
    overheadSignature: buildOverheadSignature({
      systemTokens,
      tools: toolsList,
      toolsTokens,
    }),
  };
}
