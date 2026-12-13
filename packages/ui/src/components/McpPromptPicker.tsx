import { useEffect, useRef, useState } from "react";
import type { McpResourceAttachment } from "@codexlike/agent-core";
import type { McpServerView } from "@codexlike/desktop/ipc";
import type { McpPromptInfo } from "../../../desktop/src/mcp/mcp-resources";
export function McpPromptPicker(props: {
  servers: McpServerView[];
  onClose: () => void;
  query: string;
  target: { taskId?: string; workspacePath?: string; draftRequestId?: string };
  workspacePath?: string | null;
  refs: string[];
  onChange: (refs: string[]) => void;
  onPromptSelected?: () => void;
  disabled?: boolean;
}) {
  const { servers } = props;
  const [server, setServer] = useState("");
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
  }, [selected, field, args, server, servers, targetKey]);
  const visibleItems = items.filter((p) =>
    [p.name, p.description].join(" ").toLowerCase().includes(props.query)
  );
  return (
    <section
      className="grid min-h-0 grid-cols-[32%_1fr]"
      data-testid="mcp-prompts-panel"
    >
      <select
        size={7}
        aria-label="提示模板服务器"
        className="mcp-sources"
        data-testid="mcp-prompt-server"
        value={server}
        onChange={(e) => void list(e.target.value)}
      >
        <option disabled value="">
          选择服务器
        </option>
        {servers.map((s) => (
          <option key={s.config.id} value={s.config.id}>
            {s.config.name} · {s.source === "workspace" ? "工作区" : "全局"}
          </option>
        ))}
      </select>
      <div className="mcp-results">
        {!server && (
          <p>
            {servers.length
              ? "选择左侧服务器，查看提示模板"
              : "没有可用的提示模板服务器"}
          </p>
        )}
        {busy && <p role="status">正在加载…</p>}
        {server && !error && !busy && visibleItems.length === 0 && (
          <p className="text-fg-muted">
            {props.query ? "当前页没有匹配项" : "当前页暂无提示模板"}
          </p>
        )}
        {visibleItems.map((p) => (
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
            <strong className="block">{p.name}</strong>
            <span className="text-fg-muted">{p.description}</span>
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
              {preview.serverName} · {preview.source} · {preview.originalBytes}{" "}
              bytes
            </p>
            <button
              type="button"
              data-testid="mcp-prompt-confirm"
              disabled={props.refs.length >= 8 || props.disabled}
              onClick={() => {
                props.onChange([...props.refs, preview.ref]);
                props.onPromptSelected?.();
                invalidate();
                props.onClose();
              }}
            >
              附加此版本，稍后发送
            </button>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  );
}
