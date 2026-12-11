import { randomUUID } from "node:crypto";
import type {
  McpResourceAttachment,
  ToolDefinition,
  ToolExecutionContext,
} from "@codexlike/agent-core";
import {
  redactCredentials,
  isMcpReadTransportError,
  McpOperationBudget,
  type McpManager,
  type McpOperationOptions,
  type McpServerConfig,
} from "@codexlike/agent-core/node";
import {
  createResourceSnapshotStore,
  resourceTextWithin,
  RESOURCE_SNAPSHOT_BYTES,
  type McpResourcePage,
} from "./resource-snapshots";
import { workspaceMcpKey } from "./workspace-mcp-store";

export interface ResourceSource {
  config: McpServerConfig;
  manager: McpManager;
  source: "global" | "workspace";
}
export interface McpResourceService {
  listResources(
    id: string,
    path?: string,
    cursor?: string,
    op?: McpOperationOptions
  ): Promise<McpResourcePage>;
  readResource(
    id: string,
    uri: string,
    path?: string,
    op?: McpOperationOptions
  ): Promise<{
    content: string;
    originalBytes: number;
    completeness: "complete" | "source-limited";
  }>;
  attachResource(
    id: string,
    uri: string,
    path: string,
    op?: McpOperationOptions,
    draftRequestId?: string
  ): Promise<McpResourceAttachment>;
  transferResourceAttachments(
    refs: string[],
    sourcePath: string,
    destinationPath: string,
    draftRequestId: string
  ): string[];
  resourceSnapshot(ref: string, path: string): McpResourceAttachment;
  resolveResourceAttachments(
    refs: string[],
    path: string
  ): McpResourceAttachment[];
  setResourcesEnabled(
    id: string,
    enabled: boolean,
    path?: string
  ): Promise<void>;
}
export function createMcpResourceService(options: {
  snapshotDir?: string;
  callTimeoutMs?: () => number;
  prepare?(path?: string): Promise<void>;
  redact?<T>(value: T, path?: string): T;
  reload(): Promise<void>;
  source(id: string, path?: string): ResourceSource;
  enabled(id: string, path?: string): boolean;
  setEnabled(id: string, enabled: boolean, path?: string): Promise<void>;
}) {
  const snapshots = options.snapshotDir
    ? createResourceSnapshotStore(options.snapshotDir)
    : undefined;
  function clean<T>(value: T, source: ResourceSource, path?: string): T {
    const local = JSON.parse(
      JSON.stringify(value, (_key, item) =>
        typeof item === "string" ? redactCredentials(source.config, item) : item
      )
    ) as T;
    return options.redact?.(local, path) ?? local;
  }
  // Peer error causes can include credentials; only a sanitized diagnostic crosses this boundary.
  function failure(error: unknown, source: ResourceSource, path?: string) {
    return new Error(
      clean(
        error instanceof Error ? error.message : "资源操作失败",
        source,
        path
      )
    );
  }
  function available(id: string, path?: string) {
    const source = options.source(id, path);
    if (!options.enabled(id, path))
      throw new Error("此范围的 MCP 资源能力已禁用");
    return source;
  }
  async function request(
    id: string,
    path: string | undefined,
    method: string,
    params: Record<string, unknown>,
    op: McpOperationOptions = { timeout: 30_000 }
  ) {
    if (options.callTimeoutMs) op = { ...op, timeout: options.callTimeoutMs() };
    await options.prepare?.(path);
    await options.reload();
    const source = available(id, path);
    if (
      !source.manager.states().find((state) => state.serverId === id)?.protocol
        ?.capabilities.resources
    )
      throw new Error("服务器未声明资源能力");
    op.signal?.throwIfAborted();
    for (const value of [params.uri, params.cursor])
      if (typeof value === "string" && clean(value, source, path) !== value)
        throw new Error("资源标识含有私有凭据，已拒绝访问");
    const generation = source.manager.generation(id);
    const ownedBudget = !op.budget;
    const budget = op.budget ?? new McpOperationBudget(op.timeout, op.signal);
    const operation = {
      ...op,
      budget,
      signal: op.signal
        ? AbortSignal.any([op.signal, budget.signal])
        : budget.signal,
    };
    try {
      const invoke = () => {
        // Disk scope is revalidated immediately before each new wire request, including recovery.
        const current = available(id, path);
        if (
          current.manager !== source.manager ||
          source.manager.generation(id) !== generation
        )
          throw new Error("MCP 服务器配置已变化，未重试原资源操作");
        return source.manager.request(id, method, params, operation);
      };
      let result;
      try {
        result = await invoke();
      } catch (error) {
        if (operation.signal.aborted || !isMcpReadTransportError(error))
          throw failure(error, source, path);
        operation.signal.throwIfAborted();
        try {
          result = await invoke();
        } catch (retryError) {
          throw failure(retryError, source, path);
        }
      }
      operation.signal.throwIfAborted();
      if (result.resultType !== "complete")
        throw new Error("资源操作尚未完成，需要用户交互");
      if (result.isError) throw new Error("服务器拒绝资源操作");
      return { result, source };
    } finally {
      if (ownedBudget) budget.dispose();
    }
  }
  const service: McpResourceService = {
    async listResources(id, path, cursor, op) {
      if (
        cursor !== undefined &&
        (typeof cursor !== "string" || cursor.length > 8192)
      )
        throw new Error("资源分页游标无效");
      const { result, source } = await request(
        id,
        path,
        "resources/list",
        cursor ? { cursor } : {},
        op
      );
      if (!Array.isArray(result.resources) || result.resources.length > 1000)
        throw new Error("资源列表无效或过大");
      const resources = result.resources.flatMap((raw: unknown) => {
        if (
          !raw ||
          typeof raw !== "object" ||
          !("uri" in raw) ||
          typeof raw.uri !== "string" ||
          !("name" in raw) ||
          typeof raw.name !== "string"
        )
          throw new Error("资源信息无效");
        if (clean(raw.uri, source, path) !== raw.uri) return [];
        return [
          {
            uri: raw.uri,
            name: clean(raw.name, source, path),
            ...("description" in raw && typeof raw.description === "string"
              ? { description: clean(raw.description, source, path) }
              : {}),
            ...("mimeType" in raw && typeof raw.mimeType === "string"
              ? { mimeType: clean(raw.mimeType, source, path) }
              : {}),
          },
        ];
      });
      if (
        typeof result.nextCursor === "string" &&
        clean(result.nextCursor, source, path) !== result.nextCursor
      )
        throw new Error("资源分页标识含有私有凭据，已拒绝返回");
      if (
        result.nextCursor !== undefined &&
        (typeof result.nextCursor !== "string" ||
          result.nextCursor.length > 8192)
      )
        throw new Error("资源分页游标无效");
      return {
        resources,
        ...(typeof result.nextCursor === "string"
          ? { nextCursor: result.nextCursor }
          : {}),
      };
    },
    async readResource(id, uri, path, op) {
      if (typeof uri !== "string" || !uri || uri.length > 8192)
        throw new Error("资源 URI 无效");
      const { result, source } = await request(
        id,
        path,
        "resources/read",
        { uri },
        op
      );
      if (!Array.isArray(result.contents) || !result.contents.length)
        throw new Error("服务器未返回资源内容");
      const text = result.contents
        .map((raw: unknown) => {
          if (
            !raw ||
            typeof raw !== "object" ||
            !("text" in raw) ||
            typeof raw.text !== "string"
          )
            throw new Error("此资源包含当前不支持的二进制内容");
          if (
            "uri" in raw &&
            typeof raw.uri === "string" &&
            clean(raw.uri, source, path) !== raw.uri
          )
            throw new Error("资源内容标识含有私有凭据，已拒绝返回");
          return clean(raw.text, source, path);
        })
        .join("\n\n");
      const originalBytes = Buffer.byteLength(text);
      return {
        content: resourceTextWithin(text, RESOURCE_SNAPSHOT_BYTES),
        originalBytes,
        completeness:
          originalBytes > RESOURCE_SNAPSHOT_BYTES
            ? "source-limited"
            : "complete",
      };
    },
    async attachResource(id, uri, path, op, draftRequestId) {
      if (!snapshots) throw new Error("资源快照存储未配置");
      await options.prepare?.(path);
      await options.reload();
      const source = available(id, path);
      const read = await service.readResource(id, uri, path, op);
      op?.signal?.throwIfAborted();
      return snapshots.save({
        ...read,
        ...(draftRequestId ? { draftRequestId } : {}),
        serverId: id,
        serverName: clean(source.config.name, source, path),
        source: source.source,
        uri,
        workspacePath: workspaceMcpKey(path),
      });
    },
    transferResourceAttachments(
      refs,
      sourcePath,
      destinationPath,
      draftRequestId
    ) {
      if (
        !snapshots ||
        !Array.isArray(refs) ||
        refs.length > 8 ||
        refs.some((ref) => typeof ref !== "string")
      )
        throw new Error("资源快照转移无效");
      return refs.map((ref) => {
        const snapshot = snapshots.read(ref, sourcePath);
        options.source(snapshot.serverId, sourcePath);
        if (!options.enabled(snapshot.serverId, sourcePath))
          throw new Error("此范围的 MCP 资源能力已禁用");
        if (snapshot.draftRequestId !== draftRequestId)
          throw new Error("资源快照不属于此新建任务草稿");
        const { ref: _ref, ...input } = snapshot;
        return snapshots.save({
          ...input,
          originWorkspacePath: snapshot.workspacePath,
          workspacePath: workspaceMcpKey(destinationPath),
        }).ref;
      });
    },
    resourceSnapshot(ref, path) {
      if (!snapshots) throw new Error("资源快照存储未配置");
      return snapshots.read(ref, path);
    },
    resolveResourceAttachments(refs, path) {
      if (
        !Array.isArray(refs) ||
        refs.length > 8 ||
        refs.some((ref) => typeof ref !== "string")
      )
        throw new Error("每条消息最多附加 8 个资源快照");
      return refs.map((ref) => {
        const snapshot = service.resourceSnapshot(ref, path);
        if (snapshot.originWorkspacePath && snapshot.draftRequestId)
          return snapshot;
        options.source(snapshot.serverId, path);
        if (!options.enabled(snapshot.serverId, path))
          throw new Error("此范围的 MCP 资源能力已禁用");
        return snapshot;
      });
    },
    setResourcesEnabled: options.setEnabled,
  };
  function tools(
    path: string | undefined,
    sources: ResourceSource[]
  ): ToolDefinition[] {
    const servers = sources.filter(
      (source) =>
        source.manager
          .states()
          .find((state) => state.serverId === source.config.id)?.protocol
          ?.capabilities.resources && options.enabled(source.config.id, path)
    );
    if (!servers.length) return [];
    const op = (context: ToolExecutionContext): McpOperationOptions => ({
      timeout: 30_000,
      signal: context.signal,
      elicit: context.requestMcpElicitation,
      owner: {
        taskId: context.taskId,
        ...(context.executorId ? { subagentId: context.executorId } : {}),
        operationId: context.toolCallId ?? randomUUID(),
        generation: 0,
      },
    });
    const wrap =
      (
        execute: (
          input: Record<string, unknown>,
          context: ToolExecutionContext
        ) => Promise<import("@codexlike/agent-core").ToolResult>
      ) =>
      async (args: unknown, context: ToolExecutionContext) => {
        try {
          if (
            path &&
            workspaceMcpKey(context.workspacePath) !== workspaceMcpKey(path)
          )
            throw new Error("资源工具不属于此工作区");
          if (!args || typeof args !== "object" || Array.isArray(args))
            throw new Error("资源参数无效");
          return await execute(args as Record<string, unknown>, context);
        } catch (error) {
          return {
            isError: true,
            output: error instanceof Error ? error.message : "资源操作失败",
          };
        }
      };
    return [
      {
        name: "list_mcp_resources",
        description:
          "按需发现 MCP 资源。省略 serverId 列出服务器，传入 serverId 和 nextCursor 分页。",
        permission: "readonly",
        resultSnapshot: true,
        parameters: {
          type: "object",
          properties: {
            serverId: { type: "string" },
            cursor: { type: "string" },
          },
        },
        execute: wrap(async (input, context) => {
          const result =
            typeof input.serverId === "string"
              ? await service.listResources(
                  input.serverId,
                  context.workspacePath,
                  input.cursor as string | undefined,
                  op(context)
                )
              : servers
                  .filter((server) => {
                    try {
                      return options.enabled(
                        server.config.id,
                        context.workspacePath
                      );
                    } catch {
                      return false;
                    }
                  })
                  .map((server) => ({
                    serverId: server.config.id,
                    serverName: clean(server.config.name, server, path),
                    source: server.source,
                  }));
          return { isError: false, output: JSON.stringify(result) };
        }),
      },
      {
        name: "read_mcp_resource",
        description:
          "读取指定服务器的资源 URI；固定原次文本，可用 read_tool_result 分页回看。",
        permission: "readonly",
        resultSnapshot: true,
        parameters: {
          type: "object",
          properties: { serverId: { type: "string" }, uri: { type: "string" } },
          required: ["serverId", "uri"],
        },
        execute: wrap(async (input, context) => {
          if (
            typeof input.serverId !== "string" ||
            typeof input.uri !== "string"
          )
            throw new Error("缺少服务器或资源 URI");
          const result = await service.readResource(
            input.serverId,
            input.uri,
            context.workspacePath,
            op(context)
          );
          const output = JSON.stringify({
            serverId: input.serverId,
            uri: input.uri,
            text: result.content,
          });
          return {
            isError: false,
            output,
            captured: {
              output,
              completeness: result.completeness,
              ...(result.completeness === "source-limited"
                ? { sourceNote: "远端资源超过 1 MiB，保留前 1 MiB" }
                : {}),
            },
          };
        }),
      },
    ];
  }
  return { service, tools };
}
