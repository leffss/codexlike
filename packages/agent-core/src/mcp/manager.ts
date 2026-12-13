import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { McpOperationBudget } from "./operation-budget";
import {
  openMcpConnection,
  object,
  McpRequestNotSentError,
  McpRemoteError,
  type McpConnection,
  type McpOperationOptions,
  type McpNotificationFilter,
  type McpListenOptions,
} from "./connection";

import {
  DEFAULT_MCP_CALL_TIMEOUT_SECONDS,
  DEFAULT_MCP_CONNECT_TIMEOUT_SECONDS,
} from "../task/execution-settings";
import type { TimeoutOption } from "../tools/terminal";
import type { ToolDefinition, ToolResult } from "../tools/types";

import type {
  McpDiscoveredTool,
  McpServerConfig,
  McpServerState,
  McpProtocolInfo,
} from "./types";

export type { McpServerConfig, McpServerState } from "./types";

/**
 * 默认工具调用超时：30 秒（spec「工具执行带超时」）。毫秒值从 execution-settings
 * 的秒常量同源派生（执行设置票 07：常量单一来源防数字分叉），对外毫秒语义不变。
 */
export const MCP_DEFAULT_CALL_TIMEOUT_MS =
  DEFAULT_MCP_CALL_TIMEOUT_SECONDS * 1000;
/** 默认连接建立（spawn + initialize + tools/list）超时：15 秒（同上派生） */
export const MCP_DEFAULT_CONNECT_TIMEOUT_MS =
  DEFAULT_MCP_CONNECT_TIMEOUT_SECONDS * 1000;

export interface McpManagerOptions {
  openUrl?: (url: string) => Promise<void>;
  inspectUrl?: (url: string) => Promise<void>;
  /** Host authentication boundary, separate from MCP endpoint/header configuration. */
  httpFetch?: (
    config: McpServerConfig,
    operation: McpOperationOptions
  ) => typeof fetch;
  /** Keep known credentials out of human interaction display/history. */
  redact?: (text: string) => string;
  /** 逐次解析当前 server 配置（设置页改配置免重启对下一次连接生效） */
  servers: () => McpServerConfig[];
  /** 被禁用工具的全名集合（逐次解析，逐工具启停对之后的任务生效） */
  disabledTools?: () => Iterable<string>;
  /**
   * 工具调用超时毫秒（默认 30s）：静态值或逐次解析的函数（执行设置票 07，
   * 与 terminal.ts 的 TimeoutOption 同构——宿主注入设置缓存，保存后对下一次
   * 调用即时生效）；解析结果非正有限数时回退默认（防宿主注入非法值）。
   */
  callTimeoutMs?: TimeoutOption;
  /** 连接建立超时毫秒（默认 15s）：函数形态逐次解析，语义同上 */
  connectTimeoutMs?: TimeoutOption;
}

export interface McpManager {
  listen(
    serverId: string,
    filter: McpNotificationFilter,
    options: McpListenOptions
  ): Promise<void>;
  /**
   * 连接指定 server（spawn stdio 子进程 → initialize 握手 → tools/list 工具发现）。
   * 连接失败不抛：返回 status=failed + 中文 error（任务与其它 server 不受影响）。
   */
  connect(serverId: string): Promise<McpServerState>;
  /** 主动断开指定 server（设置页删除/重连前调用）；未知 id 忽略 */
  disconnect(serverId: string): Promise<void>;
  /** Stop accepting operations synchronously; close the old connection after logical operations drain. */
  retire(
    serverId: string,
    continuationOwner?: McpOperationOptions["owner"]
  ): Promise<void>;
  /** 全部已配置 server 的状态快照（从未连接过的为 disconnected） */
  states(): McpServerState[];
  /** Host-only token for a server configuration lifetime; capture across bounded read recovery. */
  generation(serverId: string): number;
  /**
   * 可用工具，适配为 ToolDefinition（内部再防一次撞名：后发现的跳过）。
   * 断线 server 的工具按「最后已知列表」保留：调用时惰性自动重连（工单 12 的重连策略），
   * 因此任务中途 server 崩溃重启，模型下一轮仍可调用其工具。
   */
  tools(): ToolDefinition[];
  /** Era-aware operations for resources, prompts and other supported server methods. */
  request(
    serverId: string,
    method: string,
    params: Record<string, unknown>,
    options: McpOperationOptions
  ): Promise<Record<string, unknown>>;
  /** 断开全部连接（应用退出时调用） */
  close(): Promise<void>;
}

