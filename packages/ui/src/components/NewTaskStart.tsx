import type { TaskListItem } from "@codexlike/desktop/ipc";
import { ComposerModeChip } from "./ComposerModeChip";
import { type KeyboardEvent } from "react";
import {
  type ApprovalMode,
  type ProjectRecord,
  type ProviderProfile,
  type SkillDescriptor,
} from "@codexlike/agent-core";
import type { NewTaskDraft } from "../lib/workspace-state";
import { useComposerMenu } from "../lib/use-composer-menu";
import { APPROVAL_MODE_OPTIONS } from "../lib/composer-options";
import { WorkspaceModeSelector } from "./WorkspaceModeSelector";
import { ComposerSelect } from "./ComposerSelect";
import { ComposerMenuList } from "./ComposerMenuList";
import { ComposerShortcuts } from "./ComposerShortcuts";
import { ApprovalModeIcon, ArrowUpIcon } from "./ComposerIcons";
import { ModelThinkingSelect } from "./ModelThinkingSelect";
import { VoiceInputButton } from "./VoiceInputButton";

/**
 * 新建任务居中起点页（ADR 0026 变体 A「决策台」，票 01 骨架转正）：
 * 草稿态主列采用星云布局，按可视高度定位输入卡，最近任务条数不影响输入框位置。
 * 标题行右侧为项目归属选择器（票 02：可选某项目或不选，切换即
 * 切换入口，由上层走 startCreateTask 同语义恢复对应入口的持久草稿）；
 * 工作区位于输入卡顶部（项目任务：路径 + 本地/Worktree 切换；独立任务：专用
 * 目录文案 + 选择已有目录/回退）；审批/模型/思考一级呈现（技能不入一级：
 * 输入框 `$` 直调，placeholder 承载发现性）；专属输入卡壳（更大输入区、
 * 圆形上箭头发送按钮、空输入禁用）。
 *
 * 域语义红线（spec「实现决策」）：本组件只动呈现层——草稿字段经
 * onEditDraft 写回既有 NewTaskDraft（requestId/projectId 不可改），
 * 归属切换只发 onSwitchProject 回调（持久草稿的加载/重置由上层承担），
 * 首条发送才创建任务、失败保留输入由 WorkspacePage 的 sendFirst 承担；
 * 独立任务（projectId === null）无 Worktree 选项。无 Profile 时整体
 * 替换为配置引导卡（spec 用户故事 10）。
 */
export interface NewTaskStartProps {
  tasks?: readonly TaskListItem[];
  onOpenTask?: (id: string) => void;
  resourcePicker?: import("react").ReactNode;
  draft: NewTaskDraft;
  /** 当前归属解析结果（WorkspacePage 上提计算）：draft.projectId 命中的项目，独立任务为 null */
  project: ProjectRecord | null;
  projects: readonly ProjectRecord[];
  profiles: readonly ProviderProfile[];
  /** @引用 菜单候选（工作区文件） */
  workspaceFiles: readonly string[];
  /** 技能候选（$ 菜单）；打开技能菜单时经 onOpenSkills 重新发现 */
  skills?: readonly SkillDescriptor[];
  onOpenSkills: () => void;
  /** 草稿字段写回（text/workspacePath/workspaceMode/审批/模型/思考等） */
  onEditDraft: (
    patch: Partial<Omit<NewTaskDraft, "requestId" | "projectId">>
  ) => void;
  /** 切换任务归属 = 切换入口（上层走 startCreateTask 同语义恢复对应入口持久草稿） */
  onSwitchProject: (projectId: string | null) => void;
  /** 「选择已有目录」（原生目录对话框），仅独立任务 */
  onSelectWorkspace: () => void;
  /** 审批模式切换（full-access 的风险确认弹层由 WorkspacePage 统一拦截） */
  onSelectApprovalMode: (mode: ApprovalMode) => void;
  canSelectGoalMode?: () => boolean;
  /** 提交输入（斜杠命令/首条消息由上层 resolveComposerSubmission 分发） */
  onSend: (text: string) => void;
  onOpenSettings: () => void;
}

