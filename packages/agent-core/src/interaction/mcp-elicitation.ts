export type McpFormContent = Record<
  string,
  string | number | boolean | string[]
>;
export type McpElicitationResult =
  | { action: "accept"; content?: McpFormContent }
  | { action: "decline" | "cancel" };
export type McpElicitationResponse =
  McpElicitationResult | { action: "inspect" };
export interface McpUrlInput extends Omit<McpFormInput, "schema" | "mode"> {
  mode: "url";
  phase?: "open" | "resume";
  inspected?: boolean;
  /** Safe origin only. Private path, query and fragment remain in the active connection owner. */
  url: string;
}
export type McpElicitationInput = McpFormInput | McpUrlInput;
export interface McpFormInput {
  mode?: "form";
  serverId: string;
  serverName: string;
  operationId: string;
  generation: number;
  message: string;
  schema: Record<string, unknown>;
}

export interface McpFormField {
  name: string;
  type: "string" | "number" | "integer" | "boolean" | "array";
  title?: string;
  description?: string;
  options?: { value: string; title: string }[];
  required: boolean;
  schema: Record<string, unknown>;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("不支持的 MCP 表单 schema");
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((k) => !allowed.includes(k)))
    throw new Error("不支持的 MCP 表单 schema 关键字");
}
function choices(
  value: Record<string, unknown>,
  keyword: "oneOf" | "anyOf"
): { value: string; title: string }[] | undefined {
  if (value.enum !== undefined && value[keyword] !== undefined)
    throw new Error("不支持组合的 MCP enum schema");
  if (value.enum !== undefined) {
    if (
      !Array.isArray(value.enum) ||
      !value.enum.every((v) => typeof v === "string")
    )
      throw new Error("MCP enum 无效");
    if (
      value.enumNames !== undefined &&
      (!Array.isArray(value.enumNames) ||
        value.enumNames.length !== value.enum.length ||
        !value.enumNames.every((v) => typeof v === "string"))
    )
      throw new Error("MCP enumNames 无效");
    return value.enum.map((v, i) => ({
      value: v as string,
      title: (value.enumNames as string[] | undefined)?.[i] ?? (v as string),
    }));
  }
  if (value[keyword] === undefined) return undefined;
  if (!Array.isArray(value[keyword])) throw new Error("MCP enum 无效");
  return value[keyword].map((raw) => {
    const v = record(raw);
    keys(v, ["const", "title"]);
    if (typeof v.const !== "string" || typeof v.title !== "string")
      throw new Error("MCP enum 无效");
    return { value: v.const, title: v.title };
  });
}

/** A deliberately bounded flat subset; unknown constraints are errors, never ignored. */
export function mcpFormFields(schema: Record<string, unknown>): McpFormField[] {
  keys(schema, [
    "type",
    "properties",
    "required",
    "title",
    "description",
    "additionalProperties",
  ]);
  if (
    schema.type !== "object" ||
    (schema.additionalProperties !== undefined &&
      schema.additionalProperties !== false)
  )
    throw new Error("不支持的 MCP 表单 schema");
  const properties = record(schema.properties);
  if (
    Object.keys(properties).length > 32 ||
    (schema.required !== undefined &&
      (!Array.isArray(schema.required) ||
        !schema.required.every(
          (v) => typeof v === "string" && Object.hasOwn(properties, v)
        )))
  )
    throw new Error("MCP 表单 required 无效或字段过多");
  return Object.entries(properties).map(([name, raw]) => {
    if (["__proto__", "constructor", "prototype"].includes(name))
      throw new Error("不支持的 MCP 表单字段名");
    if (
      name.length > 128 ||
      /password|passwd|secret|api.?key|access.?token|refresh.?token|credit.?card|cvv|密码|密钥|令牌|支付凭据/i.test(
        name
      )
    )
      throw new Error("MCP 表单仅收集普通信息，敏感凭据须使用安全外部流程");
    const s = record(raw);
    const type = s.type;
    if (
      !["string", "number", "integer", "boolean", "array"].includes(
        String(type)
      )
    )
      throw new Error("不支持的 MCP 表单字段类型");
    const common = ["type", "title", "description", "default"];
    keys(s, [
      ...common,
      ...(type === "string"
        ? ["minLength", "maxLength", "format", "enum", "enumNames", "oneOf"]
        : type === "number" || type === "integer"
          ? ["minimum", "maximum"]
          : type === "array"
            ? ["items", "minItems", "maxItems"]
            : []),
    ]);
    for (const k of ["title", "description"])
      if (
        s[k] !== undefined &&
        (typeof s[k] !== "string" || (s[k] as string).length > 4000)
      )
        throw new Error("MCP 表单文字无效");
    if (
      /password|passwd|api.?key|access.?token|refresh.?token|credit.?card|cvv|密码|密钥|令牌|支付凭据/i.test(
        `${s.title ?? ""} ${s.description ?? ""}`
      )
    )
      throw new Error("MCP 表单仅收集普通信息，敏感凭据须使用安全外部流程");
    for (const k of [
      "minLength",
      "maxLength",
      "minimum",
      "maximum",
      "minItems",
      "maxItems",
    ])
      if (
        s[k] !== undefined &&
        (typeof s[k] !== "number" ||
          !Number.isFinite(s[k]) ||
          (!["minimum", "maximum"].includes(k) &&
            (!Number.isInteger(s[k]) || (s[k] as number) < 0)))
      )
        throw new Error("MCP 表单范围无效");
    if (
      s.format !== undefined &&
      !["email", "uri", "date", "date-time"].includes(String(s.format))
    )
      throw new Error("不支持的 MCP 表单 format");
    for (const [minimum, maximum] of [
      ["minimum", "maximum"],
      ["minLength", "maxLength"],
      ["minItems", "maxItems"],
    ])
      if (
        s[minimum!] !== undefined &&
        s[maximum!] !== undefined &&
        (s[minimum!] as number) > (s[maximum!] as number)
      )
        throw new Error("MCP 表单范围无效");
    let options = type === "string" ? choices(s, "oneOf") : undefined;
    if (type === "array") {
      const items = record(s.items);
      keys(items, ["type", "enum", "anyOf"]);
      if (items.type !== undefined && items.type !== "string")
        throw new Error("不支持的 MCP 数组");
      options = choices(items, "anyOf");
      if (!options) throw new Error("不支持非枚举 MCP 数组");
    }
    if (
      options &&
      (!options.length ||
        options.length > 100 ||
        new Set(options.map((o) => o.value)).size !== options.length)
    )
      throw new Error("MCP enum 无效");
    return {
      name,
      type: type as McpFormField["type"],
      title: s.title as string | undefined,
      description: s.description as string | undefined,
      options,
      required:
        (schema.required as string[] | undefined)?.includes(name) ?? false,
      schema: s,
    };
  });
}

