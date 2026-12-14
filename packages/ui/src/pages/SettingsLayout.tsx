import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

const categories = [
  {
    id: "app",
    icon: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
    title: "应用偏好",
    description: "调整界面外观、开机启动与托盘行为。",
    sections: ["appearance", "startup", "notifications"],
  },
  {
    id: "models",
    icon: "M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5M12 12v10",
    title: "模型",
    description: "管理提供商接入配置、远端模型发现与连通性测试。",
    sections: ["models"],
  },
  {
    id: "execution",
    icon: "M3 4h18v16H3zM7 9l3 3-3 3M12 15h5",
    title: "执行环境",
    description: "管理子代理模型与并发、任务执行上限、终端 Shell 与命令超时。",
    sections: ["subagents", "execution", "terminal"],
  },
  {
    id: "integrations",
    icon: "M8 7v-5M16 7v-5M5 8h14v3a7 7 0 0 1-14 0zM12 18v4",
    title: "工具与集成",
    description: "配置网页搜索、MCP 服务器与调用超时。",
    sections: ["search", "mcp"],
  },
] as const;

type Category = (typeof categories)[number];
type SectionId = Category["sections"][number];
type Sections = Record<SectionId, ReactNode>;
type SearchEntry = [title: string, keywords: string, control?: string];

const settingsSearch: Record<SectionId, SearchEntry[]> = {
  appearance: [
    ["外观主题", "浅色 深色 亮色 暗色 light dark"],
    ["只看正文", "过程 摘要 收起 折叠 思考 工具调用 消息流", "final-text-only"],
  ],
  notifications: [
    [
      "系统通知",
      "需要回应 执行结束 异常停止 审批 问答 声音 静音 通知",
      "notifications-enabled",
    ],
  ],
  startup: [
    ["登录时启动", "开机启动 自启动 后台 驻留 托盘", "tray-launch-at-login"],
  ],
  models: [
    [
      "模型与提供商",
      "模型 提供商 预设 添加 新建 编辑 Provider OpenAI GLM DeepSeek Qwen Kimi Gemini Claude Ollama OpenRouter Base URL BaseURL API Key 上下文窗口 探针 测试连接",
    ],
  ],
  subagents: [
    ["子代理模型", "子代理 跟随主模型 委派 子任务", "subagent-profile"],
    ["子代理并发上限", "子代理 子任务 委派 同时执行", "subagent-concurrency"],
  ],
  execution: [
    ["主任务工具轮次上限", "工具调用 回合", "execution-tool-rounds"],
    [
      "子代理工具轮次上限",
      "工具调用 回合 委派",
      "execution-subagent-tool-rounds",
    ],
    [
      "压缩保留对话轮数",
      "上下文 compact 历史 摘要 消息",
      "execution-compact-keep",
    ],
    [
      "自动压缩",
      "自动压缩 auto compact 上下文 摘要 开关",
      "execution-auto-compact",
    ],
    [
      "自动压缩触发水位",
      "上下文窗口 触发水位 告警 阈值 警告 提醒 百分比 compact",
      "execution-context-warning",
    ],
    ["任务并发上限", "排队 同时执行", "execution-task-concurrency"],
    ["模型请求重试次数", "请求失败 重试上限", "execution-model-retries"],
  ],
  terminal: [
    ["终端 Shell", "PowerShell Git Bash 命令行", "terminal-shell"],
    ["命令超时", "执行 超时时间", "terminal-command-timeout"],
    ["最大命令超时", "执行 超时上限", "terminal-max-command-timeout"],
  ],
  search: [["搜索源", "Tavily API Key 网页 网络 web_search", "search-api-key"]],
  mcp: [
    ["MCP 服务器", "server 新增 添加 重连 工具"],
    ["MCP 工具调用超时", "等待 超时时间", "mcp-call-timeout"],
    ["MCP 连接超时", "握手 超时时间", "mcp-connect-timeout"],
  ],
};

type SearchHit = {
  category: Category;
  section: SectionId;
  title: string;
  control?: string;
};

function searchSettings(query: string): SearchHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  return categories.flatMap((category) =>
    category.sections.flatMap((section) =>
      settingsSearch[section].flatMap(([title, keywords, control]) =>
        words.every((word) =>
          `${category.title} ${title} ${keywords}`.toLowerCase().includes(word)
        )
          ? [{ category, section, title, control }]
          : []
      )
    )
  );
}

const focus =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

function CategorySections({
  category,
  sections,
}: {
  category: Category;
  sections: Sections;
}) {
  return (
    <div className="grid gap-3.5">
      {category.sections.map((id) => (
        <div
          key={id}
          data-settings-section={id}
          tabIndex={-1}
          className="min-w-0 rounded-xl border border-line bg-surface p-4 sm:p-5"
        >
          {sections[id]}
        </div>
      ))}
    </div>
  );
}

