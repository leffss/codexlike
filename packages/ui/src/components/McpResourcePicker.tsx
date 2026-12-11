import { useEffect, useRef, useState } from "react";
import type { McpResourceAttachment } from "@codexlike/agent-core";
import type { McpServerView } from "@codexlike/desktop/ipc";
import type { McpResourceInfo } from "../../../desktop/src/mcp/resource-snapshots";

/** Selection only captures host-owned inputs; sending remains the composer's explicit action. */
export function McpResourcePicker(props: {
  target: { taskId?: string; workspacePath?: string; draftRequestId?: string };
  workspacePath?: string | null;
  refs: string[];
  onChange: (refs: string[]) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false),
    [servers, setServers] = useState<McpServerView[]>([]),
    [server, setServer] = useState("");
  const [items, setItems] = useState<McpResourceInfo[]>([]),
    [cursor, setCursor] = useState<string | undefined>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [attached, setAttached] = useState<McpResourceAttachment[]>([]);
  const generation = useRef(0),
    request = useRef<string | null>(null);
  const targetKey = JSON.stringify(props.target),
    refsKey = JSON.stringify(props.refs);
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
          setAttached(values);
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
  async function browse(id: string, next?: string) {
    cancel();
    const current = generation.current,
      idRequest = crypto.randomUUID();
    request.current = idRequest;
    setBusy(true);
    setError("");
    try {
      const page = await window.codexlike.mcp.resources(
        props.target,
        id,
        next,
        idRequest
      );
      if (current !== generation.current) return;
      setItems(page.resources);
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
    setOpen(true);
    setError("");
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
          (view.source !== "workspace" || overview.workspace?.trusted)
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
  async function attach(uri: string) {
    cancel();
    const current = generation.current,
      id = crypto.randomUUID();
    request.current = id;
    setBusy(true);
    setError("");
    try {
      const snapshot = await window.codexlike.mcp.attachResource(
        props.target,
        server,
        uri,
        id
      );
      if (current !== generation.current) return;
      props.onChange([...props.refs, snapshot.ref]);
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
          </summary>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap">
            {value.content}
          </pre>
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
      {error && (
        <p role="alert" className="text-danger-fg">
          {error}
        </p>
      )}
      {open && (
        <div
          data-testid="mcp-resource-picker"
          className="absolute bottom-full left-0 z-40 mb-2 w-80 rounded border border-line bg-surface p-3 shadow-xl"
        >
          <div className="mb-2 flex justify-between">
            <span>MCP 文本资源</span>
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
          {servers.length === 0 && (
            <p>
              当前工作区没有已启用的资源服务器。请在设置中检查连接、信任及能力开关。
            </p>
          )}
          <div className="my-2 max-h-56 overflow-auto">
            {items.map((item) => (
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
