import {
  createMcpResourceService,
  type McpResourceService,
  type ResourceSource,
} from "./mcp-resources";
import {
  createMcpManager,
  type McpDiscoveredTool,
  type McpManager,
  type McpServerConfig,
  type McpServerStatus,
  type McpServerState,
  type TimeoutOption,
} from "@codexlike/agent-core/node";
import type { ToolDefinition } from "@codexlike/agent-core";
import {
  workspaceMcpKey,
  type WorkspaceMcpStore,
  type WorkspaceMcpSnapshot,
} from "./workspace-mcp-store";

import type {
  McpStore,
  McpServerInput,
  McpServerUpdateInput,
} from "./mcp-store";

/** 设置页 server 卡片需要的工具视图（发现结果 + 启停状态） */
export interface McpToolView extends McpDiscoveredTool {
  enabled: boolean;
}

/** 设置页 server 卡片的完整视图（IPC 返回形状） */
export interface McpServerView {
  resourcesEnabled?: boolean;
  protocol?: McpServerState["protocol"];
  source?: "global" | "workspace";
  overridden?: boolean;
  /** 只保留 env / headers 名称；值均为空字符串，不代表实际凭据已清空。 */
  config: McpServerConfig;
  status: McpServerStatus;
  error: string | null;
  tools: McpToolView[];
}

export interface McpService extends McpResourceService {
  secretNames(workspacePath?: string): Promise<string[]>;
  setSecret(name: string, value: string, workspacePath?: string): Promise<void>;
  removeSecret(name: string, workspacePath?: string): Promise<void>;
  /** 全部 server 配置 + 连接状态 + 工具（含启停），设置页渲染用 */
  overview(
    workspacePath?: string
  ): Promise<{ servers: McpServerView[]; workspace?: WorkspaceMcpSnapshot }>;
  trustWorkspace(
    workspacePath: string,
    digest: string,
    accepted: boolean
  ): Promise<void>;
  /** 新增 server：保存配置并立即尝试连接（连接失败也算添加成功，状态可见可重连） */
  addServer(input: McpServerInput): Promise<McpServerView>;
  updateServer(id: string, input: McpServerUpdateInput): Promise<McpServerView>;
  /** 删除 server：断开连接并移除配置 */
  removeServer(id: string): Promise<void>;
  /** 手动重连（server 崩溃/启动失败后的显式入口；调用时也会惰性重连） */
  reconnect(id: string, workspacePath?: string): Promise<McpServerView>;
  /** 工具启停：省略路径只改全局；显式路径只改该工作区，失效时拒绝而不回退。 */
  setToolEnabled(
    toolName: string,
    enabled: boolean,
    workspacePath?: string
  ): Promise<void>;
  /**
   * 任务工具工厂：内置工具在前（同名优先），MCP 启用工具随后；
   * 交给 TaskManager 的 tools 选项，每条消息逐次解析。
   */
  taskTools(
    builtin?: ToolDefinition[],
    workspacePath?: string
  ): ToolDefinition[];
  /** 应用启动时连接全部配置；连接失败留状态，配置读取失败拒绝，由宿主捕获后建窗 */
  startup(): Promise<void>;
  /** 应用退出时断开全部子进程 */
  shutdown(): Promise<void>;
}

/**
 * MCP 装配服务：配置存储（mcp-store）+ 连接管理（agent-core McpManager）。
 * 配置与启停状态在内存缓存（McpManager 的 servers/disabledTools 是同步函数），
 * 任一写操作后从 store 重新加载。
 */
