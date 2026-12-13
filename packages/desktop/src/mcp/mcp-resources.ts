import { McpUriTemplate } from "@codexlike/agent-core/node";
import { validateResourcePng } from "./resource-binary";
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
  type McpListenOptions,
  type McpOperationOptions,
  type McpServerConfig,
} from "@codexlike/agent-core/node";
import {
  createResourceSnapshotStore,
  resourceTextWithin,
  RESOURCE_SNAPSHOT_BYTES,
  type McpResourcePage,
} from "./resource-snapshots";
import { workspaceMcpKey, mcpConfigIdentity } from "./workspace-mcp-store";

export interface ResourceSource {
  config: McpServerConfig;
  manager: McpManager;
  source: "global" | "workspace";
}
export interface McpResourceTemplateInfo {
  uriTemplate: string;
  name: string;
  description?: string;
}
export type McpCompletionReference =
  { type: "ref/resource"; uri: string } | { type: "ref/prompt"; name: string };
export interface McpArgumentCompletion {
  values: string[];
  total?: number;
  hasMore?: boolean;
}
export interface McpPromptInfo {
  name: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}
export interface McpResourceService {
  listPrompts(
    id: string,
    path?: string,
    cursor?: string,
    op?: McpOperationOptions
  ): Promise<{ prompts: McpPromptInfo[]; nextCursor?: string }>;
  previewPrompt(
    id: string,
    name: string,
    args: Record<string, string>,
    path: string,
    op?: McpOperationOptions,
    draftRequestId?: string
  ): Promise<McpResourceAttachment>;
  setPromptsEnabled(id: string, enabled: boolean, path?: string): Promise<void>;
  listenResources(
    id: string,
    uris: string[],
    path: string,
    options: McpListenOptions
  ): Promise<void>;
  setSubscriptionsEnabled(
    id: string,
    enabled: boolean,
    path?: string
  ): Promise<void>;
  attachResourceTemplate(
    id: string,
    uriTemplate: string,
    args: Record<string, string>,
    path: string,
    op?: McpOperationOptions,
    draftRequestId?: string
  ): Promise<McpResourceAttachment>;

