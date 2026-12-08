/**
 * 斜杠命令词汇表（GLOSSARY「斜杠命令」）。
 * 输入框以 `/` 开头的一行输入构成命令，与等效 UI 操作走同一 IPC 通道（工单 07）。
 */

/** 内置命令名（spec：/new /compact /rename /archive /model /status；ADR 0035：/goal） */
export type SlashCommandName =
  | "new"
  | "compact"
  | "rename"
  | "archive"
  | "model"
  | "status"
  | "goal"
  | "plan";

export interface SlashCommandDef {
  readonly name: SlashCommandName;
  /** 中文描述（命令菜单展示） */
  readonly description: string;
  /** 参数提示（占位文案）；null = 不接受参数 */
  readonly argumentHint: string | null;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  {
    name: "plan",
    description: "进入计划模式，讨论实施方案",
    argumentHint: null,
  },
  {
    name: "goal",
    description: "为当前任务设定目标，进入目标模式",
    argumentHint: "目标描述",
  },
  {
    name: "new",
    description: "在当前工作区新建任务",
    argumentHint: null,
  },
  {
    name: "compact",
    description: "压缩较早上下文为检查点摘要（原消息流完整保留）",
    argumentHint: "重点保留说明（可选）",
  },
  {
    name: "rename",
    description: "重命名当前任务",
    argumentHint: "新名称",
  },
  {
    name: "archive",
    description: "归档当前任务（不在侧栏显示）",
    argumentHint: null,
  },
  {
    name: "model",
    description: "切换模型（Provider Profile）",
    argumentHint: "名称关键词",
  },
  {
    name: "status",
    description: "查看上下文用量与任务状态",
    argumentHint: null,
  },
];