/** 归属选择器中「不选项目（独立任务）」的值（ComposerSelect 值域为 string） */
const STANDALONE_PROJECT_VALUE = "standalone";

/** 静态曲线置于内容下方，不参与滚动和命中测试。 */
const sky = (
  <svg
    aria-hidden="true"
    className="nebula-sky"
    viewBox="0 0 1200 460"
    preserveAspectRatio="none"
  >
    <defs>
      <linearGradient id="nebula-silk">
        <stop stopColor="#5e6fff" />
        <stop offset=".34" stopColor="#b197ff" />
        <stop offset=".51" stopColor="#ffffff" stopOpacity=".2" />
        <stop offset=".78" stopColor="#be65fc" />
        <stop offset="1" stopColor="#ff93b1" />
      </linearGradient>
    </defs>
    <g
      fill="none"
      stroke="url(#nebula-silk)"
      strokeWidth="1.7"
      strokeOpacity=".5"
    >
      {Array.from({ length: 80 }, (_, i) => (
        <path
          key={i}
          d={`M-10 ${96 + i * 2.5}C220 ${380 - i * 4.3} 295 ${110 + i * 3.4} 540 302 S900 ${360 - i * 5.2} 1210 ${85 + i * 3}`}
        />
      ))}
    </g>
  </svg>
);
const prompts = [
  [
    "审查代码",
    "请审查当前工作区的改动，重点关注",
    "M7 6l-6 6 6 6M17 6l6 6-6 6M14 3l-4 18",
  ],
  [
    "修复错误",
    "请定位并修复以下错误：",
    "M8 4h8v4H8zM6 8h12v7a6 6 0 0 1-12 0zM3 6l3 4m12 0 3-4M2 14h4m12 0h4M3 21l4-3m10 0 4 3",
  ],
  ["编写测试", "请为以下功能补充测试：", "M5 2h10l4 4v16H5zM8 13l3 3 5-6"],
] as const;

function RecentTasks({ tasks = [], onOpenTask, draft }: NewTaskStartProps) {
  const recent = tasks
    .filter(
      (t) =>
        t.archivedAt === null &&
        (!draft.projectId || t.projectId === draft.projectId)
    )
    .sort((a, b) =>
      (b.lastUsedAt ?? b.createdAt).localeCompare(a.lastUsedAt ?? a.createdAt)
    )
    .slice(0, 3);
  if (!recent.length || !onOpenTask) return null;
  return (
    <section className="mt-[clamp(0.5rem,4cqh,2rem)] flex min-h-[72px] flex-col">
      <h2 className="mb-2 text-sm font-semibold">最近任务</h2>
      <div
        className="overflow-y-auto overscroll-contain"
        data-testid="recent-task-list"
      >
        {recent.map((t) => (
          <button
            key={t.id}
            type="button"
            disabled={draft.busy}
            onClick={() => onOpenTask(t.id)}
            className="flex w-full items-center gap-3 rounded-lg px-2 py-3 text-left text-sm hover:bg-hover"
          >
            <svg
              aria-hidden="true"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              className="text-accent"
              stroke="currentColor"
              strokeWidth="1.7"
              fill="none"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M12 6v6l4 2" />
            </svg>
            <span className="min-w-0 flex-1 truncate">{t.title}</span>
            <time
              className="text-xs text-fg-muted"
              dateTime={t.lastUsedAt ?? t.createdAt}
            >
              {new Date(t.lastUsedAt ?? t.createdAt).toLocaleDateString(
                "zh-CN"
              )}
            </time>
            <span aria-hidden="true">›</span>
          </button>
        ))}
      </div>
    </section>
  );
}

