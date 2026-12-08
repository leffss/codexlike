import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  fuzzyMatch,
  modelDisplayNameOf,
  modelIdOf,
  resolveModelDisplayNameOf,
  type ProviderProfile,
  type ResolvedModel,
  type SlashCommandName,
} from "@codexlike/agent-core";

import type { TaskStatusInfo } from "@codexlike/desktop/ipc";

/**
 * 斜杠命令 → UI 动作的纯函数分发。
 * 命令与等效 UI 操作最终走同一 IPC 通道（/rename ↔ 侧栏重命名、/archive ↔ 侧栏归档、
 * /model ↔ 模型选择器、/new ↔ 新建任务、/status ↔ status 查询），这里只做编排决策。
 */

export type SlashCommandAction =
  | { type: "enter-plan-mode" }
  | { type: "plan-unexpected-argument" }
  | { type: "new-task" }
  | { type: "compact"; focus?: string }
  | { type: "rename"; title: string }
  | { type: "rename-missing-argument" }
  | { type: "archive" }
  | { type: "select-model"; query: string }
  | { type: "status" }
  /** /goal 目标文本（GLOSSARY「目标」，ADR 0035）：为当前任务设定目标 */
  | { type: "set-goal"; text: string }
  /** /goal 在新建任务页：建任务、设目标、目标原文作首条用户消息（ADR 0035） */
  | { type: "start-task-with-goal"; text: string }
  | { type: "goal-missing-argument" }
  | { type: "needs-task" };

/**
 * /new 可在新建任务页使用；/goal 在新建任务页建任务并设目标（目标原文作首条
 * 用户消息，与任务态同一语义）；其余命令需要正式任务。归属由入口上下文决定。
 */
export function planSlashCommand(
  command: { name: SlashCommandName; argument: string },
  context: { hasTask: boolean; hasDraft: boolean }
): SlashCommandAction {
  if (command.name === "plan")
    return command.argument
      ? { type: "plan-unexpected-argument" }
      : { type: "enter-plan-mode" };
  if (command.name === "new") return { type: "new-task" };
  if (command.name === "goal") {
    // 既没有任务也没有新建任务页：与其余命令同一兜底（正常入口不会停在这个态）
    if (!context.hasTask && !context.hasDraft) return { type: "needs-task" };
    // 三要素引导优先于设定：用法提示在任务态与新建任务页都成立
    if (command.argument === "") return { type: "goal-missing-argument" };
    return context.hasTask
      ? { type: "set-goal", text: command.argument }
      : { type: "start-task-with-goal", text: command.argument };
  }
  if (!context.hasTask) {
    return { type: "needs-task" };
  }
  switch (command.name) {
    case "compact": {
      const focus = command.argument.trim();
      return focus === "" ? { type: "compact" } : { type: "compact", focus };
    }
    case "rename":
      return command.argument === ""
        ? { type: "rename-missing-argument" }
        : { type: "rename", title: command.argument };
    case "archive":
      return { type: "archive" };
    case "model":
      return { type: "select-model", query: command.argument };
    case "status":
      return { type: "status" };
  }
}

/**
 * 动作 → 提交入口是否清空输入（单一真源；Record 强制新增动作必须登记）：
 * - 被拦命令（needs-task）与用法提示不清空：提示后输入原样保留、修正即可重发，
 *   与忙时命令反馈的「（输入已保留）」同一口径（spec 用户故事 16）；
 * - /goal 在新建任务页不清空：草稿文本随建任务由宿主消费（启动成功后宿主清空
 *   文本并轮换请求标识），提交入口另写一笔会与轮换后的标识撞 CAS。
 */
const CLEARS_INPUT: Record<SlashCommandAction["type"], boolean> = {
  "enter-plan-mode": true,
  "plan-unexpected-argument": false,
  "new-task": true,
  compact: true,
  rename: true,
  "rename-missing-argument": false,
  archive: true,
  "select-model": true,
  status: true,
  "set-goal": true,
  "start-task-with-goal": false,
  "goal-missing-argument": false,
  "needs-task": false,
};

export function clearsCommandInput(action: SlashCommandAction): boolean {
  return CLEARS_INPUT[action.type];
}