/** Only read operations may use this bounded recovery classification; peer refusals are never retried. */
export function isMcpReadTransportError(error: unknown): boolean {
  return (
    !(error instanceof McpRemoteError) &&
    (error instanceof TypeError ||
      (error instanceof McpError &&
        [ErrorCode.ConnectionClosed, ErrorCode.RequestTimeout].includes(
          error.code
        )))
  );
}

/** server 名 → 工具前缀成分：小写、非法字符转下划线 */
function normalizeSegment(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return normalized === "" ? "server" : normalized;
}

interface Connection {
  client: McpConnection;
  tools: McpDiscoveredTool[];
}

/** 每个 server 的管理簿记：活动连接 + 最后已知工具 + 最近错误 */
interface Entry {
  active: number;
  drained?: () => void;
  connection: Connection | null;
  pending: Promise<Connection> | null;
  abort: AbortController | null;
  closing: Promise<void> | null;
  generation: number;
  enabled: boolean;
  dispatchAbort: AbortController;
  retiredOwner?: McpOperationOptions["owner"];
  retiredGeneration?: number;
  /** 最后一次成功发现到的工具（断线后保留，支撑惰性重连） */
  tools: McpDiscoveredTool[];
  protocol?: McpProtocolInfo;
  status: McpServerState["status"];
  error: string | null;
}

/** 把 CallToolResult 的 content 转为模型可读的纯文本输出（参数 unknown：SDK 泛型形态随版本变，结构窄化在此收口） */
function contentToOutput(raw: unknown): { output: string; isError: boolean } {
  const result =
    typeof raw === "object" && raw !== null
      ? (raw as {
          content?: unknown;
          isError?: unknown;
          structuredContent?: unknown;
        })
      : {};
  const isError = result.isError === true;
  const parts = Array.isArray(result.content) ? result.content : [];
  const texts = parts
    .filter(
      (part): part is { type: "text"; text: string } =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
    )
    .map((part) => part.text);
  if (texts.length > 0) {
    return { output: texts.join("\n"), isError };
  }
  if (Object.hasOwn(result, "structuredContent")) {
    return { output: JSON.stringify(result.structuredContent), isError };
  }
  return {
    output: isError
      ? "MCP 工具返回了错误（无文本内容）"
      : "MCP 工具没有返回文本内容",
    isError,
  };
}

