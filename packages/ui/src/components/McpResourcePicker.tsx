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
    if (props.disabled || (!open && !watched.length)) return;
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
  async function show() {
    if (open) {
      cancel();
      setOpen(false);
      return;
    }
    setPickerTarget(targetKey);
    setOpen(true);
    setError("");
    setItems([]);
    setTemplates([]);
    setCursor(undefined);
    setTemplate(null);
    const current = generation.current;
    try {
      const overview = await window.codexlike.mcp.overview(
        props.workspacePath ?? undefined
      );
      if (current !== generation.current) return;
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
      setServers(available);
      const selected =
        available.find((view) => view.config.id === server)?.config.id ??
        available[0]?.config.id ??
        "";
      setServer(selected);
      if (selected) await browse(selected);
      else setItems([]);
    } catch (e) {
      setError(String(e));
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
  return (
    <div className="relative text-xs">
      <McpPromptPicker {...props} />
      <button
        type="button"
        data-testid="mcp-resources-open"
        disabled={props.disabled || !props.workspacePath}
        onClick={() => void show()}
        className="rounded px-2 py-1 text-fg-muted hover:bg-surface-hover"
      >
        MCP 资源{props.refs.length ? ` (${props.refs.length})` : ""}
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
      {error && (
        <p role="alert" className="text-danger-fg">
          {error}
        </p>
      )}
      {open && (
        <div
          data-testid="mcp-resource-picker"
          className="fixed bottom-24 left-1/2 z-40 max-h-[70vh] w-80 max-w-[calc(100vw-2rem)] -translate-x-1/2 overflow-y-auto rounded border border-line bg-surface p-3 shadow-xl"
        >
          <div className="mb-2 flex justify-between">
            <span>MCP 资源</span>
            <button
              type="button"
              data-testid="mcp-resource-close"
              onClick={() => {
                cancel();
                setOpen(false);
              }}
            >
              关闭
            </button>
          </div>
          <select
            data-testid="mcp-resource-server"
            value={server}
            disabled={busy}
            onChange={(e) => {
              setServer(e.target.value);
              void browse(e.target.value);
            }}
            className="w-full bg-surface"
          >
            {servers.map((view) => (
              <option key={view.config.id} value={view.config.id}>
                {view.config.name} ·{" "}
                {view.source === "workspace" ? "工作区" : "全局"}
              </option>
            ))}
          </select>
          <select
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
              {templates.map((item) => (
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
                        setArgs((previous) => ({ ...previous, [field]: value }))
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
          {servers.length === 0 && (
            <p>
              当前工作区没有已启用的资源服务器。请在设置中检查连接、信任及能力开关。
            </p>
          )}
          <div className="my-2 max-h-56 overflow-auto">
            {mode === "resources" &&
              items.map((item) => (
                <div key={item.uri} className="my-2">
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
            <button
              type="button"
              data-testid="mcp-resource-retry"
              onClick={() => void browse(server)}
            >
              重试列表
            </button>
          )}
        </div>
      )}
    </div>
  );
}
