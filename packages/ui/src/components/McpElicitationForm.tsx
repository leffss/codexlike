import {
  mcpFormFields,
  validateMcpFormContent,
  type InteractionRequest,
  type InteractionResponse,
  type McpFormContent,
} from "@codexlike/agent-core";
import { useState } from "react";

/** User-owned answers remain local until the user explicitly submits. */
export function McpElicitationForm({
  request,
  disabled,
  onRespond,
}: {
  request: Extract<InteractionRequest, { kind: "mcp-form" }>;
  disabled: boolean;
  onRespond: (response: InteractionResponse) => void;
}) {
  const fields = mcpFormFields(request.schema);
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    Object.fromEntries(
      fields
        .filter((f) => f.schema.default !== undefined)
        .map((f) => [f.name, f.schema.default])
    )
  );
  const [error, setError] = useState<string | null>(null);
  const set = (name: string, value: unknown) =>
    setValues((v) => ({ ...v, [name]: value }));
  return (
    <form
      data-testid="mcp-elicitation-form"
      className="min-h-0 overflow-y-auto space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        try {
          const content: McpFormContent = {};
          for (const f of fields) {
            const value = values[f.name];
            if (value === undefined || (value === "" && f.type !== "string"))
              continue;
            content[f.name] =
              f.type === "number" || f.type === "integer"
                ? Number(value)
                : (value as McpFormContent[string]);
          }
          onRespond({
            kind: "mcp-form",
            action: "accept",
            content: validateMcpFormContent(request.schema, content),
          });
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }}
    >
      <h2 className="font-medium text-sm">
        MCP 信息征询 · {request.serverName}
      </h2>
      <p className="text-sm whitespace-pre-wrap">{request.message}</p>
      <p className="text-xs text-fg-muted">
        仅填写普通信息。请勿提供密码、API
        密钥、访问令牌或支付凭据。答案仅发送给此服务器，不作为新的用户消息注入模型。
      </p>
      <p
        className="text-xs text-fg-muted"
        data-testid="mcp-elicitation-operation"
      >
        操作 {request.operationId}
      </p>
      <fieldset disabled={disabled} className="space-y-3">
        {fields.map((f) => (
          <label key={f.name} className="block text-sm">
            <span>
              {f.title ?? f.name}
              {f.required ? " *" : ""}
            </span>
            {f.description && (
              <span className="block text-xs text-fg-muted">
                {f.description}
              </span>
            )}
            {f.type === "array" ? (
              <span className="block">
                {f.options!.map((o) => (
                  <span key={o.value} className="mr-3 inline-flex gap-1">
                    <input
                      data-testid={`mcp-field-${f.name}-${o.value}`}
                      type="checkbox"
                      checked={(
                        (values[f.name] as string[] | undefined) ?? []
                      ).includes(o.value)}
                      onChange={(e) => {
                        const selected =
                          (values[f.name] as string[] | undefined) ?? [];
                        set(
                          f.name,
                          e.target.checked
                            ? [...selected, o.value]
                            : selected.filter((v) => v !== o.value)
                        );
                      }}
                    />
                    {o.title}
                  </span>
                ))}
              </span>
            ) : f.options || f.type === "boolean" ? (
              <select
                data-testid={`mcp-field-${f.name}`}
                value={
                  values[f.name] === undefined
                    ? ""
                    : f.options
                      ? String(
                          f.options.findIndex(
                            (option) => option.value === values[f.name]
                          )
                        )
                      : String(values[f.name])
                }
                onChange={(e) =>
                  set(
                    f.name,
                    e.target.value === ""
                      ? undefined
                      : f.type === "boolean"
                        ? e.target.value === "true"
                        : f.options
                          ? f.options[Number(e.target.value)]!.value
                          : e.target.value
                  )
                }
                className="block w-full rounded bg-surface p-2"
              >
                <option value="">请选择</option>
                {(
                  f.options ?? [
                    { value: "true", title: "是" },
                    { value: "false", title: "否" },
                  ]
                ).map((o, index) => (
                  <option
                    key={o.value}
                    value={f.options ? String(index) : o.value}
                  >
                    {o.title}
                  </option>
                ))}
              </select>
            ) : (
              <input
                data-testid={`mcp-field-${f.name}`}
                type={
                  f.type === "number" || f.type === "integer"
                    ? "number"
                    : "text"
                }
                step={f.type === "integer" ? 1 : "any"}
                value={String(values[f.name] ?? "")}
                onChange={(e) => set(f.name, e.target.value)}
                className="block w-full rounded bg-surface p-2"
              />
            )}
          </label>
        ))}
        {error && (
          <p
            data-testid="mcp-elicitation-error"
            role="alert"
            className="text-danger-fg text-sm"
          >
            {error}
          </p>
        )}
        <div className="flex gap-2">
          <button
            data-testid="mcp-elicitation-accept"
            type="submit"
            className="rounded bg-accent px-3 py-2 text-on-accent"
          >
            接受并发送
          </button>
          <button
            data-testid="mcp-elicitation-decline"
            type="button"
            className="rounded px-3 py-2 hover:bg-hover"
            onClick={() => onRespond({ kind: "mcp-form", action: "decline" })}
          >
            拒绝
          </button>
          <button
            data-testid="mcp-elicitation-cancel"
            type="button"
            className="rounded px-3 py-2 hover:bg-hover"
            onClick={() => onRespond({ kind: "mcp-form", action: "cancel" })}
          >
            取消
          </button>
        </div>
      </fieldset>
    </form>
  );
}
