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
  ElicitRequestSchema,
  ElicitationCompleteNotificationSchema,
  ResourceUpdatedNotificationSchema,
  ResourceListChangedNotificationSchema,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createLegacyHttpTransport } from "./legacy-http";
import { validateMcpHttpConfig } from "./http-config";
import type { McpProtocolInfo, McpServerConfig } from "./types";
import { McpOperationBudget } from "./operation-budget";
import {
  validateMcpFormSchema,
  validateMcpFormContent,
  type McpElicitationInput,
  type McpElicitationResult,
  type McpElicitationResponse,
} from "../interaction/mcp-elicitation";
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
  openUrl?: (url: string) => Promise<void>;
  inspectUrl?: (url: string) => Promise<void>;
  signal?: AbortSignal;
  /** Host executor lifetime, retained across successful calls to fence idle legacy sessions. */
  executorSignal?: AbortSignal;
  /** Host source retirement fences only the first application dispatch, never active continuations. */
  dispatchSignal?: AbortSignal;
  /** Host-only exact-owner exception for a verified first OAuth challenge. */
  canDispatch?: () => boolean;
  /** Shared across logical continuations; future authentication waits reuse pause(). */
  budget?: McpOperationBudget;
  /** Host credential redactor, including historical values for this scope. */
  redact?: (text: string) => string;
  elicit?: (
    input: McpElicitationInput,
    signal?: AbortSignal
  ) => Promise<McpElicitationResponse>;
  /** Stable application identity, separate from JSON-RPC IDs. Never inferred from inbound IDs. */
  owner?: {
    taskId: string;
    subagentId?: string;
    operationId: string;
    generation: number;
  };
}

/** One logical operation retains this connection across protocol continuations and human waits.
 * Era decisions, metadata and wire validation never leak into task/settings code.
 * Network failures never replay operations. Authentication is a separate continuation seam.
 */
export interface McpNotificationFilter {
  resourceSubscriptions?: string[];
  resourcesListChanged?: boolean;
}
export interface McpNotification {
  method: string;
  params: Record<string, unknown>;
}
export interface McpListenOptions {
  /** Bounds only acknowledgment/setup; the subscription lifetime is caller-cancelled. */
  timeout: number;
  signal: AbortSignal;
  onReady?(accepted: McpNotificationFilter): void;
  onNotification(event: McpNotification): void;
}
export interface McpConnection {
  listen(
    filter: McpNotificationFilter,
    options: McpListenOptions
  ): Promise<void>;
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
  id: number,
  onMessage?: (message: Record<string, unknown>) => void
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
          if (onMessage) bytes = Buffer.byteLength(body);
          if (!data) continue;
          const message = object(JSON.parse(data));
          if (onMessage && !message.error) {
            onMessage(message);
          }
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
  options: McpOperationOptions,
  listener?: {
    onMessage(message: Record<string, unknown>, id: number): void;
    ready(): boolean;
  }
) => Promise<Record<string, unknown>>;

/** Cancellation ends the logical owner even if a native browser/dialog promise settles later. */
async function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

type UrlFlow = { inspected: boolean; opened: boolean; secrets: string[] };
function scrubUrlText(text: string, flows: Map<string, UrlFlow>): string {
  return [...new Set([...flows.values()].flatMap((flow) => flow.secrets))]
    .sort((a, b) => b.length - a.length)
    .reduce((safe, secret) => safe.split(secret).join("[已隐藏]"), text);
}
function scrubUrlValue<T>(value: T, flows: Map<string, UrlFlow>): T {
  if (!flows.size) return value;
  if (typeof value === "string") return scrubUrlText(value, flows) as T;
  if (Array.isArray(value))
    return value.map((item) => scrubUrlValue(item, flows)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        scrubUrlText(key, flows),
        scrubUrlValue(item, flows),
      ])
    ) as T;
  return value;
}
/** Preserve protocol grammar while masking peer-controlled payloads and JSON property names. */
function scrubUrlResult(
  result: Record<string, unknown>,
  flows: Map<string, UrlFlow>
): Record<string, unknown> {
  if (!flows.size) return result;
  type Frame = "result" | "block" | "resource" | "message";
  const keys: Record<Frame, Set<string>> = {
    result: new Set([
      "resultType",
      "content",
      "structuredContent",
      "isError",
      "contents",
      "messages",
      "description",
      "_meta",
    ]),
    block: new Set([
      "type",
      "text",
      "data",
      "mimeType",
      "uri",
      "name",
      "title",
      "description",
      "size",
      "annotations",
      "resource",
      "_meta",
    ]),
    resource: new Set(["uri", "mimeType", "text", "blob", "_meta"]),
    message: new Set(["role", "content"]),
  };
  const frame = (value: unknown, kind: Frame): unknown => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return scrubUrlValue(value, flows);
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const safeKey = keys[kind].has(key) ? key : scrubUrlText(key, flows);
        if (
          (kind === "result" && key === "resultType" && item === "complete") ||
          (kind === "block" &&
            key === "type" &&
            ["text", "image", "audio", "resource", "resource_link"].includes(
              String(item)
            )) ||
          (kind === "message" &&
            key === "role" &&
            ["user", "assistant"].includes(String(item)))
        )
          return [safeKey, item];
        if (
          kind === "result" &&
          ["content", "contents", "messages"].includes(key) &&
          Array.isArray(item)
        )
          return [
            safeKey,
            item.map((part) =>
              frame(
                part,
                key === "content"
                  ? "block"
                  : key === "contents"
                    ? "resource"
                    : "message"
              )
            ),
          ];
        if (kind === "message" && key === "content")
          return [safeKey, frame(item, "block")];
        if (kind === "block" && key === "resource")
          return [safeKey, frame(item, "resource")];
        return [safeKey, scrubUrlValue(item, flows)];
      })
    );
  };
  return frame(result, "result") as Record<string, unknown>;
}
function scrubUrlError(error: unknown, flows: Map<string, UrlFlow>): unknown {
  if (!flows.size || !(error instanceof Error)) return error;
  const message = scrubUrlText(error.message, flows);
  if (error instanceof McpRequestNotSentError)
    return new McpRequestNotSentError(message);
  if (error instanceof McpRemoteError)
    return new McpRemoteError(error.code, message);
  if (error instanceof McpError) return new McpError(error.code, message);
  return error instanceof TypeError
    ? new TypeError(message)
    : new Error(message);
}

