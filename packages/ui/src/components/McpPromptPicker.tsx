import { useEffect, useRef, useState } from "react";
import type { McpResourceAttachment } from "@codexlike/agent-core";
import type { McpServerView } from "@codexlike/desktop/ipc";
import type { McpPromptInfo } from "../../../desktop/src/mcp/mcp-resources";
export function McpPromptPicker(props: {
  target: { taskId?: string; workspacePath?: string; draftRequestId?: string };
  workspacePath?: string | null;
  refs: string[];
  onChange: (refs: string[]) => void;
  onPromptSelected?: () => void;
  disabled?: boolean;
}) {
  const [isOpen, setOpen] = useState(false),
    [pickerTarget, setPickerTarget] = useState(""),
    [servers, setServers] = useState<McpServerView[]>([]),
    [server, setServer] = useState("");
  const [items, setItems] = useState<McpPromptInfo[]>([]),
    [cursor, setCursor] = useState<string>(),
    [selected, setSelected] = useState<McpPromptInfo | null>(null),
    [args, setArgs] = useState<Record<string, string>>({}),
    [field, setField] = useState("");
  const [preview, setPreview] = useState<McpResourceAttachment | null>(null),
    [suggestions, setSuggestions] = useState<string[]>([]),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const generation = useRef(0),
    completion = useRef(0),
    request = useRef<string | undefined>(undefined);
  const targetKey = JSON.stringify(props.target);
  const open = isOpen && pickerTarget === targetKey;
  function invalidate() {
    generation.current++;
    completion.current++;
    if (request.current)
      void window.codexlike.mcp.cancelResource(request.current);
    setPreview(null);
    setSuggestions([]);
    setBusy(false);
  }
  useEffect(
    () => () => {
      generation.current++;
      completion.current++;
      if (request.current)
        void window.codexlike.mcp.cancelResource(request.current);
    },
    [targetKey]
  );
  async function run<T>(
    perform: (id: string) => Promise<T>,
    accept: (value: T) => void
  ) {
    invalidate();
    const gen = generation.current,
      id = crypto.randomUUID();
    request.current = id;
    setBusy(true);
    setError("");
    try {
      const value = await perform(id);
      if (gen === generation.current) accept(value);
    } catch (e) {
      if (gen === generation.current) setError(String(e));
    } finally {
      if (gen === generation.current) setBusy(false);
    }
  }
  async function list(id: string, next?: string) {
    setItems([]);
    setCursor(undefined);
    setSelected(null);
    setArgs({});
    setField("");
    setServer(id);
    await run(
      (r) => window.codexlike.mcp.prompts(props.target, id, next, r),
      (p) => {
        setItems(p.prompts);
        setCursor(p.nextCursor);
      }
    );
  }
  useEffect(() => {
    if (
      !open ||
      !selected ||
      !field ||
      !servers.find((s) => s.config.id === server)?.protocol?.capabilities
        .completions
    )
      return;
    const gen = ++completion.current,
      id = crypto.randomUUID();
    setSuggestions([]);
    const timer = setTimeout(() => {
      void window.codexlike.mcp
        .completeArgument(
          JSON.parse(targetKey),
          server,
          { type: "ref/prompt", name: selected.name },
          { name: field, value: args[field] ?? "" },
          args,
          id
        )
        .then((r) => {
          if (gen === completion.current) setSuggestions(r.values);
        })
        .catch((e) => {
          if (gen === completion.current) setError(String(e));
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      completion.current = gen + 1;
      void window.codexlike.mcp.cancelResource(id);
    };
  }, [open, selected, field, args, server, servers, targetKey]);
  return (
    <div>
      <button
        type="button"
        data-testid="mcp-prompts-open"
        disabled={props.disabled || !props.workspacePath}
        onClick={() => {
          setPickerTarget(targetKey);
          setOpen(true);
          setCursor(undefined);
          void run(
            () =>
              window.codexlike.mcp.overview(props.workspacePath ?? undefined),
            (r) => {
              const sources = r.servers.filter(
                (s) =>
                  !s.overridden &&
                  s.promptsEnabled !== false &&
                  s.protocol?.capabilities.prompts
              );
              setServers(sources);
              setItems([]);
              setSelected(null);
              setServer("");
            }
          );
        }}
      >
        MCP 提示模板
      </button>
      {open && (
        <section
          className="absolute bottom-full left-0 z-40 mb-2 max-h-96 w-96 overflow-auto rounded border border-line bg-surface p-3 shadow-xl space-y-2"
          data-testid="mcp-prompts-panel"
        >
          <select
            data-testid="mcp-prompt-server"
            value={server}
            onChange={(e) => void list(e.target.value)}
          >
            <option value="">选择来源</option>
            {servers.map((s) => (
              <option key={s.config.id} value={s.config.id}>
                {s.config.name} · {s.source === "workspace" ? "工作区" : "全局"}
              </option>
            ))}
          </select>
          {items.map((p) => (
            <button
              type="button"
              key={p.name}
              data-testid="mcp-prompt-select"
              onClick={() => {
                invalidate();
                setSelected(p);
                setArgs({});
                setField("");
              }}
            >
              {p.name} {p.description}
            </button>
          ))}
          {cursor && (
            <button
              type="button"
              data-testid="mcp-prompt-next"
              disabled={busy}
              onClick={() => void list(server, cursor)}
            >
              下一页
            </button>
          )}
          {selected && (
            <div>
              <p>{selected.name}</p>
              {selected.arguments?.map((a) => (
                <label key={a.name}>
                  {a.name}
                  {a.required ? " *" : ""}
                  <input
                    data-testid="mcp-prompt-argument"
                    value={args[a.name] ?? ""}
                    onFocus={() => setField(a.name)}
                    onChange={(e) => {
                      invalidate();
                      setField(a.name);
                      setArgs({ ...args, [a.name]: e.target.value });
                    }}
                  />
                  {a.description}
                </label>
              ))}
              {suggestions.map((v) => (
                <button
                  type="button"
                  data-testid="mcp-prompt-completion"
                  key={v}
                  onClick={() => {
                    invalidate();
                    setArgs({ ...args, [field]: v });
                  }}
                >
                  {v}
                </button>
              ))}
              <button
                type="button"
                data-testid="mcp-prompt-preview"
                disabled={busy}
                onClick={() => {
                  if (
                    selected.arguments?.some((a) => a.required && !args[a.name])
                  ) {
                    setError("请填写必填参数");
                    return;
                  }
                  void run(
                    (id) =>
                      window.codexlike.mcp.previewPrompt(
                        props.target,
                        server,
                        selected.name,
                        args,
                        id
                      ),
                    setPreview
                  );
                }}
              >
                获取预览
              </button>
            </div>
          )}
          {preview && (
            <div>
              <pre
                className="max-h-64 overflow-auto whitespace-pre-wrap"
                data-testid="mcp-prompt-content"
              >
                {preview.content}
              </pre>
              <p>
                {preview.serverName} · {preview.source} ·{" "}
                {preview.originalBytes} bytes
              </p>
              <button
                type="button"
                data-testid="mcp-prompt-confirm"
                disabled={props.refs.length >= 8 || props.disabled}
                onClick={() => {
                  props.onChange([...props.refs, preview.ref]);
                  props.onPromptSelected?.();
                  invalidate();
                  setOpen(false);
                }}
              >
                附加此版本，稍后发送
              </button>
            </div>
          )}
          {error && <p role="alert">{error}</p>}
          <button
            type="button"
            data-testid="mcp-prompt-cancel"
            onClick={() => {
              invalidate();
              setBusy(false);
              setOpen(false);
            }}
          >
            取消
          </button>
        </section>
      )}
    </div>
  );
}