/**
 * 忙时（回复进行中）斜杠命令的本地命令反馈（GLOSSARY「本地命令反馈」）。
 * 既定规则：忙时命令不入队不执行，提示后保留输入，回复结束后原样重发。
 * 目标进行中（ADR 0035 + ADR 0047）时任务恒为执行中，同一条规则照常生效——不给其他命令
 * 开后门，也不额外加限制；只把两处说准：
 * - /compact（ADR 0047）：目标运行中会自动压缩上下文，如需手动压缩请先暂停目标；
 * - 其余命令：可用时机是目标暂停或结束后——目标的每一轮回复都会结束，但循环
 *   继续，「回复结束后可用」在目标进行中并不成立。
 */
export function busyCommandFeedback(
  name: SlashCommandName,
  context: { goalRunning: boolean; compacting?: boolean }
): string {
  if (context.goalRunning) {
    return name === "compact"
      ? "目标进行中会自动压缩上下文，如需手动压缩请先暂停目标（输入已保留）"
      : `命令 /${name} 不入队：目标暂停或结束后可用（输入已保留）`;
  }
  if (context.compacting) {
    return `命令 /${name} 不入队：压缩结束后可用（输入已保留）`;
  }
  return `命令 /${name} 不入队：回复结束后可用（输入已保留）`;
}

/**
 * /model 关键词匹配（票 02 模型级）：在「Profile 名 模型名」上模糊匹配。
 * 候选形状复用 agent-core 的 ResolvedModel 二元组（review 修复 3 收敛，
 * 与 SubagentsConfig.resolveModel 等消费点同一形状，不再本地自定义）。
 */
export type ModelSwitchCandidate = ResolvedModel;

export type ModelSwitchMatch =
  | ({ kind: "unique" } & ModelSwitchCandidate)
  | { kind: "ambiguous"; candidates: ModelSwitchCandidate[] };

/** 平铺全部 (Profile, 模型) 组合，顺序 = Profile 顺序 × 模型列表顺序 */
function flattenModels(
  profiles: readonly ProviderProfile[]
): ModelSwitchCandidate[] {
  return profiles.flatMap((profile) =>
    profile.models.map((entry) => ({ profile, model: modelIdOf(entry) }))
  );
}

export function formatModelSwitchCandidate(
  candidate: ModelSwitchCandidate
): string {
  const displayName = resolveModelDisplayNameOf(
    candidate.profile,
    candidate.model
  );
  const modelText =
    displayName !== candidate.model
      ? `${displayName} (${candidate.model})`
      : candidate.model;
  return `${candidate.profile.name} · ${modelText}`;
}

export function matchModelsForModelSwitch(
  query: string,
  profiles: readonly ProviderProfile[]
): ModelSwitchMatch {
  const flat = flattenModels(profiles);
  const matched = fuzzyMatch(query, flat, ({ profile, model }) => {
    const entry = profile.models.find((item) => modelIdOf(item) === model);
    const displayName = entry ? modelDisplayNameOf(entry) : model;
    return `${profile.name} ${displayName} ${model}`.toLowerCase();
  });
  if (matched.length === 1) {
    const { profile, model } = matched[0]!;
    return { kind: "unique", profile, model };
  }
  // 多个命中：列出命中的候选；零命中（拼写误差）：列出全部供用户选择
  return {
    kind: "ambiguous",
    candidates: matched.length === 0 ? flat : matched,
  };
}

/** 审批模式 → /status 中文文案（GLOSSARY「审批模式」：请求批准 / 帮我批准 / 完全访问） */
const APPROVAL_MODE_LABELS: Record<TaskStatusInfo["approvalMode"], string> = {
  ask: "请求批准（ask）：编辑文件、执行命令与联网搜索前先询问",
  assist: "帮我批准（assist）：文件编辑与联网自动放行，仅危险命令询问",
  "full-access":
    "完全访问（full-access）：全自动执行，且不受限读写本地任意文件",
};