export function createMcpService(options: {
  store: McpStore;
  snapshotDir?: string;
  workspaceStore?: WorkspaceMcpStore;
  /**
   * MCP 工具调用超时毫秒（执行设置票 07）：静态值或逐次解析函数，透传
   * manager（函数形态由宿主注入设置缓存 resolver，保存后对下一次调用生效）
   */
  callTimeoutMs?: TimeoutOption;
  /** MCP 连接建立超时毫秒：语义同上，对下一次连接（含惰性重连）生效 */
  connectTimeoutMs?: TimeoutOption;
}): McpService {
  const { store } = options;

  let configs: McpServerConfig[] = [];
  let declarations: McpServerConfig[] = [];
  const configErrors = new Map<string, string>();
  let disabledTools = new Set<string>();
  const workspaces = new Map<
    string,
    { snapshot: WorkspaceMcpSnapshot; manager: McpManager }
  >();
  function workspace(path: string) {
    const snapshot = options.workspaceStore?.inspect(path);
    if (!snapshot) return undefined;
    let entry = workspaces.get(snapshot.workspacePath);
    if (!entry) {
      const created = { snapshot, manager: undefined as unknown as McpManager };
      created.manager = createMcpManager({
        redact: (text) =>
          options.workspaceStore?.redact(
            options.workspaceStore.redact(text),
            snapshot.workspacePath
          ) ?? text,
        servers: () =>
          created.snapshot.trusted && !created.snapshot.error
            ? created.snapshot.servers.flatMap((server) =>
                server.config ? [server.config] : []
              )
            : [],
        disabledTools: () =>
          (options.workspaceStore?.disabledTools() ?? [])
            .filter((name) => name.startsWith(snapshot.workspacePath + "\0"))
            .map((name) => name.slice(snapshot.workspacePath.length + 1)),
        callTimeoutMs: options.callTimeoutMs,
        connectTimeoutMs: options.connectTimeoutMs,
      });
      entry = created;
      workspaces.set(snapshot.workspacePath, entry);
    }
    entry.snapshot = snapshot;
    return entry;
  }
  function safeIdentity(value: unknown, path?: string) {
    if (!options.workspaceStore) return true;
    return (
      JSON.stringify(
        options.workspaceStore.redact(
          options.workspaceStore.redact(value),
          path
        )
      ) === JSON.stringify(value)
    );
  }
  function safeTools(selected: McpManager, path?: string): ToolDefinition[] {
    const counts = new Map<string, number>();
    for (const state of selected.states())
      for (const tool of state.tools)
        counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
    return selected
      .tools()
      .filter(
        (tool) => counts.get(tool.name) === 1 && safeIdentity(tool.name, path)
      );
  }

  const manager: McpManager = createMcpManager({
    redact: (text) => options.workspaceStore?.redact(text) ?? text,
    servers: () => configs,
    disabledTools: () => disabledTools,
    callTimeoutMs: options.callTimeoutMs,
    connectTimeoutMs: options.connectTimeoutMs,
  });

  async function reload(): Promise<void> {
    try {
      const snapshot = await store.snapshot();
      await options.workspaceStore?.prepare().catch(() => {});
      declarations = snapshot.servers;
      configErrors.clear();
      configs = declarations.flatMap((config) => {
        try {
          return [options.workspaceStore?.resolveConfig(config) ?? config];
        } catch (error) {
          configErrors.set(
            config.id,
            error instanceof Error ? error.message : "MCP 引用无效"
          );
          return [];
        }
      });
      disabledTools = new Set(snapshot.disabledTools);
    } catch (error) {
      // 配置不可读不是空配置：撤下工具并关闭旧连接，磁盘不动，错误交给设置页重试。
      configs = [];
      declarations = [];
      configErrors.clear();
      disabledTools.clear();
      await manager.close();
      throw error;
    }
  }

  async function viewOf(
    config: McpServerConfig,
    selected = manager,
    path?: string
  ): Promise<McpServerView> {
    if (selected === manager)
      config =
        declarations.find((declaration) => declaration.id === config.id) ??
        config;
    const inventory = selected.states().flatMap((state) => state.tools);
    const state = selected
      .states()
      .find((candidate) => candidate.serverId === config.id);
    const result: McpServerView = {
      config: {
        ...config,
        ...(config.headers
          ? {
              headers: Object.fromEntries(
                Object.keys(config.headers).map((key) => [key, ""])
              ),
            }
          : {}),
        env: Object.fromEntries(
          Object.keys(config.env).map((key) => [key, ""])
        ),
      },
      status: configErrors.has(config.id)
        ? "failed"
        : (state?.status ?? "disconnected"),
      ...(state?.protocol ? { protocol: state.protocol } : {}),
      error: state?.tools.some(
        (tool) =>
          inventory.filter((candidate) => candidate.name === tool.name).length >
          1
      )
        ? "MCP 工具规范化后撞名；请修改服务器或工具名称，冲突工具已停用"
        : (configErrors.get(config.id) ?? state?.error ?? null),
      tools: (state?.tools ?? [])
        .filter((tool) =>
          safeIdentity(
            {
              name: tool.name,
              originalName: tool.originalName,
              serverName: tool.serverName,
            },
            path
          )
        )
        .map((tool) => ({
          ...tool,
          enabled: !disabledTools.has(tool.name),
        })),
    };
    return options.workspaceStore?.redact(result, undefined, true) ?? result;
  }

  const resourceKey = (id: string) => "mcp-resources:" + id;
  function resourceSource(id: string, path?: string): ResourceSource {
    const entry = path ? workspace(path) : undefined;
    if (entry?.snapshot.error) throw new Error("工作区配置无效，无法访问资源");
    const declaration = entry?.snapshot.servers.find(
      (server) => server.id === id
    );
    if (declaration) {
      if (!entry!.snapshot.trusted) throw new Error("工作区配置尚未信任");
      if (!declaration.config)
        throw new Error(declaration.error ?? "工作区配置无效");
      return {
        config: declaration.config,
        manager: entry!.manager,
        source: "workspace",
      };
    }
    if (configErrors.has(id)) throw new Error(configErrors.get(id));
    const config = configs.find((server) => server.id === id);
    if (
      !config ||
      entry?.snapshot.servers.some((server) => server.name === config.name)
    )
      throw new Error("MCP 服务器不属于此工作区或已被覆盖");
    return { config, manager, source: "global" };
  }
  function resourcesEnabled(id: string, path?: string) {
    const source = resourceSource(id, path);
    return (
      !(
        path &&
        (options.workspaceStore?.disabledTools() ?? []).includes(
          workspaceMcpKey(path) + "\0" + resourceKey(id)
        )
      ) &&
      (source.source === "workspace" || !disabledTools.has(resourceKey(id)))
    );
  }
  const resource = createMcpResourceService({
    snapshotDir: options.snapshotDir,
    callTimeoutMs() {
      const timeout =
        typeof options.callTimeoutMs === "function"
          ? options.callTimeoutMs()
          : options.callTimeoutMs;
      return typeof timeout === "number" &&
        Number.isFinite(timeout) &&
        timeout > 0
        ? timeout
        : 30_000;
    },
    async prepare(path) {
      await options.workspaceStore?.prepare(path).catch(() => {});
    },
    redact(value, path) {
      return (
        options.workspaceStore?.redact(
          options.workspaceStore.redact(value),
          path
        ) ?? value
      );
    },
    reload,
    source: resourceSource,
    enabled: resourcesEnabled,
    async setEnabled(id, enabled, path) {
      await reload();
      resourceSource(id, path);
      if (path) {
        if (!options.workspaceStore) throw new Error("工作区偏好不可用");
        options.workspaceStore.setToolEnabled(
          workspaceMcpKey(path) + "\0" + resourceKey(id),
          enabled
        );
      } else {
        await store.setToolEnabled(resourceKey(id), enabled);
        await reload();
      }
    },
  });
  return {
    async secretNames(path) {
      if (!options.workspaceStore) throw new Error("私有凭据存储不可用");
      await options.workspaceStore.prepare(path);
      return options.workspaceStore.secretNames(path);
    },
    async setSecret(name, value, path) {
      if (!options.workspaceStore) throw new Error("私有凭据存储不可用");
      await options.workspaceStore.setSecret(name, value, path);
      if (path) {
        const entry = workspace(path);
        if (entry) await entry.manager.close();
      } else {
        await reload();
        await manager.close();
      }
    },
    async removeSecret(name, path) {
      if (!options.workspaceStore) throw new Error("私有凭据存储不可用");
      await options.workspaceStore.removeSecret(name, path);
      if (path) {
        const entry = workspace(path);
        if (entry) await entry.manager.close();
      } else {
        await reload();
        await manager.close();
      }
    },
    ...resource.service,
    async overview(workspacePath) {
      if (workspacePath)
        await options.workspaceStore?.prepare(workspacePath).catch(() => {});
      await reload();
      const entry = workspacePath ? workspace(workspacePath) : undefined;
      const overrides = new Set(
        entry?.snapshot.servers.map((server) => server.name)
      );
      const servers: McpServerView[] = await Promise.all(
        declarations.map(async (config) => ({
          ...(await viewOf(config)),
          source: "global" as const,
          resourcesEnabled:
            !disabledTools.has(resourceKey(config.id)) &&
            !(
              workspacePath &&
              (options.workspaceStore?.disabledTools() ?? []).includes(
                workspaceMcpKey(workspacePath) + "\0" + resourceKey(config.id)
              )
            ),
          overridden: overrides.has(config.name) || !!entry?.snapshot.error,
        }))
      );
      if (entry)
        for (const declaration of entry.snapshot.servers) {
          const config = declaration.config ?? {
            id: declaration.id,
            name: declaration.name,
            command: "",
            args: [],
            env: {},
          };
          const view = await viewOf(
            declaration.displayConfig ?? config,
            entry.manager,
            workspacePath
          );
          const disabled = new Set(options.workspaceStore?.disabledTools());
          view.tools = view.tools.map((tool) => ({
            ...tool,
            enabled: !disabled.has(
              entry.snapshot.workspacePath + "\0" + tool.name
            ),
          }));
          servers.push({
            ...view,
            source: "workspace",
            resourcesEnabled: !(
              options.workspaceStore?.disabledTools() ?? []
            ).includes(
              entry.snapshot.workspacePath + "\0" + resourceKey(config.id)
            ),
            overridden: false,
            error: declaration.error ?? view.error,
          });
        }
      const result = {
        servers,
        ...(entry
          ? {
              workspace: {
                ...entry.snapshot,
                servers: entry.snapshot.servers.map((server) => ({
                  name: server.name,
                  id: server.id,
                  error: server.error,
                  config: server.displayConfig ?? null,
                })),
              },
            }
          : {}),
      };
      return (
        options.workspaceStore?.redact(
          options.workspaceStore.redact(result, undefined, true),
          workspacePath,
          true
        ) ?? result
      );
    },

    async trustWorkspace(path, digest, accepted) {
      if (!options.workspaceStore) throw new Error("工作区配置不可用");
      await options.workspaceStore.prepare(path).catch(() => {});
      options.workspaceStore.trust(path, digest, accepted);
      const entry = workspace(path)!;
      await entry.manager.close();
      if (accepted)
        await Promise.all(
          entry.snapshot.servers.flatMap((server) =>
            server.config ? [entry.manager.connect(server.id)] : []
          )
        );
    },

    async addServer(input) {
      // 先确认原配置可读，不能在读取失败时以空缓存继续修改。
      await reload();
      const config = await store.createServer(input);
      await reload();
      await manager.connect(config.id); // 立即连接；失败状态可见
      return viewOf(config);
    },

    async updateServer(id, input) {
      await reload();
      const toolNames =
        manager
          .states()
          .find((state) => state.serverId === id)
          ?.tools.map((tool) => tool.name) ?? [];
      const config = await store.updateServer(id, input, toolNames);
      await manager.disconnect(id);
      await reload();
      await manager.connect(id);
      return viewOf(config);
    },

    async removeServer(id) {
      await reload();
      await manager.disconnect(id);
      await store.removeServer(id);
      await reload();
    },

    async reconnect(id, workspacePath) {
      await reload();
      if (workspacePath)
        await options.workspaceStore?.prepare(workspacePath).catch(() => {});
      const entry = workspacePath ? workspace(workspacePath) : undefined;
      if (entry?.snapshot.servers.some((server) => server.id === id)) {
        if (!entry.snapshot.trusted || entry.snapshot.error)
          throw new Error("请先确认信任工作区配置");
        const config = entry.snapshot.servers.find(
          (server) => server.id === id
        )?.config;
        if (!config) throw new Error("工作区配置无效");
        await entry.manager.connect(id);
        const display =
          entry.snapshot.servers.find((server) => server.id === id)
            ?.displayConfig ?? config;
        const result = await viewOf(display, entry.manager, workspacePath);
        return (
          options.workspaceStore?.redact(
            options.workspaceStore.redact(result, undefined, true),
            workspacePath,
            true
          ) ?? result
        );
      }
      await manager.connect(id);
      const config = configs.find((server) => server.id === id);
      if (config === undefined) {
        throw new Error(`MCP server ${id} 不存在`);
      }
      return viewOf(config);
    },

    async setToolEnabled(toolName, enabled, workspacePath) {
      await reload();
      const entry = workspacePath ? workspace(workspacePath) : undefined;
      if (workspacePath !== undefined) {
        if (
          !entry?.snapshot.trusted ||
          !entry.manager
            .states()
            .some((state) => state.tools.some((tool) => tool.name === toolName))
        )
          throw new Error("工作区工具不可用，请重新检视配置；未修改全局开关");
        options.workspaceStore!.setToolEnabled(
          entry.snapshot.workspacePath + "\0" + toolName,
          enabled
        );
        return;
      }
      await store.setToolEnabled(toolName, enabled);
      await reload();
    },

    taskTools(builtin = [], workspacePath) {
      const entry = workspacePath ? workspace(workspacePath) : undefined;
      const shadowed = new Set(
        entry?.snapshot.servers.map((server) => server.name)
      );
      const globalIds = new Set(
        configs
          .filter((config) => !shadowed.has(config.name))
          .map((config) => config.id)
      );
      const allowedNames = new Set(
        manager
          .states()
          .filter((state) => globalIds.has(state.serverId))
          .flatMap((state) => state.tools.map((tool) => tool.name))
      );
      const globalTools = entry?.snapshot.error
        ? []
        : safeTools(manager, workspacePath).filter((tool) =>
            allowedNames.has(tool.name)
          );
      const workspaceTools =
        entry?.snapshot.trusted && !entry.snapshot.error
          ? safeTools(entry.manager, workspacePath)
          : [];
      const sources: ResourceSource[] = [];
      for (const config of [
        ...configs,
        ...(entry?.snapshot.servers.flatMap((server) =>
          server.config ? [server.config] : []
        ) ?? []),
      ]) {
        try {
          sources.push(resourceSource(config.id, workspacePath));
        } catch {
          /* Denied sources are never fallback candidates. */
        }
      }
      const resourceTools = resource.tools(workspacePath, sources);
      const mcpTools = [...globalTools, ...workspaceTools, ...resourceTools];
      const names = new Set(builtin.map((tool) => tool.name));
      const builtinConflict = mcpTools.find((tool) => names.has(tool.name));
      if (builtinConflict)
        throw new Error(
          `MCP 工具 ${builtinConflict.name} 与内置工具撞名，已拒绝选择来源`
        );
      const counts = new Map<string, number>();
      for (const tool of mcpTools)
        counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
      const approvedDigest = entry?.snapshot.digest;
      return [
        ...builtin,
        ...mcpTools
          .filter(
            (tool) => !names.has(tool.name) && counts.get(tool.name) === 1
          )
          .map<ToolDefinition>((tool) => ({
            ...tool,
            ...(options.workspaceStore?.redact(
              options.workspaceStore.redact({
                description: tool.description,
                parameters: tool.parameters,
              }),
              workspacePath
            ) ?? {}),
            async execute(args, context) {
              if (
                workspacePath &&
                workspaceMcpKey(context.workspacePath) !==
                  workspaceMcpKey(workspacePath)
              )
                return { isError: true, output: "MCP 工具不属于此工作区" };
              const current = workspacePath
                ? workspace(workspacePath)
                : undefined;
              if (
                workspaceTools.includes(tool) &&
                (!current?.snapshot.trusted ||
                  current.snapshot.digest !== approvedDigest)
              )
                return { isError: true, output: "工作区配置已变化或尚未信任" };
              try {
                const result = await tool.execute(args, context);
                if (resourceTools.includes(tool)) return result;
                return (
                  options.workspaceStore?.redact(
                    options.workspaceStore.redact(result),
                    workspacePath
                  ) ?? result
                );
              } catch {
                return {
                  isError: true,
                  output: "MCP 工具调用失败；请检查服务器状态",
                };
              }
            },
          })),
      ];
    },

    async startup() {
      await reload();
      await Promise.all(configs.map((config) => manager.connect(config.id)));
      await Promise.all(
        (options.workspaceStore?.workspaces() ?? []).map(async (path) => {
          await options.workspaceStore?.prepare(path).catch(() => {});
          const entry = workspace(path)!;
          if (entry.snapshot.trusted && !entry.snapshot.error)
            await Promise.all(
              entry.snapshot.servers.flatMap((server) =>
                server.config ? [entry.manager.connect(server.id)] : []
              )
            );
        })
      );
    },

    async shutdown() {
      await manager.close();
      await Promise.all(
        [...workspaces.values()].map((entry) => entry.manager.close())
      );
    },
  };
}
