import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ErrorCode,
  McpError,
  ResultSchema,
  ContentBlockSchema,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createLegacyHttpTransport } from "./legacy-http";
import { validateMcpHttpConfig } from "./http-config";
import type { McpProtocolInfo, McpServerConfig } from "./types";
import {
  prepareToolSchema,
  projectedHeaders,
  type McpToolSchema,
} from "./tool-schema";

const MODERN_VERSION = "2026-07-28";
const CLIENT_INFO = { name: "codexlike", version: "0.1.0" };
const MODERN_ERRORS = new Set([-32020, -32021, -32022]);
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** A local validation refusal, distinguishable from peer errors and uncertain execution. */
export class McpRequestNotSentError extends Error {}
/** Peer error codes have no local timeout/connection semantics. */
export class McpRemoteError extends McpError {}

export interface McpOperationOptions {
  timeout: number;
  signal?: AbortSignal;
  /** Stable application identity, separate from JSON-RPC IDs. Never inferred from inbound IDs. */
  owner?: {
    taskId: string;
    subagentId?: string;
    operationId: string;
    generation: number;
  };
}

/** Era decisions, metadata and wire validation belong here, never in task/settings code.
 * Requests return the discriminator intact so future MRTR coordination can own continuation.
 * No automatic replay of operations, authentication, or human interactions occurs here.
 */
export interface McpConnection {
  discovery: McpProtocolInfo;
  request(
    method: string,
    params: Record<string, unknown>,
    options: McpOperationOptions
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("MCP 返回了无效对象");
  return value as Record<string, unknown>;
}

class HttpFailure extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}
class HttpRpcError extends McpRemoteError {
  constructor(
    readonly status: number,
    code: number,
    message: string,
    data: unknown
  ) {
    super(code, message, data);
  }
}

function responseResult(
  message: unknown,
  id: number,
  httpStatus?: number
): Record<string, unknown> {
  const envelope = object(message);
  if (envelope.jsonrpc !== "2.0" || envelope.id !== id)
    throw new Error("MCP 响应 ID 或 JSON-RPC 版本无效");
  if (envelope.error !== undefined) {
    const error = object(envelope.error);
    if (!Number.isInteger(error.code) || typeof error.message !== "string")
      throw new Error("MCP 错误响应无效");
    throw httpStatus !== undefined
      ? new HttpRpcError(
          httpStatus,
          error.code as number,
          error.message,
          error.data
        )
      : new McpRemoteError(error.code as number, error.message, error.data);
  }
  const result = object(envelope.result);
  if (
    result.resultType !== "complete" &&
    result.resultType !== "input_required"
  )
    throw new Error("MCP 现代协议 resultType 缺失或不支持");
  return result;
}

/** Header values use the spec's UTF-8 sentinel encoding, including sentinel-looking ASCII. */
export function encodeMcpHeader(value: string): string {
  return /[^\x20-\x7e\t]/.test(value) ||
    value.trim() !== value ||
    (value.startsWith("=?base64?") && value.endsWith("?="))
    ? `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`
    : value;
}

async function readHttpMessage(
  response: Response,
  id: number
): Promise<unknown> {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== "application/json" && type !== "text/event-stream") {
    await response.body?.cancel();
    if (!response.ok) throw new HttpFailure(response.status);
    throw new Error("MCP endpoint 需要 Streamable HTTP JSON 或 SSE 响应");
  }
  if (!response.body) throw new Error("MCP HTTP 响应为空");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES)
        throw new Error("MCP 响应超过 8 MiB 限制");
      body += decoder.decode(part.value, { stream: true });
      if (type === "text/event-stream") {
        body = body.replace(/\r\n/g, "\n");
        let end: number;
        while ((end = body.indexOf("\n\n")) !== -1) {
          const event = body.slice(0, end);
          body = body.slice(end + 2);
          const data = event
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n");
          if (!data) continue;
          const message = object(JSON.parse(data));
          if (message.id === id) return message;
          if (message.method === "endpoint")
            throw new Error(
              "不支持独立 HTTP+SSE transport，请使用 Streamable HTTP URL"
            );
        }
      }
    }
    if (type === "application/json") return JSON.parse(body + decoder.decode());
    throw new McpError(
      ErrorCode.ConnectionClosed,
      "MCP HTTP 流已断开，未收到操作结果"
    );
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