/** 创建 MCP 连接管理器：stdio transport、工具发现、调用适配（GLOSSARY「MCP」「工具注册表」） */
export function createMcpManager(options: McpManagerOptions): McpManager {
  /**
   * 超时在每次连接/每次调用时解析（执行设置票 07，与 terminal.ts 的
   * resolveTimeoutOption 同构）：函数形态读宿主设置缓存，解析结果非正有限数
   * 时回退默认（防宿主注入非法值）——设置页保存后对下一次连接/调用即时生效。
   */
  const resolveTimeoutOption = (
    value: TimeoutOption | undefined,
    fallbackMs: number
  ): number => {
    const resolved = typeof value === "function" ? value() : value;
    return typeof resolved === "number" &&
      Number.isFinite(resolved) &&
      resolved > 0
      ? resolved
      : fallbackMs;
  };
  const resolveCallTimeoutMs = (): number =>
    resolveTimeoutOption(options.callTimeoutMs, MCP_DEFAULT_CALL_TIMEOUT_MS);
  const resolveConnectTimeoutMs = (): number =>
    resolveTimeoutOption(
      options.connectTimeoutMs,
      MCP_DEFAULT_CONNECT_TIMEOUT_MS
    );

  /** serverId → 管理簿记（断线不清除，保留最后已知工具） */
  const entries = new Map<string, Entry>();
  const generations = new Map<string, number>();
  const retired = new Map<Entry, Promise<void>>();

  function entryOf(serverId: string): Entry {
    let entry = entries.get(serverId);
    if (entry === undefined) {
      entry = {
        connection: null,
        pending: null,
        abort: null,
        closing: null,
        generation: generations.get(serverId) ?? 0,
        active: 0,
        enabled: false,
        dispatchAbort: new AbortController(),
        tools: [],
        status: "disconnected",
        error: null,
      };
      entries.set(serverId, entry);
    }
    return entry;
  }

  /** spawn 子进程并完成 initialize + tools/list；任何失败抛中文错误 */
  async function establish(
    config: McpServerConfig,
    entry: Entry,
    signal: AbortSignal,
    operation?: McpOperationOptions
  ): Promise<Connection> {
    signal.throwIfAborted();
    // 收集子进程 stderr 尾部：server 启动即崩时（如环境变量非法）真正的
    // traceback 只在 stderr，不收集的话用户只看到「Connection closed」。
    const stderrTail = createStderrTail(4096);
    let client: McpConnection | undefined;
    try {
      const connectTimeoutMs = resolveConnectTimeoutMs();
      client = await openMcpConnection(
        config,
        { ...operation, timeout: connectTimeoutMs, signal },
        {
          httpFetch: options.httpFetch
            ? (operation) => options.httpFetch!(config, operation)
            : undefined,
          stderr: (chunk) => stderrTail.push(chunk),
          onclose: () => {
            if (entry.connection?.client === client) {
              entry.connection = null;
              entry.status = "disconnected";
              entry.error = `MCP server「${config.name}」连接已断开，将在下次工具调用时自动重连`;
            }
          },
        }
      );
      signal.throwIfAborted();
      const list = () =>
        client!.discovery.capabilities.tools
          ? client!.request(
              "tools/list",
              {},
              { ...operation, timeout: connectTimeoutMs, signal }
            )
          : Promise.resolve({ tools: [] });
      const listed = await list().catch(async (error: unknown) => {
        // A single bounded retry is reserved for transport loss on this read-only query.
        if (
          config.type !== "http" ||
          signal.aborted ||
          error instanceof McpRemoteError ||
          !(
            error instanceof TypeError ||
            (error instanceof McpError &&
              [ErrorCode.ConnectionClosed, ErrorCode.RequestTimeout].includes(
                error.code
              ))
          )
        )
          throw error;
        return list();
      });
      signal.throwIfAborted();
      const serverName = normalizeSegment(config.name);
      const tools: McpDiscoveredTool[] = (
        Array.isArray(listed.tools) ? listed.tools : []
      ).map((raw) => {
        const tool = object(raw);
        if (typeof tool.name !== "string") throw new Error("MCP 工具名称无效");
        return {
          serverId: config.id,
          serverName,
          originalName: tool.name,
          name: `mcp_${serverName}_${normalizeSegment(tool.name)}`,
          description:
            typeof tool.description === "string" &&
            tool.description.trim() !== ""
              ? tool.description
              : `MCP server「${config.name}」提供的工具 ${tool.name}`,
          parameters: (tool.inputSchema ?? {
            type: "object",
          }) as McpDiscoveredTool["parameters"],
        };
      });
      return { client, tools };
    } catch (error) {
      // 连接失败：确保子进程（若已 spawn）被回收
      await client?.close().catch(() => undefined);
      // 原始 cause 可能包含环境变量凭据，不能跨错误边界保留。
      // eslint-disable-next-line preserve-caught-error
      throw new Error(
        redactCredentials(
          config,
          describeConnectError(
            config,
            new Error(
              redactCredentials(
                config,
                error instanceof StreamableHTTPError
                  ? `HTTP ${error.code}: ${error.message}`
                  : error instanceof Error
                    ? error.message
                    : String(error)
              )
            ),
            redactCredentials(config, stderrTail.text())
          )
        )
      );
    }
  }

  /** 取活动连接；已断开则惰性自动重连（重连失败抛中文错误） */
  async function ensureConnection(
    config: McpServerConfig,
    entry: Entry,
    reconnect = false,
    operation?: McpOperationOptions
  ): Promise<Connection> {
    if (
      !entry.enabled ||
      !options.servers().some((server) => server.id === config.id)
    ) {
      throw new Error(`MCP server「${config.name}」已断开`);
    }
    if (entry.pending !== null) return await entry.pending;
    if (entry.connection !== null && !reconnect) return entry.connection;

    const generation = entry.generation;
    const previous = entry.connection;
    const closing = entry.closing;
    const abort = new AbortController();
    entry.abort = abort;
    entry.connection = null;
    entry.status = "connecting";
    entry.error = null;
    const current = () => entry.generation === generation && entry.enabled;
    const pending = (async () => {
      await closing;
      await previous?.client.close().catch(() => undefined);
      abort.signal.throwIfAborted();
      const connection = await establish(
        config,
        entry,
        operation?.signal
          ? AbortSignal.any([abort.signal, operation.signal])
          : abort.signal,
        operation
      );
      if (
        !current() ||
        !options.servers().some((server) => server.id === config.id)
      ) {
        await connection.client.close().catch(() => undefined);
        throw new Error(`MCP server「${config.name}」连接已取消`);
      }
      entry.connection = connection;
      entry.tools = connection.tools;
      entry.protocol = connection.client.discovery;
      entry.status = "connected";
      entry.error = null;
      return connection;
    })()
      .catch((error: unknown) => {
        if (current()) {
          entry.status = "failed";
          entry.error = error instanceof Error ? error.message : String(error);
        }
        throw error;
      })
      .finally(() => {
        if (entry.pending === pending) {
          entry.pending = null;
          entry.abort = null;
        }
      });
    entry.pending = pending;
    return await pending;
  }

  /** 先同步失效代次，再等待所有旧连接收尾；重新 connect 可等待收尾后打开。 */
  function disconnectEntry(entry: Entry): Promise<void> {
    entry.generation += 1;
    entry.enabled = false;
    entry.retiredOwner = undefined;
    entry.dispatchAbort.abort();
    const previous = entry.connection;
    const pending = entry.pending;
    const closing = entry.closing;
    entry.connection = null;
    entry.pending = null;
    entry.status = "disconnected";
    entry.error = null;
    entry.tools = [];
    entry.abort?.abort();
    entry.abort = null;
    const cleanup = Promise.all([
      closing,
      previous?.client.close().catch(() => undefined),
      pending?.catch(() => undefined),
    ])
      .then(() => undefined)
      .finally(() => {
        if (entry.closing === cleanup) entry.closing = null;
      });
    entry.closing = cleanup;
    return cleanup;
  }

  async function lease(
    config: McpServerConfig,
    entry: Entry,
    operation?: McpOperationOptions
  ) {
    const connection = await ensureConnection(config, entry, false, operation);
    if (!entry.enabled || entries.get(config.id) !== entry)
      throw new Error(`MCP server「${config.name}」配置已变化`);
    entry.active++;
    return {
      connection,
      release() {
        entry.active--;
        if (entry.active === 0) entry.drained?.();
      },
    };
  }

  return {
    generation(serverId) {
      return entryOf(serverId).generation;
    },
    retire(serverId, continuationOwner) {
      const entry = entries.get(serverId);
      // Also revoke exceptions on older draining entries when no current entry exists.
      const generation =
        Math.max(generations.get(serverId) ?? 0, entry?.generation ?? 0) + 1;
      generations.set(serverId, generation);
      if (!entry) return Promise.resolve();
      entries.delete(serverId);
      // Only a verified first authentication challenge may authorize this exact
      // host owner object. A later source retirement revokes it by generation.
      entry.retiredOwner = continuationOwner;
      entry.retiredGeneration = generation;
      entry.enabled = false;
      entry.dispatchAbort.abort();
      entry.abort?.abort();
      const drained =
        entry.active === 0
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              entry.drained = resolve;
            });
      const cleanup = drained
        .then(() => disconnectEntry(entry))
        .finally(() => retired.delete(entry));
      retired.set(entry, cleanup);
      return cleanup;
    },
    async connect(serverId) {
      const config = options.servers().find((server) => server.id === serverId);
      if (config === undefined) {
        throw new Error(`MCP server ${serverId} 不存在`);
      }
      const entry = entryOf(serverId);
      entry.enabled = true;
      if (entry.dispatchAbort.signal.aborted)
        entry.dispatchAbort = new AbortController();
      await ensureConnection(config, entry, true).catch(() => undefined);
      return {
        serverId,
        status: entry.status,
        tools: entry.tools,
        error: entry.error,
        ...(entry.protocol ? { protocol: entry.protocol } : {}),
      };
    },

    async disconnect(serverId) {
      const entry = entries.get(serverId);
      if (entry !== undefined) await disconnectEntry(entry);
    },

    states() {
      return options.servers().map((config) => {
        const entry = entries.get(config.id);
        if (entry === undefined) {
          return {
            serverId: config.id,
            status: "disconnected",
            tools: [],
            error: null,
          };
        }
        return {
          serverId: config.id,
          status: entry.status,
          tools: entry.tools,
          error: entry.error,
          ...(entry.protocol ? { protocol: entry.protocol } : {}),
        };
      });
    },

    tools() {
      const disabled = new Set(options.disabledTools?.() ?? []);
      const result: ToolDefinition[] = [];
      const seen = new Set<string>();
      for (const config of options.servers()) {
        const entry = entries.get(config.id);
        // 未连接过（entry 不存在）或从未发现过工具的 server 不提供工具；
        // 断线但已知工具的 server 保留（execute 内惰性重连）
        if (entry === undefined || entry.tools.length === 0) {
          continue;
        }
        for (const discovered of entry.tools) {
          if (disabled.has(discovered.name) || seen.has(discovered.name)) {
            continue;
          }
          seen.add(discovered.name);
          result.push(adaptTool(config, discovered, entry.generation));
        }
      }
      return result;
    },

    async listen(serverId, filter, listenOptions) {
      const config = options.servers().find((server) => server.id === serverId);
      if (!config) throw new Error("MCP server 不存在");
      const held = await lease(config, entryOf(serverId));
      try {
        return await held.connection.client.listen(filter, listenOptions);
      } finally {
        held.release();
      }
    },
    async request(serverId, method, params, requestOptions) {
      const config = options.servers().find((server) => server.id === serverId);
      if (!config) throw new Error(`MCP server ${serverId} 不存在`);
      const entry = entryOf(serverId);
      const budget =
        requestOptions.budget ??
        new McpOperationBudget(requestOptions.timeout, requestOptions.signal);
      const operation: McpOperationOptions = {
        ...requestOptions,
        executorSignal: requestOptions.executorSignal ?? requestOptions.signal,
        dispatchSignal: entry.dispatchAbort.signal,
        budget,
        signal: budget.signal,
        redact: options.redact,
        openUrl: options.openUrl,
        inspectUrl: options.inspectUrl,
        owner: requestOptions.owner
          ? { ...requestOptions.owner, generation: entry.generation }
          : undefined,
      };
      operation.canDispatch = () =>
        !entry.dispatchAbort.signal.aborted ||
        !!(
          operation.owner &&
          entry.retiredOwner === operation.owner &&
          entry.retiredGeneration === generations.get(serverId)
        );
      let held: Awaited<ReturnType<typeof lease>> | undefined;
      try {
        held = await lease(config, entry, operation);
        return await held.connection.client.request(method, params, operation);
      } finally {
        held?.release();
        if (!requestOptions.budget) budget.dispose();
      }
    },

    async close() {
      await Promise.all(
        [...entries.values(), ...retired.keys()].map(disconnectEntry)
      );
      await Promise.all(retired.values());
    },
  };

  /** 单个 MCP 工具 → ToolDefinition（permission=command：suggest 下走审批链路） */
  function adaptTool(
    config: McpServerConfig,
    discovered: McpDiscoveredTool,
    generation: number
  ): ToolDefinition {
    return {
      name: discovered.name,
      description: `【MCP:${config.name}】${discovered.description}`,
      parameters: discovered.parameters,
      // spec：MCP 工具按 command 级权限处理（server 端行为不可知，保守对待）
      permission: "command",
      async execute(args, context): Promise<ToolResult> {
        // 调用超时逐次解析（执行设置票 07）：每次调用读当前值，无创建时快照；
        // 解析一次供调用与超时错误消息共用（错误里报告的秒数 = 实际生效值）
        const callTimeoutMs = resolveCallTimeoutMs();
        const budget = new McpOperationBudget(
          callTimeoutMs,
          context.signal ?? undefined
        );
        let sent = false;
        let held: Awaited<ReturnType<typeof lease>> | undefined;
        try {
          // 惰性自动重连：连接断开（server 崩溃/重启）时先重建，再转发调用
          const entry = entryOf(config.id);
          if (entry.generation !== generation) {
            throw new Error(
              `MCP server「${config.name}」已断开，请重新获取工具`
            );
          }
          const currentConfig = options
            .servers()
            .find((server) => server.id === config.id);
          if (currentConfig === undefined)
            throw new Error(`MCP server「${config.name}」已删除`);
          const operation: McpOperationOptions = {
            timeout: callTimeoutMs,
            budget,
            signal: budget.signal,
            executorSignal:
              context.mcpSessionSignal ?? context.signal ?? undefined,
            dispatchSignal: entry.dispatchAbort.signal,
            elicit: context.requestMcpElicitation,
            redact: options.redact,
            openUrl: options.openUrl,
            inspectUrl: options.inspectUrl,
            owner: context.toolCallId
              ? {
                  taskId: context.taskId,
                  subagentId: context.executorId ?? undefined,
                  operationId: context.toolCallId,
                  generation,
                }
              : undefined,
          };
          operation.canDispatch = () =>
            !entry.dispatchAbort.signal.aborted ||
            !!(
              operation.owner &&
              entry.retiredOwner === operation.owner &&
              entry.retiredGeneration === generations.get(config.id)
            );
          held = await lease(currentConfig, entry, operation);
          sent = true;
          const result = await held.connection.client.request(
            "tools/call",
            { name: discovered.originalName, arguments: asRecord(args) },
            operation
          );
          const output = contentToOutput(result);
          if (output.isError)
            output.output = redactCredentials(currentConfig, output.output);
          return output;
        } catch (error) {
          return {
            output: redactCredentials(
              config,
              sent &&
                !(error instanceof McpRemoteError) &&
                !(error instanceof McpRequestNotSentError) &&
                (!(error instanceof McpError) ||
                  error.code === ErrorCode.ConnectionClosed ||
                  error.code === ErrorCode.RequestTimeout)
                ? `${describeCallError(discovered.name, callTimeoutMs, error)}；结果未知：请求可能已在服务器执行，未自动重放。请先核对远端状态。`
                : describeCallError(discovered.name, callTimeoutMs, error)
            ),
            isError: true,
          };
        } finally {
          held?.release();
          budget.dispose();
        }
      },
    };
  }
}