export function SettingsLayout({
  sections,
  actions,
  onBack,
}: {
  sections: Sections;
  actions?: ReactNode;
  onBack?: () => void;
}) {
  // 保留从工作台进入设置时直接配置模型的入口。
  const [selected, setSelected] = useState<Category>(categories[1]);
  const [query, setQuery] = useState("");
  const destination = useRef<SearchHit | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const searching = query.trim() !== "";
  const results = searchSettings(query);

  function openResult(result: SearchHit) {
    setSelected(result.category);
    setQuery("");
    destination.current = result;
  }

  useLayoutEffect(() => {
    const result = destination.current;
    if (!result) return;
    destination.current = null;
    const section = pane.current?.querySelector<HTMLElement>(
      `[data-settings-section="${result.section}"]`
    );
    const control = result.control
      ? section?.querySelector<HTMLElement>(
          `[id="setting-${result.control}"]:not(:disabled)`
        )
      : null;
    const target = control ?? section;
    target?.scrollIntoView?.({ block: control ? "center" : "start" });
    target?.focus({ preventScroll: true });
  }, [searching, selected]);

  return (
    <div
      data-testid="settings-page"
      className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 overflow-hidden text-fg sm:grid-cols-[min(320px,26vw)_minmax(0,1fr)] sm:grid-rows-1"
    >
      <aside className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-line bg-surface">
        <div className="min-h-0 flex-1 overflow-auto px-2.5 pb-3">
          <h1 className="window-titlebar-drag -mx-2.5 mb-3 flex h-12 items-center border-b border-line px-4 text-sm font-semibold">
            设置
          </h1>
          <form
            role="search"
            className="relative mb-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (results[0]) openResult(results[0]);
            }}
          >
            <input
              ref={input}
              type="search"
              aria-label="搜索设置"
              placeholder="搜索设置"
              value={query}
              className={`${focus} w-full rounded-lg bg-surface-muted py-2 pr-8 pl-3 text-sm text-fg placeholder:text-fg-muted [&::-webkit-search-cancel-button]:hidden`}
              onChange={(event) => {
                setQuery(event.target.value);
                if (pane.current) pane.current.scrollTop = 0;
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  setQuery("");
                }
              }}
            />
            {query && (
              <button
                type="button"
                aria-label="清除搜索"
                className={`${focus} absolute inset-y-1 right-1 w-6 rounded-md text-fg-muted hover:bg-hover hover:text-fg`}
                onClick={() => {
                  setQuery("");
                  input.current?.focus();
                }}
              >
                ×
              </button>
            )}
          </form>
          <nav
            aria-label="设置分类"
            className="flex gap-1 overflow-x-auto sm:block sm:space-y-1"
          >
            {categories.map((category) => (
              <button
                key={category.id}
                type="button"
                data-testid={`settings-category-${category.id}`}
                aria-current={
                  !searching && selected === category ? "true" : undefined
                }
                className={`${focus} flex shrink-0 items-center gap-3 rounded-lg px-2.5 py-2 text-left text-sm sm:w-full ${!searching && selected === category ? "bg-selected font-semibold text-accent" : "text-fg-muted hover:bg-hover hover:text-fg"}`}
                onClick={() => {
                  setQuery("");
                  setSelected(category);
                  if (pane.current) pane.current.scrollTop = 0;
                }}
              >
                <svg
                  aria-hidden="true"
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  fill="none"
                >
                  <path d={category.icon} />
                </svg>
                {category.title}
              </button>
            ))}
          </nav>
        </div>
        {onBack && (
          <div className="flex shrink-0 justify-end p-2">
            <button
              type="button"
              className="rounded-md px-3 py-1.5 text-sm text-fg-muted hover:bg-hover hover:text-fg"
              data-testid="settings-back"
              onClick={onBack}
            >
              返回工作台
            </button>
          </div>
        )}
      </aside>
      <div className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border border-line bg-canvas">
        <header
          data-testid="window-titlebar"
          className="window-titlebar-drag flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-4"
        >
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">
            <span aria-hidden="true">设置 / </span>
            {searching ? "搜索结果" : selected.title}
          </h2>
          {actions}
        </header>
        <div
          ref={pane}
          className="min-h-0 flex-1 overflow-y-auto pb-8 scrollbar-live"
        >
          <div className="mx-auto max-w-5xl px-4 pt-6 sm:px-10">
            {searching ? (
              <>
                <p role="status" className="mb-4 text-[13px] text-fg-muted">
                  {results.length
                    ? `找到 ${results.length} 项设置`
                    : "没有匹配的设置"}
                </p>
                {results.length > 0 && (
                  <ul
                    aria-label="匹配的设置"
                    className="divide-y divide-line rounded-xl border border-line"
                  >
                    {results.map((result) => (
                      <li key={result.title}>
                        <button
                          type="button"
                          className={`${focus} flex w-full items-center justify-between gap-3 rounded-md px-4 py-3 text-left hover:bg-hover sm:px-5`}
                          onClick={() => openResult(result)}
                        >
                          <span>
                            <span className="block text-sm font-medium">
                              {result.title}
                            </span>
                            <span className="mt-1 block text-xs text-fg-muted">
                              {result.category.title}
                            </span>
                          </span>
                          <span aria-hidden="true" className="text-fg-muted">
                            ›
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : (
              <>
                <p className="mb-4 text-[13px] text-fg-muted">
                  {selected.description}
                </p>
              </>
            )}
            {categories.map((category) => (
              <div
                key={category.id}
                hidden={searching || selected !== category}
              >
                <CategorySections category={category} sections={sections} />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
