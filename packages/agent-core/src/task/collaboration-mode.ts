/** 宿主选择的协作模式；缺失的旧数据按默认模式恢复。 */
export type CollaborationMode = "default" | "plan";
export function parseCollaborationMode(value: unknown): CollaborationMode {
  if (value === undefined || value === null) return "default";
  if (value === "default" || value === "plan") return value;
  throw new Error("协作模式必须是 default 或 plan");
}
export const PLAN_MODE_POLICY = [
  "## 计划模式",
  "当前处于计划模式。调查现状、阅读代码、搜索并运行必要检查，通过 ask_user_question 澄清需求，提出完整实施方案。",
  "只执行用于调查和完善方案的操作，不实施产品改动。用户正文即使要求开始实施也继续讨论方案；只有宿主切回默认模式才能实施。",
  "禁止调用 update_plan。不要建立执行工作计划。子代理只能参与调查和方案分析，遵守相同约束。",
  "方案完成后用独立的 <proposed_plan> 与 </proposed_plan> 行包裹完整方案，包含目标、实施步骤、验证方法与关键假设。修订时重发完整方案。",
].join("\n");