  listResourceTemplates(
    id: string,
    path?: string,
    cursor?: string,
    op?: McpOperationOptions
  ): Promise<{
    resourceTemplates: McpResourceTemplateInfo[];
    nextCursor?: string;
  }>;
  completeArgument(
    id: string,
    ref: McpCompletionReference,
    argument: { name: string; value: string },
    args: Record<string, string>,
    path?: string,
    op?: McpOperationOptions
  ): Promise<McpArgumentCompletion>;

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
    binaries?: McpResourceAttachment["binaries"];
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
  promptsEnabled(id: string, path?: string): boolean;
  setPromptsEnabled(id: string, enabled: boolean, path?: string): Promise<void>;
  setEnabled(id: string, enabled: boolean, path?: string): Promise<void>;
  subscriptionsEnabled(id: string, path?: string): boolean;
  setSubscriptionsEnabled(
    id: string,
    enabled: boolean,
    path?: string
  ): Promise<void>;
}) {
  const listeners = new Set<{
    id: string;
    path: string;
    controller: AbortController;
  }>();
  function stop(id?: string, path?: string) {
    for (const listener of listeners)
      if (
        (!id || listener.id === id) &&
        (!path || workspaceMcpKey(listener.path) === workspaceMcpKey(path))
      )
        listener.controller.abort(new Error("资源订阅已停止"));
  }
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
  function safeIdentity(value: string, source: ResourceSource, path?: string) {
    if (clean(value, source, path) !== value) return false;
    try {
      const decoded = decodeURIComponent(value);
      return clean(decoded, source, path) === decoded;
    } catch {
      return true;
    }
  }
  function stringArguments(value: unknown): value is Record<string, string> {
    return (
      !!value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length <= 100 &&
      Object.entries(value).every(
        ([key, item]) =>
          key.length <= 256 && typeof item === "string" && item.length <= 8192
      )
    );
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
  function available(id: string, path?: string, prompt = false) {
    const source = options.source(id, path);
    if (
      !(prompt ? options.promptsEnabled(id, path) : options.enabled(id, path))
    )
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
    const prompt =
      method.startsWith("prompts/") ||
      (method === "completion/complete" &&
        (params.ref as McpCompletionReference).type === "ref/prompt");
    const source = available(id, path, prompt);
    if (
      !source.manager.states().find((state) => state.serverId === id)?.protocol
        ?.capabilities[
        method === "completion/complete"
          ? "completions"
          : prompt
            ? "prompts"
            : "resources"
      ]
    )
      throw new Error("服务器未声明资源能力");
    if (method === "completion/complete") {
      const ref = params.ref as McpCompletionReference;
      const capabilities = source.manager
        .states()
        .find((state) => state.serverId === id)?.protocol?.capabilities;
      if (!capabilities?.[ref.type === "ref/prompt" ? "prompts" : "resources"])
        throw new Error("服务器未声明补全引用所属能力");
    }
    op.signal?.throwIfAborted();
    for (const value of [
      params.uri,
      params.name,
      params.cursor,
      params.ref && typeof params.ref === "object"
        ? ((params.ref as Record<string, unknown>).uri ??
          (params.ref as Record<string, unknown>).name)
        : undefined,
    ])
      if (typeof value === "string" && !safeIdentity(value, source, path))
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
        const current = available(id, path, prompt);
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
      if (prompt) {
        const current = available(id, path, true);
        if (
          current.manager !== source.manager ||
          source.manager.generation(id) !== generation
        )
          throw new Error("提示来源已变化，已丢弃迟到结果");
      }
      return { result, source, generation };
    } finally {
      if (ownedBudget) budget.dispose();
    }
  }
  const service: McpResourceService = {
    setPromptsEnabled: options.setPromptsEnabled,
    async listPrompts(id, path, cursor, op) {
      if (
        cursor !== undefined &&
        (typeof cursor !== "string" || cursor.length > 8192)
      )
        throw new Error("提示游标无效");
      const { result, source } = await request(
        id,
        path,
        "prompts/list",
        cursor ? { cursor } : {},
        op
      );
      if (!Array.isArray(result.prompts) || result.prompts.length > 1000)
        throw new Error("提示列表无效");
      const prompts = result.prompts.map((raw: unknown): McpPromptInfo => {
        if (
          !raw ||
          typeof raw !== "object" ||
          !("name" in raw) ||
          typeof raw.name !== "string" ||
          !raw.name ||
          raw.name.length > 8192 ||
          !safeIdentity(raw.name, source, path)
        )
          throw new Error("提示标识无效");
        const value = raw as McpPromptInfo;
        if (
          value.description !== undefined &&
          (typeof value.description !== "string" ||
            value.description.length > 8192)
        )
          throw new Error("提示说明无效");
        if (
          value.arguments !== undefined &&
          (!Array.isArray(value.arguments) ||
            value.arguments.length > 100 ||
            value.arguments.some(
              (arg) =>
                !arg ||
                typeof arg.name !== "string" ||
                !arg.name ||
                arg.name.length > 256 ||
                (arg.required !== undefined &&
                  typeof arg.required !== "boolean")
            ))
        )
          throw new Error("提示参数无效");
        if (
          value.arguments?.some((arg) => !safeIdentity(arg.name, source, path))
        )
          throw new Error("提示参数标识含有私有凭据");
        return clean(value, source, path);
      });
      if (
        result.nextCursor !== undefined &&
        (typeof result.nextCursor !== "string" ||
          result.nextCursor.length > 8192 ||
          !safeIdentity(result.nextCursor, source, path))
      )
        throw new Error("提示游标无效");
      return {
        prompts,
        ...(typeof result.nextCursor === "string"
          ? { nextCursor: result.nextCursor }
          : {}),
      };
    },
    async previewPrompt(id, name, args, path, op, draftRequestId) {
      if (!snapshots) throw new Error("提示快照存储未配置");
      if (
        typeof name !== "string" ||
        !name ||
        name.length > 8192 ||
        !stringArguments(args)
      )
        throw new Error("提示参数无效");
      const { result, source } = await request(
        id,
        path,
        "prompts/get",
        { name, arguments: args },
        op
      );
      if (
        !Array.isArray(result.messages) ||
        !result.messages.length ||
        result.messages.length > 1000
      )
        throw new Error("提示消息无效");
      const content = result.messages
        .map((raw: unknown) => {
          const message = raw as {
            role?: string;
            content?: {
              type?: string;
              text?: string;
              resource?: { uri?: string; mimeType?: string; text?: string };
            };
          } | null;
          if (!message || !["user", "assistant"].includes(message.role ?? ""))
            throw new Error("不支持的提示角色");
          const block = message.content;
          let text: string;
          if (block?.type === "text" && typeof block.text === "string")
            text = block.text;
          else if (
            block?.type === "resource" &&
            typeof block.resource?.uri === "string" &&
            typeof block.resource.text === "string" &&
            safeIdentity(block.resource.uri, source, path)
          )
            text = `嵌入资源 ${block.resource.uri} (${block.resource.mimeType ?? "text"})\n${block.resource.text}`;
          else
            throw new Error("提示包含不支持的图像、音频或二进制资源，无法发送");
          return `[${message.role}]\n${clean(text, source, path)}`;
        })
        .join("\n\n");
      const originalBytes = Buffer.byteLength(content);
      if (originalBytes > RESOURCE_SNAPSHOT_BYTES)
        throw new Error("提示超过 1 MiB 预算，无法完整预览或发送");
      return snapshots.save({
        kind: "prompt",
        promptName: name,
        serverId: id,
        serverName: clean(source.config.name, source, path),
        source: source.source,
        uri: `mcp-prompt:${name}`,
        content,
        originalBytes,
        completeness: "complete",
        workspacePath: workspaceMcpKey(path),
        ...(draftRequestId ? { draftRequestId } : {}),
      });
    },
    async listenResources(id, uris, path, listenOptions) {
      if (
        !Array.isArray(uris) ||
        uris.length > 1000 ||
        uris.some((uri) => typeof uri !== "string" || !uri || uri.length > 8192)
      )
        throw new Error("订阅资源无效");
      await options.prepare?.(path);
      await options.reload();
      const source = available(id, path);
      const fingerprint = mcpConfigIdentity(source.config);
      const generation = source.manager.generation(id);
      const check = () => {
        const current = available(id, path);
        if (
          current.manager !== source.manager ||
          source.manager.generation(id) !== generation ||
          mcpConfigIdentity(current.config) !== fingerprint ||
          !options.subscriptionsEnabled(id, path)
        )
          throw new Error("资源订阅范围已失效或能力已禁用");
      };
      check();
      for (const uri of uris)
        if (!safeIdentity(uri, source, path))
          throw new Error("订阅标识含有私有凭据");
      const controller = new AbortController(),
        listener = { id, path, controller };
      listeners.add(listener);
      const signal = AbortSignal.any([listenOptions.signal, controller.signal]);
      const timer = setInterval(() => {
        try {
          check();
        } catch (error) {
          controller.abort(error);
        }
      }, 100);
      try {
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted();
          check();
          try {
            await source.manager.listen(
              id,
              { resourceSubscriptions: uris, resourcesListChanged: true },
              {
                ...listenOptions,
                signal,
                onNotification: (event) => {
                  try {
                    check();
                    signal.throwIfAborted();
                  } catch (error) {
                    controller.abort(error);
                    return;
                  }
                  // Never rewrite an identity echoed by a peer. Quarantine unsafe notifications.
                  if (
                    typeof event.params.uri === "string" &&
                    !safeIdentity(event.params.uri, source, path)
                  )
                    return;
                  listenOptions.onNotification({
                    method: event.method,
                    params:
                      event.method === "notifications/resources/updated"
                        ? { uri: event.params.uri }
                        : {},
                  });
                },
              }
            );
            return;
          } catch (error) {
            if (
              signal.aborted ||
              attempt >= 1 ||
              !isMcpReadTransportError(error)
            )
              throw failure(error, source, path);
          }
        }
      } finally {
        clearInterval(timer);
        listeners.delete(listener);
      }
    },
    async setSubscriptionsEnabled(id, enabled, path) {
      await options.setSubscriptionsEnabled(id, enabled, path);
      if (!enabled) stop(id, path);
    },
    async attachResourceTemplate(
      id,
      uriTemplate,
      args,
      path,
      op,
      draftRequestId
    ) {
      if (
        typeof uriTemplate !== "string" ||
        uriTemplate.length > 8192 ||
        !stringArguments(args)
      )
        throw new Error("资源模板参数无效");
      await options.prepare?.(path);
      await options.reload();
      const source = available(id, path);
      if (!safeIdentity(uriTemplate, source, path))
        throw new Error("资源模板标识含有私有凭据");
      return service.attachResource(
        id,
        new McpUriTemplate(uriTemplate).expand(args),
        path,
        op,
        draftRequestId
      );
    },
    async listResourceTemplates(id, path, cursor, op) {
      if (
        cursor !== undefined &&
        (typeof cursor !== "string" || cursor.length > 8192)
      )
        throw new Error("资源模板游标无效");
      const { result, source } = await request(
        id,
        path,
        "resources/templates/list",
        cursor ? { cursor } : {},
        op
      );
      if (
        !Array.isArray(result.resourceTemplates) ||
        result.resourceTemplates.length > 1000
      )
        throw new Error("资源模板列表无效");
      const resourceTemplates = result.resourceTemplates.flatMap(
        (raw: unknown) => {
          if (
            !raw ||
            typeof raw !== "object" ||
            !("uriTemplate" in raw) ||
            typeof raw.uriTemplate !== "string" ||
            !("name" in raw) ||
            typeof raw.name !== "string" ||
            raw.uriTemplate.length > 8192
          )
            throw new Error("资源模板无效");
          if (!safeIdentity(raw.uriTemplate, source, path)) return [];
          return [
            {
              uriTemplate: raw.uriTemplate,
              name: clean(raw.name, source, path),
              ...("description" in raw && typeof raw.description === "string"
                ? { description: clean(raw.description, source, path) }
                : {}),
            },
          ];
        }
      );
      if (
        result.nextCursor !== undefined &&
        (typeof result.nextCursor !== "string" ||
          result.nextCursor.length > 8192 ||
          !safeIdentity(result.nextCursor, source, path))
      )
        throw new Error("资源模板游标不安全");
      return {
        resourceTemplates,
        ...(typeof result.nextCursor === "string"
          ? { nextCursor: result.nextCursor }
          : {}),
      };
    },
    async completeArgument(id, ref, argument, args, path, op) {
      if (
        !ref ||
        !["ref/resource", "ref/prompt"].includes(ref.type) ||
        !(ref.type === "ref/resource"
          ? typeof ref.uri === "string" && !!ref.uri && ref.uri.length <= 8192
          : typeof ref.name === "string" &&
            !!ref.name &&
            ref.name.length <= 8192) ||
        typeof argument?.name !== "string" ||
        !argument.name ||
        argument.name.length > 256 ||
        typeof argument.value !== "string" ||
        argument.value.length > 8192 ||
        !stringArguments(args)
      )
        throw new Error("补全参数无效");
      const { result, source, generation } = await request(
        id,
        path,
        "completion/complete",
        {
          ref:
            ref.type === "ref/resource"
              ? { type: ref.type, uri: ref.uri }
              : { type: ref.type, name: ref.name },
          argument: { name: argument.name, value: argument.value },
          context: { arguments: args },
        },
        op
      );
      // Completion suggestions are ephemeral UI state, never migrate an old account's
      // candidates into a replacement declaration even when its ordinary read may drain.
      const current = available(id, path, ref.type === "ref/prompt");
      if (
        current.manager !== source.manager ||
        source.manager.generation(id) !== generation
      )
        throw new Error("补全来源已变化，已丢弃迟到结果");
      const completion = result.completion as McpArgumentCompletion | undefined;
      if (
        !completion ||
        !Array.isArray(completion.values) ||
        completion.values.length > 100 ||
        completion.values.some(
          (value) => typeof value !== "string" || value.length > 8192
        ) ||
        (completion.total !== undefined &&
          (!Number.isSafeInteger(completion.total) || completion.total < 0)) ||
        (completion.hasMore !== undefined &&
          typeof completion.hasMore !== "boolean")
      )
        throw new Error("补全结果无效");
      return {
        values: completion.values.filter((value) =>
          safeIdentity(value, source, path)
        ),
        ...(completion.total === undefined ? {} : { total: completion.total }),
        ...(completion.hasMore === undefined
          ? {}
          : { hasMore: completion.hasMore }),
      };
    },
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
        !safeIdentity(result.nextCursor, source, path)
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
      if (
        !Array.isArray(result.contents) ||
        !result.contents.length ||
        result.contents.length > 8
      )
        throw new Error("服务器未返回资源内容");
      const binaries: NonNullable<McpResourceAttachment["binaries"]> = [];
      const text = result.contents
        .map((raw: unknown) => {
          if (!raw || typeof raw !== "object") throw new Error("资源内容无效");
          if (
            "uri" in raw &&
            typeof raw.uri === "string" &&
            clean(raw.uri, source, path) !== raw.uri
          )
            throw new Error("资源内容标识含有私有凭据，已拒绝返回");
          if ("blob" in raw) {
            if (
              "text" in raw ||
              typeof raw.blob !== "string" ||
              raw.blob.length === 0 ||
              raw.blob.length % 4 !== 0 ||
              !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
                raw.blob
              )
            )
              throw new Error("二进制资源编码无效");
            if (raw.blob.length > Math.ceil(RESOURCE_SNAPSHOT_BYTES / 3) * 4)
              throw new Error("二进制资源超过 1 MiB 上限");
            const bytes = Buffer.from(raw.blob, "base64");
            if (bytes.length > RESOURCE_SNAPSHOT_BYTES)
              throw new Error("二进制资源超过 1 MiB 上限");
            if (bytes.toString("base64") !== raw.blob)
              throw new Error("二进制资源编码无效");
            const originalMimeType =
              "mimeType" in raw && typeof raw.mimeType === "string"
                ? raw.mimeType
                : "application/octet-stream";
            const mimeType = originalMimeType.toLowerCase();
            if (
              mimeType.length > 255 ||
              clean(originalMimeType, source, path) !== originalMimeType ||
              !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mimeType) ||
              clean(mimeType, source, path) !== mimeType
            )
              throw new Error("二进制资源类型无效");
            // Opaque bytes are never rewritten or decoded as text. Quarantine credential echoes.
            if (
              clean(bytes.toString("latin1"), source, path) !==
                bytes.toString("latin1") ||
              clean(raw.blob, source, path) !== raw.blob ||
              clean(bytes.toString("utf8"), source, path) !==
                bytes.toString("utf8")
            )
              throw new Error("二进制资源含有私有凭据，已拒绝返回");
            const imageTokens =
              mimeType === "image/png" ? validateResourcePng(bytes) : undefined;
            binaries.push({
              mimeType,
              base64: raw.blob,
              bytes: bytes.length,
              ...(imageTokens ? { imageTokens } : {}),
            });
            return "";
          }
          if (!("text" in raw) || typeof raw.text !== "string")
            throw new Error("资源内容无效");
          return clean(raw.text, source, path);
        })
        .join("\n\n");
      const originalBytes =
        Buffer.byteLength(text) +
        binaries.reduce((total, value) => total + value.bytes, 0);
      if (binaries.length && originalBytes > RESOURCE_SNAPSHOT_BYTES)
        throw new Error("二进制资源超过 1 MiB 上限");
      return {
        content: resourceTextWithin(text, RESOURCE_SNAPSHOT_BYTES),
        ...(binaries.length ? { binaries } : {}),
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
        if (
          !(snapshot.kind === "prompt"
            ? options.promptsEnabled(snapshot.serverId, sourcePath)
            : options.enabled(snapshot.serverId, sourcePath))
        )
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
        if (
          !(snapshot.kind === "prompt"
            ? options.promptsEnabled(snapshot.serverId, path)
            : options.enabled(snapshot.serverId, path))
        )
          throw new Error("此范围的 MCP 资源能力已禁用");
        return snapshot;
      });
    },
    async setResourcesEnabled(id, enabled, path) {
      await options.setEnabled(id, enabled, path);
      if (!enabled) stop(id, path);
    },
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
      executorSignal: context.mcpSessionSignal ?? context.signal,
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
            ...(result.binaries
              ? {
                  attachments: result.binaries.map(({ mimeType, bytes }) => ({
                    mimeType,
                    bytes,
                    status: "二进制未作为模型输入；请由用户附加固定快照",
                  })),
                }
              : {}),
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
  return { service, tools, close: () => stop() };
}