async function elicitForm(
  config: McpServerConfig,
  raw: unknown,
  options: McpOperationOptions,
  budget: McpOperationBudget,
  signal: AbortSignal = budget.signal,
  urlFlows = new Map<string, UrlFlow>()
): Promise<McpElicitationResult> {
  if (!options.owner || !options.elicit) return { action: "decline" };
  const params = { ...object(raw) };
  if (params.mode === "url") {
    if (
      typeof params.url !== "string" ||
      params.url.length > 16000 ||
      typeof params.message !== "string" ||
      params.message.length > 16000
    )
      throw new McpRequestNotSentError("MCP URL 信息征询无效");
    let target: URL;
    try {
      target = new URL(params.url);
    } catch {
      throw new McpRequestNotSentError("MCP 外部地址无效");
    }
    if (
      (target.protocol !== "https:" &&
        !(
          target.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
        )) ||
      target.username ||
      target.password
    )
      throw new McpRequestNotSentError("MCP 外部流程需要安全的 HTTPS 地址");
    if (!options.openUrl)
      throw new McpRequestNotSentError("MCP 系统浏览器不可用");
    // Servers sometimes repeat capability URLs or their path/query tokens in prose.
    // Only a safe origin and scrubbed explanation may enter interaction persistence.
    const privateText = [
      params.url,
      target.pathname,
      target.search,
      target.hash,
      ...target.pathname.split("/"),
      ...target.searchParams.values(),
      ...target.searchParams.keys(),
      target.hash.slice(1),
      ...Object.values(config.env),
      ...Object.values(config.headers ?? {}),
    ]
      .flatMap((value) => {
        try {
          return [value, decodeURIComponent(value)];
        } catch {
          return [value];
        }
      })
      .filter((value) => value.length > 2)
      .sort((a, b) => b.length - a.length);
    const flow = urlFlows.get(target.href) ?? {
      inspected: false,
      opened: false,
      secrets: privateText,
    };
    urlFlows.set(target.href, flow);
    const message =
      options.redact?.(
        privateText.reduce(
          (text, secret) => text.split(secret).join("[已隐藏]"),
          params.message
        )
      ) ??
      privateText.reduce(
        (text, secret) => text.split(secret).join("[已隐藏]"),
        params.message
      );
    const resume = budget.pause();
    try {
      for (;;) {
        signal.throwIfAborted();
        const result = await abortable(
          options.elicit(
            {
              mode: "url",
              phase: flow.opened ? "resume" : "open",
              inspected: flow.inspected,
              serverId: config.id,
              serverName: config.name,
              operationId: options.owner.operationId,
              generation: options.owner.generation,
              message,
              url: target.origin + "/",
            },
            signal
          ),
          signal
        );
        signal.throwIfAborted();
        if (
          result.action === "inspect" ||
          (result.action === "accept" && !flow.inspected)
        ) {
          if (!options.inspectUrl)
            throw new McpRequestNotSentError("MCP 地址检查不可用");
          try {
            await abortable(options.inspectUrl(target.href), signal);
            flow.inspected = true;
          } catch {
            throw new McpRequestNotSentError("MCP 地址检查已结束或失败");
          }
          continue;
        }
        if (
          !["accept", "decline", "cancel"].includes(result.action) ||
          ("content" in result && result.content !== undefined)
        )
          throw new McpRequestNotSentError("MCP URL 答复无效");
        if (result.action === "accept" && !flow.opened) {
          try {
            await abortable(options.openUrl(target.href), signal);
          } catch {
            throw new McpRequestNotSentError(
              "MCP 外部流程已停止或系统浏览器打开失败"
            );
          }
          signal.throwIfAborted();
          flow.opened = true;
        }
        return { action: result.action };
      }
    } finally {
      resume();
    }
  }
  if (params.mode !== undefined && params.mode !== "form")
    throw new McpRequestNotSentError("MCP 不支持此信息征询模式");
  if (typeof params.message !== "string" || params.message.length > 16000)
    throw new McpRequestNotSentError("MCP 表单说明无效");
  if (
    typeof params.message === "string" &&
    /password|api.?key|access.?token|refresh.?token|payment credentials|密码|密钥|支付凭据/i.test(
      params.message
    )
  )
    throw new McpRequestNotSentError(
      "MCP 表单仅收集普通信息，敏感凭据须使用安全外部流程"
    );
  try {
    validateMcpFormSchema(params.requestedSchema);
  } catch (error) {
    throw new McpRequestNotSentError(
      error instanceof Error ? error.message : "MCP 表单 schema 无效",
      { cause: error }
    );
  }
  const secrets = [
    ...Object.values(config.env),
    ...Object.values(config.headers ?? {}),
  ]
    .flatMap((value) => [
      value,
      value.trim(),
      ...(/^Bearer /i.test(value) ? [value.slice(7)] : []),
    ])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const clean = (value: string) => {
    const safe = secrets.reduce(
      (text, secret) => text.split(secret).join("[已遮蔽]"),
      value
    );
    return options.redact?.(safe) ?? safe;
  };
  const scrubSchema = (value: unknown, key = ""): unknown => {
    if (typeof value === "string") {
      const safe = clean(value);
      if (safe !== value && key !== "title" && key !== "description")
        throw new McpRequestNotSentError(
          "MCP 表单字段标识或选项含敏感凭据，未展示"
        );
      return safe;
    }
    if (Array.isArray(value))
      return value.map((item) => scrubSchema(item, key));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => {
          if (clean(k) !== k)
            throw new McpRequestNotSentError(
              "MCP 表单字段标识含敏感凭据，未展示"
            );
          return [k, scrubSchema(v, k)];
        })
      );
    return value;
  };
  const message = clean(params.message);
  params.requestedSchema = scrubSchema(params.requestedSchema);
  let schema: Record<string, unknown>;
  try {
    schema = validateMcpFormSchema(params.requestedSchema);
  } catch (error) {
    throw new McpRequestNotSentError(
      error instanceof Error ? error.message : "MCP 表单 schema 无效",
      { cause: error }
    );
  }
  signal.throwIfAborted();
  const resume = budget.pause();
  let abort: (() => void) | undefined;
  try {
    const answer = options.elicit(
      {
        serverId: config.id,
        serverName: config.name,
        operationId: options.owner.operationId,
        generation: options.owner.generation,
        message,
        schema,
      },
      signal
    );
    const result = await Promise.race([
      answer,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
    signal.throwIfAborted();
    if (result.action === "accept")
      return {
        action: "accept",
        content: validateMcpFormContent(schema, result.content),
      };
    if (result.action !== "decline" && result.action !== "cancel")
      throw new McpRequestNotSentError("MCP 表单答复无效");
    return { action: result.action };
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
    resume();
  }
}

/** Opens a bounded, safe discovery request, preserving the legacy SDK path verbatim on fallback. */
export async function openMcpConnection(
  config: McpServerConfig,
  options: McpOperationOptions,
  callbacks: {
    onclose(): void;
    stderr(chunk: Buffer): void;
    httpFetch?(operation: McpOperationOptions): typeof fetch;
  }
): Promise<McpConnection> {
  // SDK legacy Client allocates nonnegative IDs. Late probe replies must never collide
  // with initialize/list/call after a timed-out stdio probe hands off to that Client.
  let nextId = -1;
  let transport: Transport | undefined;
  let closed = false;
  const activeHttp = new Set<AbortController>();
  const activeBudgets = new Set<McpOperationBudget>();
  const toolSchemas = new Map<string, McpToolSchema>();
  const subscriptionMessages = new Map<
    number,
    (message: Record<string, unknown>) => void
  >();
  const pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();
  const close = async () => {
    closed = true;
    for (const budget of activeBudgets)
      budget.controller.abort(
        new McpError(ErrorCode.ConnectionClosed, "Connection closed")
      );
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
      if ("method" in message) {
        const params = message.params as Record<string, unknown> | undefined;
        const meta = params?._meta as Record<string, unknown> | undefined;
        const id = meta?.["io.modelcontextprotocol/subscriptionId"];
        if (typeof id === "number")
          subscriptionMessages.get(id)?.(
            message as unknown as Record<string, unknown>
          );
      }
      if ("id" in message && !("method" in message))
        pending.get(Number(message.id))?.resolve(message);
      // Modern servers cannot send reverse requests. Never guess task ownership.
    };
    await stdio.start();
  }
  const wire: WireRequest = async (
    method,
    params,
    requestOptions,
    listener
  ) => {
    if (closed)
      throw new McpError(ErrorCode.ConnectionClosed, "Connection closed");
    const id = nextId--;
    const controller = new AbortController();
    const abort = () => controller.abort(requestOptions.signal?.reason);
    requestOptions.signal?.addEventListener("abort", abort, { once: true });
    if (requestOptions.signal?.aborted) abort();
    const timeout = requestOptions.budget
      ? undefined
      : setTimeout(
          () =>
            !listener?.ready() &&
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
          "io.modelcontextprotocol/clientCapabilities": {
            elicitation: { form: {}, url: {} },
            prompts: {},
            completions: {},
          },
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
        const response = await (callbacks.httpFetch?.(requestOptions) ?? fetch)(
          httpEndpoint,
          {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            redirect: "manual",
            signal: controller.signal,
          }
        );
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          throw new Error("MCP HTTP 重定向已拒绝，请使用服务器的最终 MCP URL");
        }
        httpStatus = response.status;
        message = await readHttpMessage(
          response,
          id,
          listener ? (message) => listener.onMessage(message, id) : undefined
        ).catch((error) => {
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
          if (listener)
            subscriptionMessages.set(id, (message) => {
              try {
                listener.onMessage(message, id);
              } catch (error) {
                controller.abort(error);
              }
            });
          pending.set(id, {
            resolve: (value) => {
              try {
                listener?.onMessage(object(value), id);
              } catch (error) {
                controller.abort(error);
                return;
              }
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
      subscriptionMessages.delete(id);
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
      ? createLegacyHttpTransport(config, callbacks.httpFetch?.(options))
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
    const client = new Client(CLIENT_INFO, {
      capabilities: { elicitation: { form: {}, url: {} } },
    });
    // Discovery/shared channels have no originating operation. Never guess the active task.
    client.setRequestHandler(ElicitRequestSchema, async () => ({
      action: "decline",
    }));
    // Legacy reverse requests have no parent ID: isolate host executors and serialize
    // their operations on persistent channels to retain server-side session state.
    type LegacySession = {
      client: Client;
      connected: boolean;
      closed: boolean;
      tail: Promise<void>;
      pending: number;
      operation?: McpOperationOptions;
      stop?: () => void;
    };
    const sessions = new Map<string, LegacySession>();
    const closeSession = async (key: string, session: LegacySession) => {
      session.closed = true;
      session.stop?.();
      if (sessions.get(key) === session) sessions.delete(key);
      await session.client.close().catch(() => undefined);
    };
    const acquireSession = async (operation: McpOperationOptions) => {
      const key = JSON.stringify([
        operation.owner!.taskId,
        operation.owner!.subagentId ?? null,
      ]);
      if (operation.executorSignal?.aborted)
        throw new McpRequestNotSentError("MCP 执行者已停止，未发送操作");
      const queueSignal = AbortSignal.any(
        [
          operation.signal,
          operation.executorSignal,
          operation.dispatchSignal,
        ].filter((signal): signal is AbortSignal => !!signal)
      );
      if (queueSignal.aborted)
        throw new McpRequestNotSentError("MCP 来源或执行者已停止，未发送操作");
      let session = sessions.get(key);
      if (!session) {
        // Never silently evict server state. Manager/config/account retirement closes
        // this bounded set; capacity refusal leaves existing executors usable.
        if (sessions.size >= 64)
          throw new McpRequestNotSentError(
            "MCP legacy 执行者会话已达上限（64），请重连服务器后重试"
          );
        session = {
          client: new Client(CLIENT_INFO, {
            capabilities: { elicitation: { form: {}, url: {} } },
          }),
          connected: false,
          closed: false,
          tail: Promise.resolve(),
          pending: 0,
        };
        sessions.set(key, session);
        session.client.onclose = () => {
          session!.stop?.();
          session!.closed = true;
          if (sessions.get(key) === session) sessions.delete(key);
        };
      }
      const selected = session;
      if (selected.pending >= 64)
        throw new McpRequestNotSentError(
          "MCP legacy 执行者等待操作已达上限（64）"
        );
      const previous = selected.tail;
      let release!: () => void;
      selected.tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      selected.pending++;
      let abort!: () => void;
      const cancelled = new Promise<never>((_resolve, reject) => {
        abort = () => reject(queueSignal.reason);
        queueSignal.addEventListener("abort", abort, { once: true });
        if (queueSignal.aborted) abort();
      });
      const resume = operation.budget?.pause();
      try {
        await Promise.race([previous, cancelled]);
        queueSignal.throwIfAborted();
        if (operation.executorSignal?.aborted)
          throw new McpRequestNotSentError("MCP 执行者已停止，未发送操作");
        if (selected.closed)
          throw new McpError(
            ErrorCode.ConnectionClosed,
            "MCP legacy executor session closed"
          );
      } catch (error) {
        // A cancelled waiter neither sends nor closes the active operation's channel.
        void previous.then(release);
        selected.pending--;
        if (queueSignal.aborted)
          throw new McpRequestNotSentError("MCP 等待操作已取消", {
            cause: error,
          });
        throw error;
      } finally {
        resume?.();
        queueSignal.removeEventListener("abort", abort);
      }
      return {
        key,
        session: selected,
        release: () => {
          selected.pending--;
          release();
        },
      };
    };
    let legacyVersion = "";
    const setVersion =
      legacyTransport.setProtocolVersion?.bind(legacyTransport);
    legacyTransport.setProtocolVersion = (version) => {
      legacyVersion = version;
      setVersion?.(version);
    };
    const listeners = new Set<{
      filter: McpNotificationFilter;
      notify(event: McpNotification): void;
      reject(error: unknown): void;
    }>();
    const resourceWatches = new Map<
      string,
      { count: number; ready: Promise<unknown>; abort: AbortController }
    >();
    const deliver = (event: McpNotification) => {
      for (const listener of listeners) {
        if (
          event.method === "notifications/resources/list_changed"
            ? listener.filter.resourcesListChanged
            : listener.filter.resourceSubscriptions?.includes(
                String(event.params.uri)
              )
        )
          try {
            listener.notify(event);
          } catch (error) {
            listener.reject(error);
          }
      }
    };
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (event) =>
      deliver({ method: event.method, params: event.params })
    );
    client.setNotificationHandler(
      ResourceListChangedNotificationSchema,
      (event) => deliver({ method: event.method, params: event.params ?? {} })
    );
    client.onerror = (error) => {
      if (/Maximum reconnection attempts/.test(error.message)) {
        // SDK's exhausted legacy GET stream reports onerror rather than onclose.
        // End its logical listeners so the host can make one bounded fresh connection.
        void client.close().catch(() => undefined);
      }
    };
    client.onclose = () => {
      for (const listener of listeners)
        listener.reject(
          new McpError(
            ErrorCode.ConnectionClosed,
            "Subscription connection closed"
          )
        );
      callbacks.onclose();
    };
    try {
      await client.connect(legacyTransport, {
        ...options,
        timeout: options.budget ? 2147483647 : options.timeout,
      });
      const serverInfo = client.getServerVersion();
      return {
        discovery: {
          era: "legacy",
          protocolVersion: legacyVersion,
          capabilities: client.getServerCapabilities() ?? {},
          serverInfo,
        },
        listen: async (filter, listenOptions) => {
          listenOptions.signal.throwIfAborted();
          const supported = client.getServerCapabilities()?.resources;
          const accepted = {
            resourcesListChanged: !!(
              filter.resourcesListChanged && supported?.listChanged
            ),
            resourceSubscriptions: supported?.subscribe
              ? (filter.resourceSubscriptions ?? [])
              : [],
          };
          if (
            !accepted.resourcesListChanged &&
            !accepted.resourceSubscriptions.length
          )
            throw new McpRequestNotSentError("服务器不支持请求的订阅");
          let reject!: (error: unknown) => void;
          const lifetime = new Promise<void>((_resolve, fail) => {
            reject = fail;
          });
          // Attach rejection immediately while subscribe setup is still pending.
          void lifetime.catch(() => undefined);
          const listener = {
            filter: accepted,
            notify: listenOptions.onNotification,
            reject,
          };
          const abort = () => reject(listenOptions.signal.reason);
          listeners.add(listener);
          listenOptions.signal.addEventListener("abort", abort, { once: true });
          const watching: string[] = [];
          try {
            for (const uri of accepted.resourceSubscriptions) {
              let watch = resourceWatches.get(uri);
              if (!watch) {
                const abort = new AbortController();
                watch = {
                  count: 0,
                  abort,
                  ready: client.subscribeResource(
                    { uri },
                    { timeout: listenOptions.timeout, signal: abort.signal }
                  ),
                };
                resourceWatches.set(uri, watch);
              }
              watch.count++;
              watching.push(uri);
              await Promise.race([watch.ready, lifetime]);
            }
            listenOptions.signal.throwIfAborted();
            listenOptions.onReady?.(accepted);
            await lifetime;
          } finally {
            listeners.delete(listener);
            listenOptions.signal.removeEventListener("abort", abort);
            for (const uri of watching) {
              const watch = resourceWatches.get(uri);
              if (watch && --watch.count === 0) {
                resourceWatches.delete(uri);
                watch.abort.abort();
                await client
                  .unsubscribeResource(
                    { uri },
                    { timeout: listenOptions.timeout }
                  )
                  .catch(() => undefined);
              }
            }
          }
        },
        request: async (method, params, requestOptions) => {
          if (
            requestOptions.owner &&
            (config.authMode === "oauth" ||
              (requestOptions.elicit &&
                ["tools/call", "resources/read", "prompts/get"].includes(
                  method
                )))
          ) {
            const held = await acquireSession(requestOptions);
            const session = held.session;
            // acquireSession resolves asynchronously: fence a lifetime abort before
            // registering its persistent listener or binding the next operation.
            if (
              requestOptions.executorSignal?.aborted ||
              (requestOptions.dispatchSignal?.aborted &&
                !requestOptions.canDispatch?.())
            ) {
              await closeSession(held.key, session);
              held.release();
              throw new McpRequestNotSentError(
                "MCP 来源或执行者已停止，未发送操作"
              );
            }
            const owned = session.client;
            session.stop?.();
            session.operation = requestOptions;
            const stop = () => {
              void closeSession(held.key, session);
            };
            const executorSignal =
              requestOptions.executorSignal ?? requestOptions.signal;
            executorSignal?.addEventListener("abort", stop, { once: true });
            session.stop = () =>
              executorSignal?.removeEventListener("abort", stop);
            const budget =
              requestOptions.budget ??
              new McpOperationBudget(
                requestOptions.timeout,
                requestOptions.signal
              );
            session.operation = {
              ...requestOptions,
              budget,
              signal: budget.signal,
            };
            activeBudgets.add(budget);
            let sent = false;
            const urlFlows = new Map<string, UrlFlow>();
            const urlCompletions = new Map<
              string,
              {
                target: unknown;
                done: boolean;
                resume?: () => void;
                complete(): void;
                promise: Promise<void>;
              }
            >();
            function registerUrl(raw: unknown) {
              const input = object(raw);
              if (
                input.mode !== "url" ||
                typeof input.elicitationId !== "string" ||
                !input.elicitationId ||
                input.elicitationId.length > 256
              )
                throw new McpRequestNotSentError("MCP URL elicitationId 无效");
              let completion = urlCompletions.get(input.elicitationId);
              if (completion && completion.target !== input.url)
                throw new McpRequestNotSentError(
                  "MCP URL 标识对应的目标已变化"
                );
              if (!completion) {
                let resolve!: () => void;
                const promise = new Promise<void>((r) => {
                  resolve = r;
                });
                completion = {
                  target: input.url,
                  done: false,
                  promise,
                  complete() {
                    if (this.done) return;
                    this.done = true;
                    this.resume?.();
                    resolve();
                  },
                };
                urlCompletions.set(input.elicitationId, completion);
              }
              return completion;
            }
            owned.setNotificationHandler(
              ElicitationCompleteNotificationSchema,
              (event) => {
                if (sent && !budget.signal.aborted)
                  urlCompletions.get(event.params.elicitationId)?.complete();
              }
            );
            const humanWaits = new Set<AbortController>();
            owned.setRequestHandler(
              ElicitRequestSchema,
              async (input, extra) => {
                if (!sent || budget.signal.aborted)
                  return { action: "decline" };
                const wait = new AbortController();
                humanWaits.add(wait);
                try {
                  if (input.params.mode === "url") registerUrl(input.params);
                  const answer = await elicitForm(
                    config,
                    input.params,
                    requestOptions,
                    budget,
                    AbortSignal.any([budget.signal, wait.signal, extra.signal]),
                    urlFlows
                  );
                  if (
                    input.params.mode === "url" &&
                    answer.action === "accept"
                  ) {
                    const completion = registerUrl(input.params);
                    if (!completion.done && !completion.resume)
                      completion.resume = budget.pause();
                  }
                  return answer;
                } catch (error) {
                  // A failed native flow is a local operation failure; a peer cannot turn
                  // the reverse-request error into a successful tool result.
                  if (input.params.mode === "url")
                    budget.controller.abort(error);
                  throw error;
                } finally {
                  humanWaits.delete(wait);
                }
              }
            );
            const channel = httpEndpoint
              ? createLegacyHttpTransport(config, (input, init) =>
                  (
                    callbacks.httpFetch?.(
                      session.operation ?? { timeout: options.timeout }
                    ) ?? fetch
                  )(input, init)
                )
              : new StdioClientTransport({
                  command: config.command,
                  args: config.args,
                  cwd: config.cwd,
                  env: { ...getDefaultEnvironment(), ...config.env },
                  stderr: "pipe",
                });
            try {
              if (!session.connected) {
                await owned.connect(channel, {
                  timeout: 2147483647,
                  signal: budget.signal,
                });
                session.connected = true;
              }
              budget.signal.throwIfAborted();
              if (
                requestOptions.dispatchSignal?.aborted &&
                !requestOptions.canDispatch?.()
              )
                throw new McpRequestNotSentError(
                  "MCP 配置已变化，操作尚未发送"
                );
              sent = true;
              for (let round = 0; ; round++) {
                try {
                  const result = await owned.request(
                    { method, params },
                    ResultSchema,
                    { signal: budget.signal, timeout: 2147483647 }
                  );
                  budget.signal.throwIfAborted();
                  return scrubUrlResult(
                    { ...result, resultType: "complete" },
                    urlFlows
                  );
                } catch (error) {
                  // -32042 explicitly says this operation needs external input, not uncertain execution.
                  // Only this legacy protocol continuation may repeat the original request.
                  if (!(error instanceof McpError) || error.code !== -32042)
                    throw error;
                  if (round >= 16 || !requestOptions.elicit)
                    throw new McpRequestNotSentError(
                      "MCP 外部流程不可续接或超过上限"
                    );
                  const elicitations = object(error.data).elicitations;
                  if (
                    !Array.isArray(elicitations) ||
                    !elicitations.length ||
                    elicitations.length > 16
                  )
                    throw new McpRequestNotSentError(
                      "MCP URL-required 信息无效"
                    );
                  await Promise.all(
                    elicitations.map(async (raw) => {
                      const wait = new AbortController();
                      humanWaits.add(wait);
                      const waitSignal = AbortSignal.any([
                        budget.signal,
                        wait.signal,
                      ]);
                      try {
                        const completion = registerUrl(raw);
                        const answer = await elicitForm(
                          config,
                          raw,
                          requestOptions,
                          budget,
                          waitSignal,
                          urlFlows
                        );
                        if (answer.action !== "accept")
                          throw new McpRequestNotSentError(
                            "MCP 外部流程已拒绝或取消"
                          );
                        if (!completion.done) {
                          const manual = elicitForm(
                            config,
                            raw,
                            requestOptions,
                            budget,
                            waitSignal,
                            urlFlows
                          );
                          const action = await Promise.race([
                            manual,
                            completion.promise.then(() => ({
                              action: "accept" as const,
                            })),
                          ]);
                          budget.signal.throwIfAborted();
                          if (action.action !== "accept")
                            throw new McpRequestNotSentError(
                              "MCP 外部流程已取消"
                            );
                        }
                      } finally {
                        wait.abort(new Error("MCP external flow check ended"));
                        humanWaits.delete(wait);
                      }
                    })
                  );
                  budget.signal.throwIfAborted();
                }
              }
            } catch (error) {
              // A failed/interrupted channel must not attribute late requests to a new operation.
              await closeSession(held.key, session);
              throw scrubUrlError(error, urlFlows);
            } finally {
              sent = false;
              for (const completion of urlCompletions.values())
                completion.resume?.();
              urlCompletions.clear();
              urlFlows.clear();
              // Peer completion/closure may race a reverse request; no waiter outlives its operation.
              for (const wait of humanWaits)
                wait.abort(new Error("MCP operation ended"));
              owned.setRequestHandler(ElicitRequestSchema, async () => ({
                action: "decline",
              }));
              owned.setNotificationHandler(
                ElicitationCompleteNotificationSchema,
                () => undefined
              );
              session.operation = undefined;
              activeBudgets.delete(budget);
              if (!requestOptions.budget) budget.dispose();
              held.release();
            }
          }
          const result = await (
            method === "tools/list"
              ? client.listTools(params, requestOptions)
              : method === "tools/call"
                ? client.callTool(
                    { ...params, name: String(params.name) },
                    undefined,
                    requestOptions
                  )
                : client.request(
                    { method, params },
                    ResultSchema,
                    requestOptions
                  )
          ).catch((error) => {
            if (error instanceof McpError && error.code === -32042)
              throw new McpRequestNotSentError(
                "MCP URL 请求无法可靠归属任务，已拒绝"
              );
            throw error;
          });
          if (
            result.resultType !== undefined &&
            result.resultType !== "complete"
          )
            throw new Error("MCP 旧协议 resultType 不支持");
          return { ...result, resultType: "complete" };
        },
        close: async () => {
          for (const budget of activeBudgets)
            budget.controller.abort(
              new McpError(ErrorCode.ConnectionClosed, "Connection closed")
            );
          await Promise.all(
            [...sessions].map(([key, session]) => closeSession(key, session))
          );
          await client.close();
        },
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
      listen: async (filter, listenOptions) => {
        listenOptions.signal.throwIfAborted();
        const supported = capabilities.resources as
          { subscribe?: boolean; listChanged?: boolean } | undefined;
        const requested: McpNotificationFilter = {
          ...(filter.resourcesListChanged && supported?.listChanged
            ? { resourcesListChanged: true }
            : {}),
          ...(supported?.subscribe && filter.resourceSubscriptions?.length
            ? { resourceSubscriptions: filter.resourceSubscriptions }
            : {}),
        };
        if (
          !requested.resourcesListChanged &&
          !requested.resourceSubscriptions?.length
        )
          throw new McpRequestNotSentError("服务器不支持请求的订阅");
        let accepted: McpNotificationFilter | undefined;
        const result = await wire(
          "subscriptions/listen",
          { notifications: requested },
          { timeout: listenOptions.timeout, signal: listenOptions.signal },
          {
            ready: () => !!accepted,
            onMessage: (message, id) => {
              const params = object(message.params ?? message.result ?? {});
              if (
                object(params._meta ?? {})[
                  "io.modelcontextprotocol/subscriptionId"
                ] !== id
              )
                throw new Error("订阅响应标识无效");
              if (message.id !== undefined) {
                if (
                  !accepted ||
                  message.id !== id ||
                  object(message.result).resultType !== "complete"
                )
                  throw new Error("订阅结束响应无效");
                return;
              }
              if (message.jsonrpc !== "2.0") throw new Error("订阅消息无效");
              if (!accepted) {
                if (
                  message.method !== "notifications/subscriptions/acknowledged"
                )
                  throw new Error("订阅未确认");
                const ack = object(params.notifications);
                if (
                  Object.keys(ack).some(
                    (key) =>
                      ![
                        "resourcesListChanged",
                        "resourceSubscriptions",
                      ].includes(key)
                  ) ||
                  (ack.resourcesListChanged !== undefined &&
                    ack.resourcesListChanged !== true) ||
                  (ack.resourcesListChanged &&
                    !requested.resourcesListChanged) ||
                  (ack.resourceSubscriptions !== undefined &&
                    (!Array.isArray(ack.resourceSubscriptions) ||
                      ack.resourceSubscriptions.some(
                        (uri) =>
                          typeof uri !== "string" ||
                          !requested.resourceSubscriptions?.includes(uri)
                      )))
                )
                  throw new Error("订阅确认范围无效");
                accepted = {
                  ...(ack.resourcesListChanged
                    ? { resourcesListChanged: true }
                    : {}),
                  ...(Array.isArray(ack.resourceSubscriptions)
                    ? {
                        resourceSubscriptions:
                          ack.resourceSubscriptions as string[],
                      }
                    : {}),
                };
                listenOptions.onReady?.(accepted);
                return;
              }
              if (
                (message.method === "notifications/resources/list_changed" &&
                  accepted.resourcesListChanged) ||
                (message.method === "notifications/resources/updated" &&
                  typeof params.uri === "string" &&
                  accepted.resourceSubscriptions?.includes(params.uri))
              )
                listenOptions.onNotification({
                  method: String(message.method),
                  params,
                });
              else throw new Error("订阅收到未请求的通知");
            },
          }
        );
        if (!accepted || result.resultType !== "complete")
          throw new Error("订阅结束响应无效");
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
        const budget =
          requestOptions.budget ??
          new McpOperationBudget(requestOptions.timeout, requestOptions.signal);
        activeBudgets.add(budget);
        let result: Record<string, unknown>;
        const urlFlows = new Map<string, UrlFlow>();
        try {
          let continuation = params;
          for (let round = 0; ; round++) {
            budget.signal.throwIfAborted();
            result = await wire(method, continuation, {
              ...requestOptions,
              budget,
              signal: budget.signal,
              timeout: budget.remaining,
            });
            if (result.resultType !== "input_required") break;
            if (
              !["tools/call", "resources/read", "prompts/get"].includes(
                method
              ) ||
              round >= 16
            )
              throw new McpRequestNotSentError(
                "MCP 不支持或超过信息征询续接上限"
              );
            if (
              result.requestState !== undefined &&
              typeof result.requestState !== "string"
            )
              throw new McpRequestNotSentError("MCP requestState 无效");
            if (
              result.requestState === undefined &&
              result.inputRequests === undefined
            )
              throw new McpRequestNotSentError(
                "MCP input_required 缺少输入请求或续接状态"
              );
            const inputs =
              result.inputRequests === undefined
                ? {}
                : object(result.inputRequests);
            if (Object.keys(inputs).length > 16)
              throw new McpRequestNotSentError("MCP 输入请求过多");
            const responses = Object.fromEntries(
              await Promise.all(
                Object.entries(inputs).map(async ([id, raw]) => {
                  const input = object(raw);
                  if (input.method !== "elicitation/create")
                    throw new McpRequestNotSentError("MCP 不支持此输入请求");
                  return [
                    id,
                    await elicitForm(
                      config,
                      input.params,
                      requestOptions,
                      budget,
                      budget.signal,
                      urlFlows
                    ),
                  ];
                })
              )
            );
            budget.signal.throwIfAborted();
            const {
              inputResponses: _oldResponses,
              requestState: _oldState,
              ...original
            } = params;
            continuation = {
              ...original,
              ...(result.inputRequests === undefined
                ? {}
                : { inputResponses: responses }),
              ...(result.requestState === undefined
                ? {}
                : { requestState: result.requestState }),
            };
          }
        } catch (error) {
          // A caller may recover a read-only transport failure within the same active-time budget.
          // Invalid continuations still abort sibling human waits; tool execution is never replayed here.
          const transportFailure =
            !(error instanceof McpRemoteError) &&
            (error instanceof TypeError ||
              (error instanceof McpError &&
                [ErrorCode.ConnectionClosed, ErrorCode.RequestTimeout].includes(
                  error.code
                )));
          if (!requestOptions.budget || !transportFailure)
            budget.controller.abort(error);
          throw scrubUrlError(error, urlFlows);
        } finally {
          activeBudgets.delete(budget);
          if (!requestOptions.budget) budget.dispose();
        }
        result = scrubUrlResult(result, urlFlows);
        urlFlows.clear();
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
