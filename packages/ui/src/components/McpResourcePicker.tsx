import { createPortal } from "react-dom";
import { useStablePopover } from "../lib/use-stable-popover";
import { McpResourceContent } from "./McpResourceContent";
import { McpPromptPicker } from "./McpPromptPicker";
import { useEffect, useRef, useState } from "react";
import type { McpResourceAttachment } from "@codexlike/agent-core";
import type { McpServerView } from "@codexlike/desktop/ipc";
import type { McpResourceTemplateInfo } from "../../../desktop/src/mcp/mcp-resources";
import type { McpResourceInfo } from "../../../desktop/src/mcp/resource-snapshots";

const EMPTY_ATTACHMENTS: McpResourceAttachment[] = [];

/** Selection only captures host-owned inputs; sending remains the composer's explicit action. */
export function McpResourcePicker(props: {
  target: { taskId?: string; workspacePath?: string; draftRequestId?: string };
  workspacePath?: string | null;
  refs: string[];
  pinned?: McpResourceAttachment[];
  onChange: (refs: string[]) => void;
  onPromptSelected?: () => void;
  disabled?: boolean;
}) {
  const [loadingSources, setLoadingSources] = useState(false);
  const [prompts, setPrompts] = useState(false);
  const [promptServers, setPromptServers] = useState<McpServerView[]>([]);
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const [isOpen, setOpen] = useState(false),
    [pickerTarget, setPickerTarget] = useState(""),
    [servers, setServers] = useState<McpServerView[]>([]),
    [server, setServer] = useState("");
  const [items, setItems] = useState<McpResourceInfo[]>([]),
    [cursor, setCursor] = useState<string | undefined>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [mode, setMode] = useState<"resources" | "templates">("resources");
  const [templates, setTemplates] = useState<McpResourceTemplateInfo[]>([]),
    [template, setTemplate] = useState<McpResourceTemplateInfo | null>(null);
  const [args, setArgs] = useState<Record<string, string>>({}),
    [field, setField] = useState("");
  const [suggestions, setSuggestions] = useState<string[]>([]),
    [newVersions, setNewVersions] = useState<Set<string>>(new Set()),
    [listChanged, setListChanged] = useState(false);
  const completionGeneration = useRef(0);
  const [selection, setSelection] = useState<{
    targetKey: string;
    refsKey: string;
    values: McpResourceAttachment[];
  }>({ targetKey: "", refsKey: "", values: [] });
  const generation = useRef(0),
    request = useRef<string | null>(null);
  const targetKey = JSON.stringify(props.target),
    refsKey = JSON.stringify(props.refs);
  const open = isOpen && pickerTarget === targetKey;
  const { triggerRef, popoverRef, popoverStyle } = useStablePopover(open);
  const attached =
    selection.targetKey === targetKey && selection.refsKey === refsKey
      ? selection.values
      : EMPTY_ATTACHMENTS;
  const history = [
    ...new Map(
      (props.pinned ?? []).map((value) => [
        value.serverId + "\0" + value.uri,
        value,
      ])
    ).values(),
  ].filter(
    (value) =>
      !attached.some(
        (selected) =>
          selected.serverId === value.serverId && selected.uri === value.uri
      )
  );
  const historyKey = JSON.stringify(history.map((value) => value.ref));
  const watched = [...attached, ...history].filter(
    (value) => value.kind !== "prompt"
  );
  function invalidate() {
    generation.current++;
    if (request.current)
      void window.codexlike.mcp.cancelResource(request.current);
    request.current = null;
  }
  function cancel() {
    invalidate();
    setBusy(false);
  }
  useEffect(() => {
    const current = ++generation.current;
    Promise.all(
      props.refs.map((ref) =>
        window.codexlike.mcp.resourceSnapshot(props.target, ref)
      )
    )
      .then((values) => {
        if (current === generation.current) {
          setSelection({ targetKey, refsKey, values });
          setBusy(false);
          request.current = null;
        }
      })
      .catch((e) => {
        if (current === generation.current) {
          setError(String(e));
          setBusy(false);
        }
      });
    return invalidate;
  }, [targetKey, refsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!props.workspacePath || props.disabled || (!open && !watched.length))
      return;
    let active = true;
    const cleanups: (() => void)[] = [];
    void window.codexlike.mcp
      .overview(props.workspacePath ?? undefined)
      .then((overview) => {
        if (!active) return;
        for (const view of overview.servers) {
          const capabilities = view.protocol?.capabilities.resources as
            { subscribe?: boolean; listChanged?: boolean } | undefined;
          if (
            view.overridden ||
            (view.source === "workspace" &&
              !overview.workspace?.servers.find(
                (declaration) => declaration.id === view.config.id
              )?.approved) ||
            view.resourcesEnabled === false ||
            view.subscriptionsEnabled === false ||
            !capabilities
          )
            continue;
          const uris = [
            ...new Set(
              watched
                .filter((value) => value.serverId === view.config.id)
                .map((value) => value.uri)
            ),
          ];
          if (
            !(capabilities.subscribe && uris.length) &&
            !(open && server === view.config.id && capabilities.listChanged)
          )
            continue;
          const id = crypto.randomUUID();
          const unsubscribe = window.codexlike.mcp.onResourceChanged(
            id,
            (event) => {
              if (!active) return;
              if (event.method === "notifications/resources/list_changed")
                setListChanged(true);
              if (event.method === "notifications/resources/updated")
                setNewVersions(
                  (previous) =>
                    new Set([
                      ...previous,
                      ...watched
                        .filter(
                          (value) =>
                            value.serverId === view.config.id &&
                            value.uri === event.params.uri
                        )
                        .map((value) => value.ref),
                    ])
                );
            }
          );
          cleanups.push(() => {
            unsubscribe();
            void window.codexlike.mcp.cancelResource(id);
          });
          void window.codexlike.mcp
            .listenResources(props.target, view.config.id, uris, id)
            .catch((error) => {
              if (active) setError(String(error));
            });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      cleanups.forEach((cleanup) => cleanup());
    };
    // target/history keys bind the complete owner and immutable snapshot identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    targetKey,
    attached,
    historyKey,
    open,
    server,
    props.disabled,
    props.workspacePath,
  ]);
  const argsKey = JSON.stringify(args);
  useEffect(() => {
    const current = ++completionGeneration.current;
    setSuggestions([]);
    if (!template || !field || !open) return;
    let id: string | undefined;
    const timer = setTimeout(() => {
      if (
        !servers.find((view) => view.config.id === server)?.protocol
          ?.capabilities.completions
      )
        return;
      id = crypto.randomUUID();
      void window.codexlike.mcp
        .completeArgument(
          props.target,
          server,
          { type: "ref/resource", uri: template.uriTemplate },
          { name: field, value: args[field] ?? "" },
          args,
          id
        )
        .then((result) => {
          if (current === completionGeneration.current)
            setSuggestions(result.values);
        })
        .catch(() => {});
    }, 150);
    return () => {
      completionGeneration.current = current + 1;
      clearTimeout(timer);
      if (id) void window.codexlike.mcp.cancelResource(id);
    };
  }, [targetKey, server, template, field, argsKey, open]); // eslint-disable-line react-hooks/exhaustive-deps
  async function browse(id: string, next?: string, selectedMode = mode) {
    cancel();
    const current = generation.current,
      idRequest = crypto.randomUUID();
    request.current = idRequest;
    setBusy(true);
    setError("");
    setTemplate(null);
    setItems([]);
    setTemplates([]);
    setCursor(undefined);
    setArgs({});
    setSuggestions([]);
    setListChanged(false);
    try {
      const page = await window.codexlike.mcp[
        selectedMode === "templates" ? "resourceTemplates" : "resources"
      ](props.target, id, next, idRequest);
      if (current !== generation.current) return;
      if ("resources" in page) setItems(page.resources);
      else setTemplates(page.resourceTemplates);
      setCursor(page.nextCursor);
    } catch (e) {
      if (current === generation.current) setError(String(e));
    } finally {
      if (current === generation.current) {
        setBusy(false);
        request.current = null;
      }
    }
  }
  function showResources() {
    setPrompts(false);
    setSearch("");
    if (server) void browse(server);
  }
  async function show() {
    if (open) {
      cancel();
      setOpen(false);
      return;
    }
    setPrompts(false);
    setLoadingSources(Boolean(props.workspacePath));
    setPromptServers([]);
    setServers([]);
    setServer("");
    setSearch("");
    setPickerTarget(targetKey);
    setOpen(true);
    setError("");
    setItems([]);
    setTemplates([]);
    setCursor(undefined);
    setTemplate(null);
    if (!props.workspacePath) return;
    const current = generation.current;
    try {
      const overview = await window.codexlike.mcp.overview(
        props.workspacePath ?? undefined
      );
      if (current !== generation.current) return;
      setLoadingSources(false);
      const available = overview.servers.filter(
        (view) =>
          !view.overridden &&
          view.resourcesEnabled !== false &&
          view.protocol?.capabilities.resources &&
          (view.source !== "workspace" ||
            overview.workspace?.servers.find(
              (declaration) => declaration.id === view.config.id
            )?.approved)
      );
      setPromptServers(
        overview.servers.filter(
          (s) =>
            !s.overridden &&
            s.promptsEnabled !== false &&
            s.protocol?.capabilities.prompts
        )
      );
      setServers(available);
      const selected =
        available.find((view) => view.config.id === server)?.config.id ??
        available[0]?.config.id ??
        "";
      setServer(selected);
      if (selected) await browse(selected);
      else setItems([]);
    } catch (e) {
      if (current === generation.current) {
        setLoadingSources(false);
        setError(String(e));
      }
    }
  }
  async function attach(uri: string, replace?: McpResourceAttachment) {
    cancel();
    const current = generation.current,
      id = crypto.randomUUID();
    request.current = id;
    setBusy(true);
    setError("");
    try {
      const snapshot =
        template && !replace
          ? await window.codexlike.mcp.attachResourceTemplate(
              props.target,
              server,
              template.uriTemplate,
              args,
              id
            )
          : await window.codexlike.mcp.attachResource(
              props.target,
              replace?.serverId ?? server,
              uri,
              id
            );
      if (current !== generation.current) return;
      props.onChange(
        replace && props.refs.includes(replace.ref)
          ? props.refs.map((ref) => (ref === replace.ref ? snapshot.ref : ref))
          : [...props.refs, snapshot.ref]
      );
      if (replace)
        setNewVersions(
          (previous) =>
            new Set([...previous].filter((ref) => ref !== replace.ref))
        );
      setOpen(false);
    } catch (e) {
      if (current === generation.current) setError(String(e));
    } finally {
      if (current === generation.current) {
        setBusy(false);
        request.current = null;
      }
    }
  }
  const visibleItems = items.filter((item) =>
    [item.name, item.uri, item.description]
      .join(" ")
      .toLowerCase()
      .includes(query)
  );
  const visibleTemplates = templates.filter((item) =>
    [item.name, item.uriTemplate, item.description]
      .join(" ")
      .toLowerCase()
      .includes(query)
  );
  const pickerContent =
    open &&
    (!props.workspacePath ? (
      <div className="flex items-center gap-3">
        <p>
          请先选择工作区。可点击「选择已有目录」，或切换到已设置目录的项目。
        </p>
        <button
          type="button"
          autoFocus
          data-testid="mcp-resource-close"
          className="shrink-0 rounded-md px-2 py-1 hover:bg-hover"
          onClick={() => setOpen(false)}
        >
          关闭
        </button>
      </div>
    ) : (
      <>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-pressed={!prompts}
            className="rounded-lg px-3 py-1.5 aria-pressed:bg-surface-muted"
            onClick={() => {
              if (prompts) showResources();
            }}
          >
            资源
          </button>
          <button
            type="button"
            data-testid="mcp-prompts-open"
            disabled={loadingSources}
            aria-pressed={prompts}
            className="rounded-lg px-3 py-1.5 aria-pressed:bg-surface-muted"
            onClick={() => {
              cancel();
              setError("");
              setSearch("");
              setPrompts(true);
            }}
          >
            提示模板
          </button>
          <button
            type="button"
            className="ml-auto rounded-md px-2 py-1 text-fg-muted hover:bg-hover"
            data-testid={prompts ? "mcp-prompt-cancel" : "mcp-resource-close"}
            onClick={() => {
              cancel();
              setOpen(false);
            }}
          >
            关闭
          </button>
        </div>
        <input
          type="search"
          aria-label="搜索当前页"
          autoFocus
          placeholder="搜索当前页的名称或描述"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full rounded-lg border border-line bg-surface px-3 py-2"
        />
        {prompts ? (
          <McpPromptPicker
            {...props}
            servers={promptServers}
            query={query}
            onClose={() => setOpen(false)}
          />
        ) : (
          <div className="grid min-h-0 grid-cols-[32%_1fr]">
            <select
              size={7}
              aria-label="资源服务器"
              data-testid="mcp-resource-server"
              value={server}
              disabled={busy}
              onChange={(e) => {
                setServer(e.target.value);
                void browse(e.target.value);
              }}
              className="mcp-sources"
            >
              {servers.map((view) => (
                <option key={view.config.id} value={view.config.id}>
                  {view.config.name} ·{" "}
                  {view.source === "workspace" ? "工作区" : "全局"}
                </option>
              ))}
            </select>
            <div className="mcp-results">
              <select
                disabled={!server}
                aria-label="资源类型"
                className="rounded-lg bg-surface-muted px-2 py-1.5"
                data-testid="mcp-resource-mode"
                value={mode}
                onChange={(e) => {
                  const selected = e.target.value as "resources" | "templates";
                  setMode(selected);
                  void browse(server, undefined, selected);
                }}
              >
                <option value="resources">资源</option>
                <option value="templates">资源模板</option>
              </select>
              {listChanged && (
                <button
                  type="button"
                  data-testid="mcp-resource-list-changed"
                  onClick={() => void browse(server)}
                >
                  列表已变化，刷新
                </button>
              )}
              {mode === "templates" && (
                <div>
                  {visibleTemplates.map((item) => (
                    <button
                      type="button"
                      data-testid="mcp-template-select"
                      key={item.uriTemplate}
                      onClick={() => {
                        setTemplate(item);
                        setField("");
                        setArgs({});
                        setSuggestions([]);
                      }}
                    >
                      {item.name} · {item.uriTemplate}
                    </button>
                  ))}
                  {template && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void attach("");
                      }}
                    >
                      {[
                        ...new Set(
                          [
                            ...template.uriTemplate.matchAll(/\{([^}]+)\}/g),
                          ].flatMap((match) =>
                            match[1]!
                              .replace(/^[+#./;?&]/, "")
                              .split(",")
                              .map((name) => name.replace(/[:*].*$/, ""))
                          )
                        ),
                      ].map((name) => (
                        <label key={name}>
                          {name}
                          <input
                            data-testid="mcp-template-argument"
                            value={args[name] ?? ""}
                            onFocus={() => setField(name)}
                            onChange={(e) => {
                              setField(name);
                              setArgs((previous) => ({
                                ...previous,
                                [name]: e.target.value,
                              }));
                            }}
                            className="w-full bg-surface"
                          />
                        </label>
                      ))}
                      {suggestions.map((value) => (
                        <button
                          type="button"
                          data-testid="mcp-template-completion"
                          key={value}
                          onClick={() =>
                            setArgs((previous) => ({
                              ...previous,
                              [field]: value,
                            }))
                          }
                        >
                          {value}
                        </button>
                      ))}
                      <button
                        type="submit"
                        data-testid="mcp-template-attach"
                        disabled={busy || props.refs.length >= 8}
                      >
                        解析并附加固定快照
                      </button>
                    </form>
                  )}
                </div>
              )}
              {loadingSources && <p role="status">正在加载服务器…</p>}
              {!busy &&
                !error &&
                server &&
                (mode === "resources" ? visibleItems : visibleTemplates)
                  .length === 0 && (
                  <p className="text-fg-muted">
                    {query ? "当前页没有匹配项" : "当前页暂无内容"}
                  </p>
                )}
              {!loadingSources && !error && servers.length === 0 && (
                <p>
                  当前工作区没有已启用的资源服务器。请在设置中检查连接、信任及能力开关。
                </p>
              )}
              <div className="divide-y divide-line">
                {mode === "resources" &&
                  visibleItems.map((item) => (
                    <div key={item.uri} className="space-y-1 py-2">
                      <p>{item.name}</p>
                      <p className="break-all text-fg-muted">{item.uri}</p>
                      <button
                        type="button"
                        data-testid="mcp-resource-attach"
                        disabled={busy || props.refs.length >= 8}
                        onClick={() => void attach(item.uri)}
                      >
                        附加固定快照
                      </button>
                    </div>
                  ))}
              </div>
              {busy && (
                <button
                  type="button"
                  data-testid="mcp-resource-cancel"
                  onClick={cancel}
                >
                  取消读取
                </button>
              )}
              {cursor && (
                <button
                  type="button"
                  data-testid="mcp-resource-next"
                  disabled={busy}
                  onClick={() => void browse(server, cursor)}
                >
                  下一页
                </button>
              )}
              {error && (
                <p role="alert" className="text-danger-fg">
                  {error}
                </p>
              )}
              {error && server && (
                <button
                  type="button"
                  data-testid="mcp-resource-retry"
                  onClick={() => void browse(server)}
                >
                  重试列表
                </button>
              )}
            </div>
          </div>
        )}
      </>
    ));
  return (
    <div className="relative text-xs">
      <button
        type="button"
        data-testid="mcp-resources-open"
        ref={triggerRef}
        disabled={props.disabled}
        onClick={() => void show()}
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-fg-muted hover:bg-hover aria-expanded:bg-surface-muted"
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 4h18v6H3zM3 14h18v6H3zM6 7h2M6 17h2" />
        </svg>
        MCP{props.refs.length ? ` (${props.refs.length})` : ""}
      </button>
      {attached.map((value) => (
        <details
          key={value.ref}
          data-testid="mcp-resource-attached"
          className="max-w-sm"
        >
          <summary className="cursor-pointer truncate">
            {value.serverName} · {value.uri} ·{" "}
            {value.source === "workspace" ? "工作区" : "全局"}
            {newVersions.has(value.ref) && (
              <span data-testid="mcp-resource-new-version"> · 有新版本</span>
            )}
          </summary>
          {newVersions.has(value.ref) && (
            <p>
              有新版本{" "}
              <button
                type="button"
                data-testid="mcp-resource-replace"
                disabled={busy || props.disabled}
                onClick={() => void attach(value.uri, value)}
              >
                读取新版本并替换附加
              </button>
            </p>
          )}
          <McpResourceContent resource={value} />
          <button
            type="button"
            data-testid="mcp-resource-remove"
            onClick={() =>
              props.onChange(props.refs.filter((ref) => ref !== value.ref))
            }
          >
            移除
          </button>
        </details>
      ))}
      {history
        .filter((value) => newVersions.has(value.ref))
        .map((value) => (
          <p key={value.ref} data-testid="mcp-resource-history-update">
            {value.serverName} · {value.uri} 有新版本{" "}
            <button
              type="button"
              data-testid="mcp-resource-history-replace"
              disabled={busy || props.disabled || props.refs.length >= 8}
              onClick={() => void attach(value.uri, value)}
            >
              附加新版本供下次发送
            </button>
          </p>
        ))}
      {error && !open && (
        <p role="alert" className="text-danger-fg">
          {error}
        </p>
      )}
      {open &&
        createPortal(
          <div
            ref={popoverRef}
            style={popoverStyle}
            data-testid="mcp-resource-picker"
            role="dialog"
            aria-label="MCP 内容"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                cancel();
                setOpen(false);
              }
            }}
            className="fixed z-40 flex w-[min(38rem,calc(100vw-2rem))] flex-col gap-3 rounded-2xl border border-line bg-surface p-3 text-left text-sm text-fg shadow-popover"
          >
            {pickerContent}
          </div>,
          document.body
        )}
    </div>
  );
}
