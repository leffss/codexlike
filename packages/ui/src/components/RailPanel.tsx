import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import type {
  GitFileChange,
  GitFileDiff,
  TerminalSessionRecord,
} from "@codexlike/agent-core";

import {
  CHANGE_KIND_CLASSES,
  CHANGE_KIND_LABELS,
} from "../lib/git-change-kind";
import { languageForPath } from "../lib/diff-language";
import { useTerminalSessions } from "../lib/use-terminal-sessions";
import { GitActions } from "./GitActions";
import { RAIL_TAB_ITEMS, type RailTab } from "../lib/inspection-rail";
import type { useGitStatus } from "../lib/use-git-status";
import { SubagentRailPanelBody, type SubagentFocus } from "./SubagentRailPanel";
import { TerminalRailPanelBody, type TerminalFocus } from "./TerminalRailPanel";
import type { SubagentSegment } from "../lib/task-view";

const MonacoDiff = lazy(() => import("./MonacoDiff"));

/** 拖拽分栏约束（px）：右栏最小宽、正文最小宽、默认宽（25rem） */
const RAIL_MIN_WIDTH = 320;
const STREAM_MIN_WIDTH = 480;
const RAIL_DEFAULT_WIDTH = 400;

/**
 * 宽度夹取（拖拽与方向键共用）：右栏最小宽 RAIL_MIN_WIDTH、上限 max
 * （= 分栏容器宽 − 正文最小宽 STREAM_MIN_WIDTH）；导出供单测。
 */
export function clampRailWidth(width: number, max: number): number {
  return Math.min(max, Math.max(RAIL_MIN_WIDTH, width));
}