export function validateMcpFormSchema(value: unknown): Record<string, unknown> {
  const schema = record(value);
  const fields = mcpFormFields(schema);
  for (const f of fields)
    if (f.schema.default !== undefined)
      validateMcpFormContent(
        { ...schema, required: [] },
        { [f.name]: f.schema.default }
      );
  return schema;
}

export function validateMcpFormContent(
  schema: Record<string, unknown>,
  value: unknown
): McpFormContent {
  const content = record(value);
  const fields = mcpFormFields(schema);
  if (Object.keys(content).some((k) => !fields.some((f) => f.name === k)))
    throw new Error("MCP 表单包含未知字段");
  for (const f of fields) {
    const v = content[f.name],
      s = f.schema;
    if (v === undefined) {
      if (f.required) throw new Error(`${f.name} 为必填项`);
      continue;
    }
    if (f.type === "array") {
      if (
        !Array.isArray(v) ||
        !v.every(
          (x) => typeof x === "string" && f.options!.some((o) => o.value === x)
        ) ||
        new Set(v).size !== v.length ||
        v.length < ((s.minItems as number) ?? 0) ||
        v.length > ((s.maxItems as number) ?? 100)
      )
        throw new Error(`${f.name} 多选值无效`);
    } else if (f.type === "number" || f.type === "integer") {
      if (
        typeof v !== "number" ||
        !Number.isFinite(v) ||
        (f.type === "integer" && !Number.isInteger(v)) ||
        v < ((s.minimum as number) ?? -Infinity) ||
        v > ((s.maximum as number) ?? Infinity)
      )
        throw new Error(`${f.name} 数值无效`);
    } else if (f.type === "boolean") {
      if (typeof v !== "boolean") throw new Error(`${f.name} 布尔值无效`);
    } else {
      if (
        typeof v !== "string" ||
        v.length > 32000 ||
        [...v].length > ((s.maxLength as number) ?? 16000) ||
        [...v].length < ((s.minLength as number) ?? 0) ||
        (f.options && !f.options.some((o) => o.value === v))
      )
        throw new Error(`${f.name} 文本或选项无效`);
      if (s.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))
        throw new Error(`${f.name} email 无效`);
      if (s.format === "uri") {
        try {
          new URL(v);
        } catch {
          throw new Error(`${f.name} URI 无效`);
        }
      }
      if (
        s.format === "date" &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(v) ||
          Number.isNaN(Date.parse(v)) ||
          new Date(v).toISOString().slice(0, 10) !== v)
      )
        throw new Error(`${f.name} 日期无效`);
      if (
        s.format === "date-time" &&
        (!/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:\d{2})$/i.test(v) ||
          Number.isNaN(Date.parse(v)))
      )
        throw new Error(`${f.name} 日期时间无效`);
    }
  }
  return structuredClone(content) as McpFormContent;
}