type WireRequest = (
  method: string,
  params: Record<string, unknown>,
  options: McpOperationOptions
) => Promise<Record<string, unknown>>;

/** Opens a bounded, safe discovery request, preserving the legacy SDK path verbatim on fallback. */
export async function openMcpConnection(
  config: McpServerConfig,
  options: McpOperationOptions,
  callbacks: { onclose(): void; stderr(chunk: Buffer): void }
): Promise<McpConnection> {
  // SDK legacy Client allocates nonnegative IDs. Late probe replies must never collide
  // with initialize/list/call after a timed-out stdio probe hands off to that Client.
  let nextId = -1;
  let transport: Transport | undefined;
  let closed = false;
  const activeHttp = new Set<AbortController>();
  const toolSchemas = new Map<string, McpToolSchema>();
  const pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();
  const close = async () => {
    closed = true;
    for (const controller of activeHttp) controller.abort();
    for (const waiter of pending.values())
      waiter.reject(
        new McpError(ErrorCode.ConnectionClosed, "Connection closed")
      );
    pending.clear();
    await transport?.close();
  };
  const httpEndpoint =
    config.type === "http"
      ? validateMcpHttpConfig(config.url, config.headers)
      : undefined;
  if (!httpEndpoint) {
    const stdio = new StdioClientTransport({
      command: config.command,
      args: config.args,
      cwd: config.cwd,
      env: { ...getDefaultEnvironment(), ...config.env },
      stderr: "pipe",
    });
    stdio.stderr?.on("data", callbacks.stderr);
    transport = stdio;
    stdio.onclose = () => {
      for (const waiter of pending.values())
        waiter.reject(
          new McpError(ErrorCode.ConnectionClosed, "Connection closed")
        );
      pending.clear();
      callbacks.onclose();
    };
    stdio.onmessage = (message) => {
      if ("id" in message && !("method" in message))
        pending.get(Number(message.id))?.resolve(message);
      // Modern servers cannot send reverse requests. Never guess task ownership.
    };
    await stdio.start();
  }
  const wire: WireRequest = async (method, params, requestOptions) => {
    if (closed)
      throw new McpError(ErrorCode.ConnectionClosed, "Connection closed");
    const id = nextId--;
    const controller = new AbortController();
    const abort = () => controller.abort(requestOptions.signal?.reason);
    requestOptions.signal?.addEventListener("abort", abort, { once: true });
    if (requestOptions.signal?.aborted) abort();
    const timeout = setTimeout(
      () =>
        controller.abort(
          new McpError(ErrorCode.RequestTimeout, "Request timed out")
        ),
      requestOptions.timeout
    );
    const body = {
      jsonrpc: "2.0" as const,
      id,
      method,
      params: {
        ...params,
        _meta: {
          ...((params._meta as Record<string, unknown> | undefined) ?? {}),
          "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
        },
      },
    };
    activeHttp.add(controller);
    try {
      controller.signal.throwIfAborted();
      let message: unknown;
      let httpStatus: number | undefined;
      if (httpEndpoint) {
        const headers = new Headers(config.headers);
        headers.set("content-type", "application/json");
        headers.set("accept", "application/json, text/event-stream");
        headers.set("MCP-Protocol-Version", MODERN_VERSION);
        headers.set("Mcp-Method", method);
        const name = method === "resources/read" ? params.uri : params.name;
        if (typeof name === "string")
          headers.set("Mcp-Name", encodeMcpHeader(name));
        if (method === "tools/call" && typeof name === "string") {
          const schema = toolSchemas.get(name);
          if (schema)
            for (const [key, value] of Object.entries(
              projectedHeaders(schema, params.arguments)
            ))
              headers.set(key, encodeMcpHeader(value));
        }
        const response = await fetch(httpEndpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          redirect: "manual",
          signal: controller.signal,
        });
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          throw new Error("MCP HTTP 重定向已拒绝，请使用服务器的最终 MCP URL");
        }
        httpStatus = response.status;
        message = await readHttpMessage(response, id).catch((error) => {
          if (error instanceof SyntaxError && response.status === 400)
            throw new HttpFailure(400);
          throw error;
        });
        // A recognized modern error is authoritative even when HTTP status is 400.
        if (!response.ok && !object(message).error)
          throw new HttpFailure(response.status);
      } else {
        message = await new Promise<unknown>((resolve, reject) => {
          const cancel = () => {
            void transport
              ?.send({
                jsonrpc: "2.0",
                method: "notifications/cancelled",
                params: { requestId: id },
              })
              .catch(() => undefined);
            reject(controller.signal.reason);
          };
          controller.signal.addEventListener("abort", cancel, { once: true });
          pending.set(id, {
            resolve: (value) => {
              controller.signal.removeEventListener("abort", cancel);
              resolve(value);
            },
            reject: (error) => {
              controller.signal.removeEventListener("abort", cancel);
              reject(error);
            },
          });
          void transport!.send(body as JSONRPCMessage).catch(reject);
        });
      }
      return responseResult(message, id, httpStatus);
    } finally {
      pending.delete(id);
      clearTimeout(timeout);
      activeHttp.delete(controller);
      requestOptions.signal?.removeEventListener("abort", abort);
    }
  };
  let discover: Record<string, unknown>;
  try {
    discover = await wire(
      "server/discover",
      {},
      {
        ...options,
        timeout: httpEndpoint
          ? options.timeout
          : Math.min(options.timeout, 1500),
      }
    );
  } catch (error) {
    const modernError =
      error instanceof McpError && MODERN_ERRORS.has(error.code);
    const fallback =
      !options.signal?.aborted &&
      !modernError &&
      (httpEndpoint
        ? (error instanceof HttpFailure || error instanceof HttpRpcError) &&
          error.status === 400
        : error instanceof McpError &&
          (error.code === ErrorCode.RequestTimeout ||
            error.code !== ErrorCode.ConnectionClosed));
    if (!fallback) {
      await close();
      if (error instanceof McpError && error.code === -32022) {
        const supported = object(error.data ?? {}).supported;
        throw new Error(
          `MCP 不支持服务器协议版本 ${Array.isArray(supported) ? supported.join(", ") : "未知"}；客户端支持 ${MODERN_VERSION}，请更新客户端或服务器`,
          { cause: error }
        );
      }
      if (error instanceof McpError && error.code === -32020)
        throw new Error(
          "MCP HeaderMismatch (-32020)：服务器拒绝协议 Header，请检查端点或代理配置",
          { cause: error }
        );
      if (error instanceof McpError && error.code === -32021)
        throw new Error(
          "MCP MissingRequiredClientCapability (-32021)：服务器要求客户端尚未提供的能力，请更新客户端或调整服务器要求",
          { cause: error }
        );
      throw error;
    }
    // stdio is already started: Client.connect installs its own callbacks before start().
    const legacyTransport: Transport = httpEndpoint
      ? createLegacyHttpTransport(config)
      : {
          start: async () => undefined,
          send: (message) => transport!.send(message),
          close,
          set onmessage(handler: Transport["onmessage"]) {
            transport!.onmessage = handler;
          },
          set onclose(handler: Transport["onclose"]) {
            transport!.onclose = handler;
          },
          set onerror(handler: Transport["onerror"]) {
            transport!.onerror = handler;
          },
        };
    if (httpEndpoint) transport = legacyTransport;
    const client = new Client(CLIENT_INFO, { capabilities: {} });
    let legacyVersion = "";
    const setVersion =
      legacyTransport.setProtocolVersion?.bind(legacyTransport);
    legacyTransport.setProtocolVersion = (version) => {
      legacyVersion = version;
      setVersion?.(version);
    };
    client.onclose = callbacks.onclose;
    try {
      await client.connect(legacyTransport, options);
      const serverInfo = client.getServerVersion();
      return {
        discovery: {
          era: "legacy",
          protocolVersion: legacyVersion,
          capabilities: client.getServerCapabilities() ?? {},
          serverInfo,
        },
        request: async (method, params, requestOptions) => {
          const result =
            method === "tools/list"
              ? await client.listTools(params, requestOptions)
              : method === "tools/call"
                ? await client.callTool(
                    { ...params, name: String(params.name) },
                    undefined,
                    requestOptions
                  )
                : await client.request(
                    { method, params },
                    ResultSchema,
                    requestOptions
                  );
          if (
            result.resultType !== undefined &&
            result.resultType !== "complete"
          )
            throw new Error("MCP 旧协议 resultType 不支持");
          return { ...result, resultType: "complete" };
        },
        close: () => client.close(),
      };
    } catch (legacyError) {
      await close();
      throw legacyError;
    }
  }
  try {
    const supported = discover.supportedVersions;
    if (
      discover.resultType !== "complete" ||
      !Array.isArray(supported) ||
      !supported.every((v) => typeof v === "string")
    )
      throw new Error("MCP server/discover 响应无效");
    if (!supported.includes(MODERN_VERSION))
      throw new Error(
        `MCP 不支持服务器协议版本 ${supported.join(", ")}；客户端支持 ${MODERN_VERSION}，请更新客户端或服务器`
      );
    const capabilities = object(discover.capabilities);
    return {
      discovery: {
        era: "modern",
        protocolVersion: MODERN_VERSION,
        capabilities,
        serverInfo: object(discover._meta ?? {})[
          "io.modelcontextprotocol/serverInfo"
        ],
        ttlMs: typeof discover.ttlMs === "number" ? discover.ttlMs : 0,
        cacheScope: discover.cacheScope === "public" ? "public" : "private",
      },
      request: async (method, params, requestOptions) => {
        const schema =
          method === "tools/call" && typeof params.name === "string"
            ? toolSchemas.get(params.name)
            : undefined;
        if (schema && !schema.input(params.arguments ?? {}))
          throw new McpRequestNotSentError("MCP 工具参数不符合 inputSchema");
        if (schema && httpEndpoint) {
          try {
            projectedHeaders(schema, params.arguments);
          } catch (error) {
            throw new McpRequestNotSentError(
              "MCP 工具 Header 参数无法安全投射",
              { cause: error }
            );
          }
        }
        const result = await wire(method, params, requestOptions);
        if (result.resultType === "input_required") {
          if (!["tools/call", "resources/read", "prompts/get"].includes(method))
            throw new Error("MCP 此方法不支持 input_required");
          if (
            result.requestState !== undefined &&
            typeof result.requestState !== "string"
          )
            throw new Error("MCP input_required requestState 无效");
          if (result.inputRequests !== undefined) object(result.inputRequests);
          if (
            result.requestState === undefined &&
            result.inputRequests === undefined
          )
            throw new Error("MCP input_required 缺少输入请求或续接状态");
          return result;
        }
        if (method === "tools/list") {
          if (!Array.isArray(result.tools))
            throw new Error("MCP tools/list 缺少 tools 数组");
          if (params.cursor === undefined) toolSchemas.clear();
          const tools = result.tools.filter((raw) => {
            try {
              const tool = object(raw);
              if (typeof tool.name !== "string") return false;
              toolSchemas.set(
                tool.name,
                prepareToolSchema(
                  tool.inputSchema,
                  tool.outputSchema,
                  !!httpEndpoint
                )
              );
              return true;
            } catch {
              return false;
            }
          });
          return { ...result, tools };
        }
        if (method === "tools/call") {
          if (
            !Array.isArray(result.content) ||
            !result.content.every(
              (part) => ContentBlockSchema.safeParse(part).success
            ) ||
            (result.isError !== undefined &&
              typeof result.isError !== "boolean")
          )
            throw new Error("MCP 工具返回无效 content");
          if (
            schema?.output &&
            result.isError !== true &&
            !schema.output(result.structuredContent)
          )
            throw new Error("MCP 工具返回不符合 outputSchema");
        }
        return result;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