function StartLayout({ children }: { children: import("react").ReactNode }) {
  return (
    <div
      data-testid="new-task-start"
      className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {/* 背景铺到透明滚动槽下方，只有内容参与滚动。 */}
      {sky}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto [container-type:size] [scrollbar-gutter:stable_both-edges]">
        {children}
      </div>
    </div>
  );
}

export function NewTaskStart(props: NewTaskStartProps) {
  const { draft, projects, project } = props;
  const isStandalone = draft.projectId === null;

  // 无 Provider Profile：起点卡整体替换为配置引导卡（spec 用户故事 10），
  // 不渲染残缺表单
  if (props.profiles.length === 0) {
    return (
      <StartLayout>
        <div className="mx-auto flex min-h-full w-full max-w-md flex-1 items-center justify-center px-6 py-12">
          <div
            data-testid="draft-empty-start"
            className="w-full rounded-xl bg-surface p-8 text-center"
          >
            <div className="text-xl font-semibold tracking-wide text-fg">
              CodexLike
            </div>
            <p className="mt-3 text-sm text-fg-muted">
              尚未配置模型，新建任务需要至少一个可用的模型接入。
            </p>
            <button
              type="button"
              data-testid="draft-goto-settings"
              onClick={props.onOpenSettings}
              className="mt-5 rounded bg-accent px-4 py-2 text-sm font-medium text-on-accent hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              前往设置配置接入
            </button>
          </div>
        </div>
      </StartLayout>
    );
  }

  const workspacePath = draft.workspacePath ?? project?.workspacePath ?? null;

  return (
    <StartLayout>
      <div className="mx-auto flex min-h-0 w-full max-w-[800px] flex-auto flex-col px-2 pb-2 pt-[max(0.5rem,calc(50cqh_-_17rem))]">
        <div className="flex min-h-0 flex-auto flex-col [&>div]:shrink-0">
          <div className="mb-6 text-center [@container(max-height:640px)]:mb-2">
            <svg
              className="mx-auto mb-2 text-accent [@container(max-height:640px)]:hidden"
              aria-hidden="true"
              width="38"
              height="38"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              viewBox="0 0 24 24"
            >
              <path d="M10 3Q9 12 1 13q8 1 9 9 1-8 9-9-8-1-9-10M19 1v7M15.5 4.5h7" />
            </svg>
            <h1 className="text-[clamp(24px,3vw,38px)] font-bold tracking-tight">
              今天想构建什么？
            </h1>
          </div>
          <div className="nebula-composer p-[15px]">
            <div className="mb-2 flex items-center justify-between gap-3">
              <span className="shrink-0 text-sm font-semibold text-accent">
                新建任务
              </span>
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-xs text-fg-subtle">项目</span>
                <ComposerSelect
                  testId="draft-project-select"
                  label="项目"
                  value={draft.projectId ?? STANDALONE_PROJECT_VALUE}
                  disabled={draft.busy}
                  options={[
                    {
                      value: STANDALONE_PROJECT_VALUE,
                      label: "不选项目（独立任务）",
                      title: "不选项目，作为独立任务创建",
                    },
                    ...projects.map((item) => ({
                      value: item.id,
                      label: item.name,
                      title: item.workspacePath,
                    })),
                  ]}
                  onSelect={(value) =>
                    props.onSwitchProject(
                      value === STANDALONE_PROJECT_VALUE ? null : value
                    )
                  }
                  className="min-w-0 max-w-[320px]"
                />
              </div>
            </div>

            <div
              data-testid="draft-workspace-info"
              className="mb-3 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 border-b border-line pb-3"
            >
              <div className="flex items-center gap-2 text-xs text-fg-muted">
                <svg
                  width="16"
                  height="16"
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  fill="none"
                >
                  <path d="M2 5h8l3 3h9v12H2z" />
                </svg>{" "}
                工作区
                {!isStandalone &&
                  (draft.workspaceMode ?? "local") === "worktree" && (
                    <span className="hidden text-fg-subtle @[560px]:inline">
                      来源目录，发送后使用隔离工作区
                    </span>
                  )}
              </div>
              <span
                data-testid="workspace-path"
                title={workspacePath ?? undefined}
                className="min-w-0 truncate font-mono text-xs text-fg"
              >
                {workspacePath ?? "应用专用持久目录（发送第一条消息后分配）"}
              </span>
              <div className="col-span-2 flex h-8 items-center overflow-x-auto whitespace-nowrap [&>label]:flex-nowrap">
                {!isStandalone && (
                  <WorkspaceModeSelector
                    mode={draft.workspaceMode ?? "local"}
                    busy={draft.busy}
                    onModeChange={(workspaceMode) => {
                      if (!draft.busy)
                        props.onEditDraft({ workspaceMode, error: null });
                    }}
                  />
                )}
                {/* 独立任务：专用持久目录为默认，可选择已有目录并回退（无 Worktree） */}
                {isStandalone && !draft.workspacePath && (
                  <button
                    type="button"
                    data-testid="draft-select-workspace"
                    disabled={draft.busy}
                    onClick={props.onSelectWorkspace}
                    className="shrink-0 rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    选择已有目录
                  </button>
                )}
                {isStandalone && draft.workspacePath && (
                  <button
                    type="button"
                    data-testid="draft-managed-workspace"
                    disabled={draft.busy}
                    onClick={() =>
                      props.onEditDraft({ workspacePath: undefined })
                    }
                    className="shrink-0 rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    使用专用目录
                  </button>
                )}
              </div>
            </div>

            {/* 专属输入卡壳：更大输入区 + 圆形上箭头发送按钮（composer 同款）；
              `/`·`@`·`$` 菜单复用 composer 系子件与 lib */}
            <StartComposer {...props} />
          </div>
          <RecentTasks {...props} />
        </div>
      </div>
    </StartLayout>
  );
}

