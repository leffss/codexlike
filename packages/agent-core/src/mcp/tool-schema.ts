import Ajv2020 from "ajv/dist/2020.js";
import Ajv from "ajv";
import type { ValidateFunction } from "ajv";

interface HeaderProjection {
  path: string[];
  name: string;
  type: unknown;
}
export interface McpToolSchema {
  headers: HeaderProjection[];
  input: ValidateFunction;
  output?: ValidateFunction;
}

/** Synchronous compilation only: no network resolver, bounded schema size/depth/branching.
 * Instances are deliberately not shared between servers, preventing $id cache contamination.
 */
function compile(schema: unknown): ValidateFunction {
  let nodes = 0;
  let compositions = 0;
  function visit(value: unknown, depth: number) {
    if (++nodes > 4096 || depth > 32)
      throw new Error("MCP schema 复杂度超过限制");
    if (typeof value !== "object" || value === null) return;
    for (const [key, child] of Object.entries(value)) {
      if (
        key === "$ref" &&
        (typeof child !== "string" || !child.startsWith("#"))
      )
        throw new Error("MCP schema 禁止外部 $ref");
      if (
        ["anyOf", "oneOf", "allOf", "if"].includes(key) &&
        ++compositions > 32
      )
        throw new Error("MCP schema 组合复杂度超过限制");
      visit(child, depth + 1);
    }
  }
  if (JSON.stringify(schema).length > 256 * 1024)
    throw new Error("MCP schema 超过大小限制");
  visit(schema, 0);
  const options = {
    strict: false,
    allErrors: false,
    validateFormats: false,
    addUsedSchema: false,
  };
  const dialect =
    typeof schema === "object" && schema !== null && "$schema" in schema
      ? schema.$schema
      : undefined;
  const ajv =
    dialect === "http://json-schema.org/draft-07/schema#"
      ? new Ajv(options)
      : new Ajv2020(options);
  return ajv.compile(schema as object);
}

export function prepareToolSchema(
  input: unknown,
  output: unknown,
  http: boolean
): McpToolSchema {
  const headers: HeaderProjection[] = [];
  const names = new Set<string>();
  function scan(value: unknown, path: string[], reachable: boolean, depth = 0) {
    if (depth > 32) throw new Error("MCP schema 嵌套超过限制");
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    if (http && "x-mcp-header" in record) {
      const name = record["x-mcp-header"];
      if (
        !reachable ||
        path.length === 0 ||
        typeof name !== "string" ||
        !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name) ||
        names.has(name.toLowerCase()) ||
        !["integer", "string", "boolean"].includes(String(record.type))
      )
        throw new Error("MCP x-mcp-header 注解无效");
      names.add(name.toLowerCase());
      headers.push({ path, name, type: record.type });
    }
    for (const [key, child] of Object.entries(record)) {
      if (
        key === "properties" &&
        typeof child === "object" &&
        child !== null &&
        !Array.isArray(child)
      ) {
        for (const [property, schema] of Object.entries(child))
          scan(schema, [...path, property], reachable, depth + 1);
      } else if (key !== "x-mcp-header") scan(child, path, false, depth + 1);
    }
  }
  const validator = compile(input);
  scan(input, [], true);
  return {
    headers,
    input: validator,
    ...(output !== undefined ? { output: compile(output) } : {}),
  };
}

export function projectedHeaders(
  schema: McpToolSchema,
  args: unknown
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const projection of schema.headers) {
    let value = args;
    for (const segment of projection.path) {
      value =
        typeof value === "object" &&
        value !== null &&
        Object.hasOwn(value, segment)
          ? (value as Record<string, unknown>)[segment]
          : undefined;
    }
    if (value === undefined || value === null) continue;
    if (projection.type === "integer" && !Number.isSafeInteger(value))
      throw new Error("MCP Header 整数超出安全范围");
    result[`Mcp-Param-${projection.name}`] = String(value);
  }
  return result;
}