function asRecord(args: unknown): Record<string, unknown> {
  return typeof args === "object" && args !== null
    ? (args as Record<string, unknown>)
    : {};
}

/** 调用阶段错误的中文描述（超时明确点出，其余保留原文） */
function describeCallError(
  toolName: string,
  timeoutMs: number,
  error: unknown
): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/timed? ?out|timeout/i.test(message)) {
    return `MCP 工具 ${toolName} 调用超时（${Math.round(timeoutMs / 1000)} 秒）：server 未在规定时间内响应，可稍后重试`;
  }
  return `MCP 工具 ${toolName} 调用失败：${message}`;
}

/**
 * 子进程 stderr 的定长尾部缓冲：连接失败时把 server 自己的报错带给用户
 * （环境变量非法、依赖缺失等只有 stderr 会说清楚）。
 */
function createStderrTail(limit: number): {
  push(chunk: Buffer): void;
  text(): string;
} {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      while (size > limit && chunks.length > 1) {
        const dropped = chunks.shift();
        if (dropped === undefined) break;
        size -= dropped.length;
      }
      // 单块超过上限时只留尾部，避免内存无界增长
      if (size > limit) {
        const only = chunks[0];
        if (only !== undefined) {
          const kept = only.subarray(only.length - limit);
          chunks[0] = kept;
          size = kept.length;
        }
      }
    },
    text() {
      return Buffer.concat(chunks).toString("utf8").trim();
    },
  };
}