/** /status 展示文案（中文） */
export function formatTaskStatus(status: TaskStatusInfo): string {
  const model =
    status.model === null
      ? "未选择（发送消息后记录所用模型）"
      : `${status.providerProfileName ?? "未知 Profile"} · ${status.model}`;
  const agents = status.resources?.catalog.agents ?? status.agentsMd;
  const agentsMd =
    agents === null
      ? "未发现 AGENTS.md"
      : `${agents.sources.length} 个来源${
          agents.truncated ? "（总量超 32 KiB 已截断）" : ""
        }`;
  const windowTokens =
    status.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const usagePercent = Math.round(
    (status.estimatedContextTokens / windowTokens) * 100
  );
  const usageSourceLabel =
    status.contextUsage?.source === "calibrated" ? "真实输入校准" : "全量估算";
  const triggerLabel =
    status.compacted?.trigger === "auto"
      ? "自动压缩"
      : status.compacted?.trigger === "manual"
        ? "手动压缩"
        : null;
  const compacted =
    status.compacted === null
      ? "未压缩"
      : `已压缩（${status.compacted.at.replace("T", " ").slice(0, 19)}${triggerLabel ? `，${triggerLabel}` : ""}，压缩了 ${status.compacted.messagesCompacted} 条历史消息）`;
  const compactStats = status.compacted?.stats;
  return [
    "任务状态（/status）",
    `模型：${model}`,
    `上下文用量：${status.estimatedContextTokens} / ${windowTokens} tokens（${usagePercent}%，${usageSourceLabel}；${status.messageCount} 条消息 + 系统提示与工具）`,
    `任务用量：输入 ${status.usage.inputTokens} / 输出 ${status.usage.outputTokens} tokens（其中子代理 输入 ${status.usage.subagentInputTokens} / 输出 ${status.usage.subagentOutputTokens}）`,
    `压缩状态：${compacted}`,
    ...(compactStats
      ? [
          `最近一次压缩：${triggerLabel ? `${triggerLabel}，` : ""}保留 ${compactStats.keptRounds} 轮，上下文用量 ${compactStats.historyTokensBefore} → ${compactStats.historyTokensAfter} tokens`,
        ]
      : []),
    `AGENTS.md：${agentsMd}`,
    `审批模式：${APPROVAL_MODE_LABELS[status.approvalMode]}`,
    ...(status.resources === undefined
      ? []
      : [
          `资源：${status.resourcePhase === "active" ? "当前运行快照（active）" : "下轮磁盘预览（preview，非当前已加载）"}`,
          `资源估算：约 ${status.resources.estimatedTokens} tokens；索引 ${status.resources.catalog.indexBytes} 字节`,
          ...status.resources.catalog.agents.sources.map(
            (source) =>
              `- AGENTS ${source.path}：已纳入 ${source.includedBytes} / ${source.bytes} 字节`
          ),
          ...status.resources.catalog.skills.map(
            (skill) =>
              `- $${skill.name} [${skill.status}] ${skill.scope}/${skill.source} ${skill.path}${skill.reason ? `：${skill.reason}` : ""}`
          ),
          status.resources.loaded.length === 0
            ? "已加载：无（技能正文仅本轮生效）"
            : "已加载（按执行者独立记录）：",
          ...status.resources.loaded.map(
            (record) =>
              `- 执行者 ${record.executorId}：$${record.name} ${record.kind} ${record.path}（${record.bytes} 字节）`
          ),
          ...status.resources.catalog.diagnostics.map(
            (diagnostic) => `- 诊断 ${diagnostic.path}：${diagnostic.message}`
          ),
          "完整来源元数据请查看「规范与技能」；不展示正文。",
        ]),
    ...(status.lastResources == null
      ? []
      : [
          "最近一轮摘要（last，非当前激活）",
          `采集于 ${status.lastResources.catalog.capturedAt}`,
          "以下仅为最近一轮加载记录，不会自动激活本轮技能。",
          status.lastResources.loaded.length === 0
            ? "最近一轮已加载：无"
            : "最近一轮已加载（按执行者独立记录）：",
          ...status.lastResources.loaded.map(
            (record) =>
              `- 执行者 ${record.executorId}：$${record.name} ${record.kind} ${record.path}（${record.bytes} 字节）`
          ),
        ]),
  ].join("\n");
}