export function RailPanel(props: {
  open: boolean;
  activeTab: RailTab | null;
  openTabs: readonly RailTab[];
  onSelectTab: (tab: RailTab) => void;
  onCloseTab: (tab: RailTab) => void;
  taskId: string | null;
  taskTitle: string | null;
  selectedProfileId: string;
  git: ReturnType<typeof useGitStatus>;
  selectedPath: string | null;
  onSelectFile: (path: string) => void;
  /** 子代理段（ADR 0020）：子代理 tab 的数据来源（消息段中过滤） */
  subagents: SubagentSegment[];
  /** 定位信号（消息流标记行点击）：切到子代理 tab 并选中对应子代理 */
  subagentFocus: SubagentFocus | null;
  /** 定位信号（消息流终端标记行点击，ADR 0033 票 06）：切到终端 tab 并直跳详情页 */
  terminalFocus: TerminalFocus | null;
  /**
   * 终端会话名索引（ADR 0033 read 锚点）：sessionId → 会话名，子代理详情
   * 工具流的 read 锚点行按此显示会话名；无对应会话（跨任务旧锚点）回退
   * sessionId 呈现
   */
  terminalNames?: Map<string, string>;
  /** read 锚点「右栏查看」（子代理详情流）：开右栏终端 tab 并直跳详情页 */
  onOpenTerminal?: (sessionId: string) => void;
  /**
   * 终端会话恢复快照（ADR 0033 票 08）：view 并行字段的已退出记录（含
   * 快照文本）——useTerminalSessions 初始拉取的恢复数据源（重启后内存
   * 注册表为空，record 进合并层数据源、进段投影丢弃快照）。
   */
  restoredTerminals: TerminalSessionRecord[];
  /**
   * tab 行行尾插槽：右栏打开时最小化/最大化/关闭按钮落在这里（右栏第一行
   * 右侧）；缺省为空。
   */
  headerTrailing?: ReactNode;
}) {
  const taskId = props.taskId;
  const hasTask = taskId !== null;
  const tab = props.activeTab;
  const selectTab = props.onSelectTab;
  const closeTab = props.onCloseTab;
  /** 从菜单打开新标签，或切到横向滚动区中的已有标签。 */
  const [tabMenuOpen, setTabMenuOpen] = useState(false);
  const tabMenuRef = useRef<HTMLDivElement | null>(null);
  const tablistRef = useRef<HTMLDivElement | null>(null);

  // 下拉收起三连：点外（捕获 pointerdown）与 Esc；右栏关闭时一并复位。
  useEffect(() => {
    if (!tabMenuOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        tabMenuRef.current !== null &&
        tabMenuRef.current.contains(event.target)
      )
        return;
      setTabMenuOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setTabMenuOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [tabMenuOpen]);
  useEffect(() => {
    if (!props.open) setTabMenuOpen(false);
  }, [props.open]);
  // 切 tab 后把当前激活 tab 滚进可视区（含从下拉切到被遮挡的 tab）：
  // 保证「当前 focus 的 tab」始终可见，不被横向滚动区裁掉。
  useEffect(() => {
    tablistRef.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [tab, props.open]);

  // 终端会话列表（ADR 0033 票 04）：list-for 初始 + terminal-* 事件增量
  // 归并，切任务时重建（hook 内 generation 守卫）；票 08 起并入恢复快照
  // 记录（props.restoredTerminals，view 并行字段）初始化「已退出」组。
  // 任务切换后清掉选中文件同款口径，详情页选中态由 TerminalRailPanelBody
  // 会话存在性自然回退（会话随任务重建，切任务即回列表页语义）。
  const terminalSessions = useTerminalSessions(taskId, props.restoredTerminals);

  const { status, files, loading, error, refresh, version } = props.git;
  const [commitPaths, setCommitPaths] = useState<string[]>([]);
  const [commitCheckToken, setCommitCheckToken] = useState("");
  const [selectionTask, setSelectionTask] = useState(taskId);
  if (selectionTask !== taskId) {
    setSelectionTask(taskId);
    setCommitPaths([]);
  }

  // ===== 拖拽分栏：宽度内存态（会话内保持；不持久化） =====
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const [railWidth, setRailWidth] = useState(RAIL_DEFAULT_WIDTH);
  const [dragging, setDragging] = useState(false);
  const dragStart = useRef<{ x: number; width: number; max: number } | null>(
    null
  );

  /** 宽度上限 = 分栏行（父级：主列 + 本右栏）宽 − 正文最小宽。
   *  注意量的是父级行而非本组件根节点——后者只含分隔条+右栏自身，
   *  减正文最小宽会得负值（原型踩坑转正记录）。 */
  function rowMaxWidth(): number {
    const row = layoutRef.current?.parentElement;
    if (row === null || row === undefined) return RAIL_DEFAULT_WIDTH;
    return row.getBoundingClientRect().width - STREAM_MIN_WIDTH;
  }

  function startDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (layoutRef.current === null) return;
    // 阻止 pointerdown 默认行为（否则合成 mouse 事件会开启原生文本划选）
    event.preventDefault();
    // 正文最小宽在拖动起点测一次（拖动期间窗口尺寸变化不在考虑内）
    const max = rowMaxWidth();
    dragStart.current = { x: event.clientX, width: railWidth, max };
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
    // 拖动期间禁选中（防正文文字被划选）并统一光标
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
  }

  function onDragMove(event: ReactPointerEvent<HTMLDivElement>) {
    const start = dragStart.current;
    if (start === null) return;
    // 右栏在右侧：向左拖 = 变宽；双端夹取最小宽
    const next = start.width + (start.x - event.clientX);
    setRailWidth(clampRailWidth(next, start.max));
  }

  function endDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (dragStart.current === null) return;
    dragStart.current = null;
    setDragging(false);
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function onSeparatorKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    // ← 拉宽右栏，→ 收窄（与拖动方向一致），步进 24px
    const delta = event.key === "ArrowLeft" ? 24 : -24;
    setRailWidth((width) => clampRailWidth(width + delta, rowMaxWidth()));
  }

  // 任务切换后清掉选中文件，避免展示上一个任务的 diff
  // tab 徽章：运行中/排队中的子代理数（已完成不计数，title 说明语义）
  const runningSubagents = props.subagents.filter(
    (item) => item.state === "running" || item.state === "queued"
  ).length;

  // 终端 tab 徽章：运行中会话计数（已退出不计数，ADR 0033 票 04；
  // record.status 为准——activity 字段是任务执行态，不进终端口径）
  const runningTerminals = terminalSessions.sessions.filter(
    (item) => item.status === "running"
  ).length;

  // 打开瞬间把记忆宽度夹到当前容器上限（窄窗口下 400 默认宽会把正文
  // 压穿 480 最小宽；上限优先——右栏跟随容器收窄保布局不溢出）
  useEffect(() => {
    if (!props.open) return;
    if (layoutRef.current === null) return;
    setRailWidth((width) => clampRailWidth(width, rowMaxWidth()));
  }, [props.open]);

  const selectedFile =
    files.find((file) => file.path === props.selectedPath) ?? null;

  if (!props.open || tab === null) return null;

  // tab 按钮组（两种行结构共用：默认自动换行；带行尾插槽时单行滚动）
  const tabButtons = (
    <>
      {props.openTabs.includes("changes") && (
        <div className="window-no-drag flex shrink-0 items-center rounded-md hover:bg-hover">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "changes"}
            data-testid="rail-tab-changes"
            onClick={() => selectTab("changes")}
            className={`window-no-drag shrink-0 rounded-md px-2.5 py-[5px] text-xs ${
              tab === "changes"
                ? "bg-surface-muted font-semibold text-fg"
                : "text-fg-muted hover:bg-hover hover:text-fg"
            }`}
          >
            改动
            {/* 具体修改数紧跟标题（不截断；标题栏开关角标才有 99+ 限制） */}
            <span
              className={`ml-1 rounded-full px-1.5 py-0.5 text-xs ${
                files.length > 0
                  ? tab === "changes"
                    ? "bg-accent/15 text-accent"
                    : "bg-accent/10 text-fg-muted"
                  : "bg-surface-muted text-fg-subtle"
              }`}
            >
              {files.length}
            </span>
          </button>
          <button
            type="button"
            data-testid="rail-tab-close-changes"
            aria-label="关闭改动"
            title="关闭改动"
            onClick={() => closeTab("changes")}
            className="rounded p-1 text-fg-subtle hover:text-fg"
          >
            ×
          </button>
        </div>
      )}
      {props.openTabs.includes("subagents") && (
        <div className="window-no-drag flex shrink-0 items-center rounded-md hover:bg-hover">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "subagents"}
            data-testid="rail-tab-subagents"
            onClick={() => selectTab("subagents")}
            className={`window-no-drag shrink-0 rounded-md px-2.5 py-[5px] text-xs ${
              tab === "subagents"
                ? "bg-surface-muted font-semibold text-fg"
                : "text-fg-muted hover:bg-hover hover:text-fg"
            }`}
          >
            子代理
            {runningSubagents > 0 && (
              <span
                data-testid="subagent-rail-badge"
                title={`${runningSubagents} 个子代理运行中或排队（不含已完成）`}
                className="ml-1 rounded-full bg-warn-bg px-1.5 py-0.5 text-xs text-warn-fg"
              >
                {runningSubagents}
              </span>
            )}
          </button>
          <button
            type="button"
            data-testid="rail-tab-close-subagents"
            aria-label="关闭子代理"
            title="关闭子代理"
            onClick={() => closeTab("subagents")}
            className="rounded p-1 text-fg-subtle hover:text-fg"
          >
            ×
          </button>
        </div>
      )}
      {props.openTabs.includes("terminals") && (
        <div className="window-no-drag flex shrink-0 items-center rounded-md hover:bg-hover">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "terminals"}
            data-testid="rail-tab-terminals"
            onClick={() => selectTab("terminals")}
            className={`window-no-drag shrink-0 rounded-md px-2.5 py-[5px] text-xs ${
              tab === "terminals"
                ? "bg-surface-muted font-semibold text-fg"
                : "text-fg-muted hover:bg-hover hover:text-fg"
            }`}
          >
            终端
            {runningTerminals > 0 && (
              <span
                data-testid="terminal-rail-badge"
                title={`${runningTerminals} 个终端会话运行中（不含已退出）`}
                className="ml-1 rounded-full bg-warn-bg px-1.5 py-0.5 text-xs text-warn-fg"
              >
                {runningTerminals}
              </span>
            )}
          </button>
          <button
            type="button"
            data-testid="rail-tab-close-terminals"
            aria-label="关闭终端"
            title="关闭终端"
            onClick={() => closeTab("terminals")}
            className="rounded p-1 text-fg-subtle hover:text-fg"
          >
            ×
          </button>
        </div>
      )}
    </>
  );

  return (
    <div ref={layoutRef} className="relative flex min-h-0 min-w-0">
      {/* 拖拽分隔条：双端最小宽夹取；双击复位；←/→ 微调。绝对定位骑缝、
          不占布局宽——卡片间距由外层 gap 决定（命中区 10px 跨缝 + 右栏左内距）。 */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整右栏宽度"
        data-testid="rail-separator"
        tabIndex={0}
        title="拖动调整右栏宽度（正文与右栏都有最小宽度限制）；双击复位"
        onPointerDown={startDrag}
        onPointerMove={onDragMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => setRailWidth(RAIL_DEFAULT_WIDTH)}
        onKeyDown={onSeparatorKeyDown}
        className={`absolute inset-y-0 -left-1 z-10 w-2.5 cursor-col-resize select-none transition-colors ${
          // D 语言：平时隐形融入画布，hover/拖动现形为 fg 淡色条
          //（= 原型 rgba(55,53,47,0.14)，随主题 fg 自动换向）
          dragging ? "bg-fg/15" : "hover:bg-fg/15"
        }`}
      />
      <aside
        aria-label="检视右栏"
        data-testid="rail-panel"
        style={{ width: railWidth }}
        className="flex shrink-0 flex-col rounded-xl border border-line bg-canvas text-sm shadow-floating"
      >
        {/* tab 行：去描边按钮，激活 = 暖灰底 + 字重 600（D 语言，非描边
            胶囊）。与消息卡首行同高（h-10）同内距（px-3）：右栏开合时窗口
            按钮在两行之间平移，垂直中心与左右内距完全一致，不发生跳动。
            行内不换行——tab 区自己横向滚动，窗口按钮 shrink-0 钉在最右，
            右栏再窄也留在第一行。 */}
        <div className="window-titlebar-drag relative flex h-10 shrink-0 items-center border-b border-line px-3">
          {/* 「改动」之前的 tab 下拉入口：窄右栏下 tab 行横向滚动，
              从这里可直接切到被遮挡的 tab。弹层锚在整行下方（top-full），
              不覆盖 tab 行本身；切换后由下方 effect 把激活 tab 滚进可视区。 */}
          <div ref={tabMenuRef} className="window-no-drag shrink-0">
            <button
              type="button"
              data-testid="rail-tab-menu"
              aria-haspopup="menu"
              aria-expanded={tabMenuOpen}
              title="切换右栏面板"
              aria-label="切换右栏面板"
              onClick={() => setTabMenuOpen((open) => !open)}
              className="flex h-6 w-6 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent"
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                {/* 双箭头（chevrons-down）：与单箭头的普通下拉区分，强调
                    「这里是被遮挡 tab 的更多入口」 */}
                <path d="M4 3.8l4 3.6 4-3.6" />
                <path d="M4 8.6l4 3.6 4-3.6" />
              </svg>
            </button>
            {tabMenuOpen && (
              <div
                role="menu"
                aria-label="右栏面板"
                data-testid="rail-tab-menu-list"
                // 弹层统一语汇（ADR 0028）：白卡 + line 发丝线 + shadow-popover
                className="absolute left-2.5 top-full z-30 mt-1 w-40 rounded-[10px] border border-line bg-surface p-1 shadow-popover"
              >
                {RAIL_TAB_ITEMS.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    role="menuitemradio"
                    aria-checked={tab === item.key}
                    data-testid={`rail-tab-menu-item-${item.key}`}
                    onClick={() => {
                      selectTab(item.key);
                      setTabMenuOpen(false);
                    }}
                    className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${
                      tab === item.key
                        ? "bg-surface-muted font-semibold text-fg"
                        : "text-fg-muted hover:bg-hover hover:text-fg"
                    }`}
                  >
                    <span className="flex-1">{item.label}</span>
                    {tab === item.key && (
                      <span aria-hidden="true" className="text-accent">
                        ✓
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div
            ref={tablistRef}
            role="tablist"
            aria-label="右栏面板切换"
            className="ml-1 flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {tabButtons}
          </div>
          <div className="window-no-drag ml-1 flex shrink-0 items-center">
            {props.headerTrailing}
          </div>
        </div>
        {tab === "changes" ? (
          <div
            data-testid="changes-panel"
            role="tabpanel"
            className="flex min-h-0 flex-1 flex-col"
          >
            {/* 当前分支行：修改文件列表上方；行尾「刷新」 */}
            {status?.isGitRepo === true && (
              <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-3 py-2 text-xs text-fg-muted">
                当前分支：
                <span
                  data-testid="changes-branch"
                  className="truncate rounded bg-code-bg px-1.5 py-0.5 font-mono text-accent"
                  title="当前分支"
                >
                  {status.branch ?? "（无提交历史）"}
                </span>
                <button
                  type="button"
                  data-testid="changes-refresh"
                  onClick={refresh}
                  disabled={loading}
                  className="ml-auto shrink-0 text-xs text-fg-muted hover:text-fg disabled:opacity-50"
                  title="重新读取 git 状态"
                >
                  刷新
                </button>
              </div>
            )}
            {error !== null ? (
              <p className="px-3 pb-2 text-xs text-danger-fg">{error}</p>
            ) : !hasTask ? (
              <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-xs text-fg-muted">
                新建任务暂无改动，发送第一条消息后可检视。
              </div>
            ) : !loading && status?.isGitRepo === false ? (
              <div
                data-testid="changes-not-git"
                className="m-3 rounded-lg bg-surface-muted p-3 text-sm text-fg-muted"
              >
                非 git 工作区：当前任务绑定的目录不受 git
                管理，无法查看改动或提交。
              </div>
            ) : (
              <ul className="max-h-[45%] shrink-0 overflow-auto py-0.5">
                {loading && (
                  <li className="px-3 py-1.5 text-xs text-fg-subtle">
                    读取 git 状态中…
                  </li>
                )}
                {files.map((file) => (
                  <li key={file.path} className="flex items-center">
                    <input
                      type="checkbox"
                      aria-label={`提交 ${file.path}`}
                      data-testid="changes-file-checkbox"
                      title={file.blockedReason}
                      disabled={Boolean(file.blockedReason)}
                      checked={commitPaths.includes(file.path)}
                      onChange={(event) => {
                        if (commitPaths.length === 0)
                          setCommitCheckToken(status?.checkToken ?? "");
                        setCommitPaths((previous) =>
                          event.target.checked
                            ? [...previous, file.path]
                            : previous.filter((path) => path !== file.path)
                        );
                      }}
                      className="ml-3"
                    />
                    <button
                      type="button"
                      data-testid="changes-file-item"
                      onClick={() => props.onSelectFile(file.path)}
                      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left ${
                        props.selectedPath === file.path
                          ? "bg-hover"
                          : "hover:bg-hover"
                      }`}
                    >
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${CHANGE_KIND_CLASSES[file.kind]}`}
                      >
                        {CHANGE_KIND_LABELS[file.kind]}
                      </span>
                      <span
                        className={`min-w-0 flex-1 truncate font-mono text-xs ${
                          props.selectedPath === file.path
                            ? "text-fg"
                            : "text-fg-muted"
                        }`}
                        title={file.path}
                      >
                        {file.path}
                      </span>
                    </button>
                    {file.blockedReason && (
                      <span className="text-xs text-danger-fg">
                        {file.blockedReason}
                      </span>
                    )}
                  </li>
                ))}
                {!loading && files.length === 0 && (
                  <li className="px-3 py-1.5 text-xs text-fg-subtle">
                    工作区没有未提交的变更
                  </li>
                )}
              </ul>
            )}
            {selectedFile !== null && taskId !== null ? (
              <DiffView
                key={`${taskId}:${selectedFile.path}`}
                taskId={taskId}
                file={selectedFile}
                version={version}
                className="min-h-0 flex-1 border-t border-line"
              />
            ) : (
              <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-fg-subtle">
                点上方文件查看 diff
              </div>
            )}
            {taskId !== null && status?.isGitRepo === true && (
              <div className="shrink-0 border-t border-line">
                <GitActions
                  taskId={taskId}
                  taskTitle={props.taskTitle ?? ""}
                  selectedProfileId={props.selectedProfileId}
                  paths={commitPaths}
                  checkToken={commitCheckToken}
                  blockedReason={status.blockedReason}
                  onInvalidate={(paths) =>
                    setCommitPaths((previous) =>
                      paths === undefined
                        ? []
                        : previous.filter((path) => !paths.includes(path))
                    )
                  }
                  onSelectAll={() => {
                    setCommitCheckToken(status.checkToken ?? "");
                    setCommitPaths(
                      commitPaths.length
                        ? []
                        : files
                            .filter((file) => !file.blockedReason)
                            .map((file) => file.path)
                    );
                  }}
                  onSuccess={() => setCommitPaths([])}
                  onCommitted={refresh}
                />
              </div>
            )}
          </div>
        ) : tab === "subagents" ? (
          <div
            data-testid="subagents-panel"
            role="tabpanel"
            aria-label="子代理"
            className="flex min-h-0 flex-1 flex-col"
          >
            <SubagentRailPanelBody
              subagents={props.subagents}
              focus={props.subagentFocus}
              terminalNames={props.terminalNames}
              onOpenTerminal={props.onOpenTerminal}
            />
          </div>
        ) : tab === "terminals" ? (
          <div
            data-testid="terminals-panel"
            role="tabpanel"
            aria-label="终端"
            className="flex min-h-0 flex-1 flex-col"
          >
            <TerminalRailPanelBody
              sessions={terminalSessions.sessions}
              taskId={taskId}
              onCreate={terminalSessions.createSession}
              createError={terminalSessions.createError}
              creating={terminalSessions.creating}
              onKill={terminalSessions.killSession}
              killingSessionId={terminalSessions.killingSessionId}
              onRename={terminalSessions.renameSession}
              focus={props.terminalFocus}
            />
          </div>
        ) : null}
      </aside>
    </div>
  );
}

/** 单文件 diff 视图（路径行 + Monaco DiffEditor 懒加载） */
function DiffView(props: {
  taskId: string;
  file: GitFileChange;
  /** 最近成功读取的 status 代次：同路径也必须更新内容。 */
  version: number;
  className?: string;
}) {
  const [diff, setDiff] = useState<GitFileDiff | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    window.codexlike.git
      .diff(props.taskId, props.file.path, props.file.oldPath)
      .then((next) => {
        if (active) setDiff(next);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [props.taskId, props.file.path, props.file.oldPath, props.version]);

  return (
    <div className={`flex min-h-0 flex-col ${props.className ?? ""}`}>
      <div className="flex shrink-0 items-center border-b border-line px-3 py-1.5">
        <span
          data-testid="changes-diff-path"
          className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted"
          title={props.file.path}
        >
          {props.file.path}
        </span>
      </div>
      {loading ? (
        <div className="p-3 text-sm text-fg-subtle">加载 diff 中…</div>
      ) : error !== null ? (
        <div className="p-3 text-sm text-danger-fg">{error}</div>
      ) : (
        <div className="min-h-0 flex-1">
          <Suspense
            fallback={
              <div className="p-3 text-sm text-fg-subtle">加载 diff 视图…</div>
            }
          >
            <MonacoDiff
              original={diff?.original ?? ""}
              modified={diff?.modified ?? ""}
              language={languageForPath(props.file.path)}
            />
          </Suspense>
        </div>
      )}
    </div>
  );
}