/** 新建起点页专属输入卡（票 01）：菜单交互与 MessageComposer 同构（useComposerMenu 共享），行为差异只有三处——textarea 更高、placeholder 承载 `$ 技能` 发现性、无队列/停止等任务态控件。 */
function StartComposer(props: NewTaskStartProps) {
  const { draft } = props;

  // `/`·`@`·`$` 菜单宿主：状态机与键盘导航收拢在 useComposerMenu
  //（与 MessageComposer 共用），本组件只保留提交与新建态键处理。
  const {
    inputValue: value,
    menu,
    textareaRef,
    syncMenu,
    commitText,
    computerUseAvailable,
    insertShortcut,
    goalDraft,
    clearGoalDraft,
    expandComputerUseCommand,
    handleTyping,
    selectItem,
    handleMenuKeyDown,
    resetMenu,
  } = useComposerMenu({
    value: draft.text,
    onTextCommit: (next) => props.onEditDraft({ text: next }),
    onSend: props.onSend,
    canSubmit: !draft.busy,
    readOnly: draft.busy,
    canSelectGoalMode: props.canSelectGoalMode,
    workspaceFiles: props.workspaceFiles,
    skills: props.skills,
    onOpenSkills: props.onOpenSkills,
  });
  const canSend = value.trim() !== "" && !draft.busy;
  const mode =
    draft.collaborationMode === "plan" ? "plan" : goalDraft ? "goal" : null;

  function submit() {
    // 空白检查不改原文；提交解析（斜杠命令/首条消息）由上层统一分发
    if (draft.text.trim() === "" || draft.busy) return;
    if (expandComputerUseCommand(draft.text)) return;
    props.onSend(draft.text);
    resetMenu();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (handleMenuKeyDown(event)) return;
    // Enter 发送，Shift+Enter 换行
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      submit();
    }
  }

  const composer = (
    <form
      data-testid="new-task-composer"
      className="rounded-xl"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="relative">
        {menu !== null && (
          <ComposerMenuList
            menu={menu}
            onSelectItem={selectItem}
            caretIndex={() =>
              textareaRef.current?.selectionStart ?? value.length
            }
          />
        )}
        <textarea
          ref={textareaRef}
          readOnly={draft.busy}
          data-testid="composer-input"
          value={value}
          onChange={(event) => {
            handleTyping(
              event.target.value,
              event.target.selectionStart ?? event.target.value.length
            );
          }}
          onClick={(event) => {
            const caret = event.currentTarget.selectionStart ?? value.length;
            syncMenu(value, caret);
          }}
          onKeyDown={onKeyDown}
          placeholder="描述这个任务要做什么…（/ 命令 · @ 文件 · $ 技能）"
          rows={4}
          className="min-h-[84px] w-full resize-y bg-transparent px-1 text-sm leading-[1.7] text-fg placeholder:text-fg-subtle focus:outline-none"
        />
      </div>
      {draft.error && (
        <p
          data-testid="draft-error"
          role="alert"
          className="mt-2 break-words text-xs text-danger-fg"
        >
          {draft.error}
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="inline-flex min-w-0 items-center gap-2">
            {props.resourcePicker}
            <ComposerShortcuts
              disabled={draft.busy}
              computerUseAvailable={computerUseAvailable}
              onPlan={
                mode === "goal"
                  ? undefined
                  : () => props.onEditDraft({ collaborationMode: "plan" })
              }
              onInsert={insertShortcut}
            />
            <ComposerSelect
              testId="approval-mode-select"
              className="min-w-0 shrink"
              label="审批模式"
              value={draft.approvalMode}
              disabled={draft.busy}
              options={APPROVAL_MODE_OPTIONS}
              onSelect={props.onSelectApprovalMode}
              renderIcon={(mode) => (
                <ApprovalModeIcon
                  mode={mode}
                  className={`h-3 w-3 ${mode === "full-access" ? "text-warn-fg" : ""}`}
                />
              )}
            />
            {mode && (
              <ComposerModeChip
                mode={mode}
                disabled={draft.busy}
                onClose={
                  mode === "plan"
                    ? () => props.onEditDraft({ collaborationMode: "default" })
                    : clearGoalDraft
                }
              />
            )}
          </div>
          <ModelThinkingSelect
            className="min-w-0 max-w-56 shrink"
            profiles={props.profiles}
            selectedProfileId={draft.providerProfileId}
            selectedModel={draft.model}
            thinkingEffort={draft.thinkingEffort}
            disabled={draft.busy}
            onSelectModel={(providerProfileId, model) =>
              props.onEditDraft({ providerProfileId, model })
            }
            onSelectThinkingEffort={(thinkingEffort) =>
              props.onEditDraft({ thinkingEffort })
            }
          />
        </div>

        <div className="flex items-center gap-2">
          <VoiceInputButton
            disabled={draft.busy}
            onInsert={(text) => {
              const next = `${value}${value && !value.endsWith("\n") ? "\n" : ""}${text}`;
              commitText(next, next.length);
            }}
          />
          <button
            type="submit"
            data-testid="composer-send"
            disabled={!canSend}
            title="发送（Enter 发送，Shift+Enter 换行）"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-hover disabled:text-fg-subtle"
          >
            <ArrowUpIcon className="h-4 w-4" />
          </button>
        </div>
      </div>
    </form>
  );

  return (
    <>
      {composer}
      {!value && !draft.text && !draft.busy && (
        <div className="mt-3 flex flex-wrap justify-center gap-2 border-t border-line pt-3">
          {prompts.map(([label, text, path]) => (
            <button
              type="button"
              key={label}
              className="flex items-center gap-2 rounded-xl bg-surface-muted px-3 py-2 text-xs text-fg-muted hover:bg-selected hover:text-accent"
              onClick={() => {
                commitText(text, text.length);
                textareaRef.current?.focus();
              }}
            >
              <svg
                width="16"
                height="16"
                className="text-accent"
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d={path} />
              </svg>
              {label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