/** stderr 尾部的展示片段（过长截断，空输出时为空串） */
function stderrDetail(tail: string): string {
  const text = tail.trim();
  if (text === "") return "";
  const clipped = text.length > 800 ? `…${text.slice(-800)}` : text;
  return `；server stderr：${clipped}`;
}

/** 连接阶段的错误信息中文化（附命令名与 server stderr 便于排查） */
function describeConnectError(
  config: McpServerConfig,
  error: unknown,
  stderrTail = ""
): string {
  const message = error instanceof Error ? error.message : String(error);
  const detail = stderrDetail(stderrTail);
  if (config.type === "http")
    return `MCP HTTP server「${config.name}」连接失败：${message}。仅支持兼容的 Streamable HTTP；不支持独立 HTTP+SSE。`;
  if (/ENOENT|spawn/i.test(message)) {
    return `MCP server「${config.name}」启动失败：找不到命令 ${config.command}${detail}`;
  }
  if (/timed out|timeout/i.test(message)) {
    return `MCP server「${config.name}」连接超时：进程启动或初始化未在规定时间内完成（命令：${config.command}）${detail}`;
  }
  return `MCP server「${config.name}」连接失败：${message}（命令：${config.command}）${detail}`;
}

/** 服务器诊断可回显环境变量；错误进入状态或模型前移除已知凭据。 */
export function redactCredentials(
  config: McpServerConfig,
  text: string
): string {
  const headers = Object.values(config.headers ?? {}).flatMap((value) => [
    value,
    value.trim(),
  ]);
  for (const secret of [
    ...Object.values(config.env),
    ...headers,
    ...headers
      .filter((value) => /^Bearer /i.test(value))
      .map((value) => value.slice(7)),
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join("[已隐藏]");
  }
  return text;
}
