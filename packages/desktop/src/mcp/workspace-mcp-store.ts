import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { McpServerConfig } from "@codexlike/agent-core";
import { readJsonFile, writeJsonFile } from "../storage/json-file";
import type { SafeStorageLike } from "../profiles/profile-store";
import { createMcpSecretStore } from "./mcp-secret-store";
import { validateMcpServerInput } from "./mcp-store";

export interface WorkspaceMcpDeclaration {
  name: string;
  id: string;
  config: McpServerConfig | null;
  error: string | null;
  displayConfig?: McpServerConfig | null;
  approved?: boolean;
}
export interface WorkspaceMcpSnapshot {
  workspacePath: string;
  digest: string;
  trusted: boolean;
  error: string | null;
  servers: WorkspaceMcpDeclaration[];
  /** Previously observed names remain barriers after a declaration/file is deleted. */
  shadowedNames?: string[];
}
interface State {
  trusted: Record<string, string>;
  disabledTools: string[];
  approved?: Record<string, Record<string, string>>;
  shadows?: Record<string, string[]>;
}

/** Canonical runtime directory, never project/origin identity. */
export function workspaceMcpKey(path: string): string {
  let canonical = resolve(path);
  try {
    canonical = realpathSync.native(canonical);
  } catch {
    /* A draft directory may not exist yet. */
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}
/** Stable semantic identity: arrays retain order, object property order does not. */
export function mcpConfigIdentity(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => a.localeCompare(b))
        )
      : item
  );
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Disk declarations remain the authority; this file stores only content approvals and local preferences. */
export function createWorkspaceMcpStore(options: {
  dir: string;
  safeStorage?: SafeStorageLike;
}) {
  const secrets = createMcpSecretStore(options);
  const owner = (path?: string) =>
    path === undefined ? "global" : workspaceMcpKey(path);
  const sensitive = new Map<string, Set<string>>();
  const observed = new Map<string, Set<string>>();
  const file = join(options.dir, "mcp-workspace-state.json");
  const load = (): State =>
    readJsonFile(file, { trusted: {}, disabledTools: [] });
  function expandDeclaration(value: Record<string, unknown>, path?: string) {
    const scope = owner(path);
    const privateValues = new Set([
      ...(sensitive.get(scope) ?? []),
      ...secrets.values(scope),
    ]);
    sensitive.set(scope, privateValues);
    function expand(text: string): string {
      const expanded = text.replace(/\$\{([^}]*)\}/g, (_match, key: string) => {
        if (!/^(?:secret:)?[A-Za-z_][A-Za-z0-9_]*$/.test(key))
          throw new Error(
            "无效的 MCP 引用；仅支持 ${ENV_NAME} 和 ${secret:NAME}"
          );
        const replacement = key.startsWith("secret:")
          ? secrets.resolve(scope, key.slice(7))
          : process.env[key];
        if (replacement === undefined)
          throw new Error(
            `缺少${key.startsWith("secret:") ? "工作区私有凭据" : "环境变量"}引用 ${key}`
          );
        privateValues.add(replacement);
        return replacement;
      });
      if (expanded.includes("${")) throw new Error("无效或嵌套的 MCP 引用");
      return expanded;
    }
    const declaration = value;
    const expanded = { ...declaration };
    for (const key of ["command", "url"])
      if (typeof expanded[key] === "string")
        expanded[key] = expand(expanded[key] as string);
    if (Array.isArray(expanded.args))
      expanded.args = expanded.args.map((arg) =>
        typeof arg === "string" ? expand(arg) : arg
      );
    for (const key of ["env", "headers"]) {
      const map = expanded[key];
      if (map && typeof map === "object" && !Array.isArray(map))
        expanded[key] = Object.fromEntries(
          Object.entries(map).map(([name, value]) => [
            name,
            typeof value === "string" ? expand(value) : value,
          ])
        );
    }
    return expanded;
  }
  function inspect(path: string): WorkspaceMcpSnapshot {
    const workspacePath = workspaceMcpKey(path);
    const state = load();
    const shadows =
      observed.get(workspacePath) ??
      new Set(state.shadows?.[workspacePath] ?? []);
    observed.set(workspacePath, shadows);
    const result: WorkspaceMcpSnapshot = {
      workspacePath,
      digest: "",
      trusted: false,
      error: null,
      servers: [],
      shadowedNames: [...shadows],
    };
    let raw: string;
    try {
      raw = readFileSync(join(workspacePath, ".mcp.json"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        result.error = "无法读取工作区 .mcp.json";
      else if (load().trusted[workspacePath])
        result.error =
          "已信任的工作区 .mcp.json 已删除；请恢复配置或拒绝原信任";
      if (shadows.size) result.error ??= "工作区 .mcp.json 已删除；请恢复配置";
      result.servers = [...shadows].map((name) => ({
        name,
        id: `workspace-${hash(workspacePath + "\0" + name)}`,
        config: null,
        error: result.error,
      }));
      return result;
    }
    result.digest = hash(raw);
    try {
      let document: unknown;
      try {
        document = JSON.parse(raw);
      } catch {
        // Node syntax errors can quote the source, including literal credentials.

        throw new Error(
          "工作区 .mcp.json JSON 语法无效，请检查引号、逗号和括号"
        );
      }
      if (
        !document ||
        typeof document !== "object" ||
        !("mcpServers" in document) ||
        !document.mcpServers ||
        typeof document.mcpServers !== "object" ||
        Array.isArray(document.mcpServers)
      )
        throw new Error(".mcp.json 的 mcpServers 必须是对象");
      for (const [name, value] of Object.entries(document.mcpServers)) {
        shadows.add(name);
        const id = `workspace-${hash(workspacePath + "\0" + name)}`;
        try {
          if (!value || typeof value !== "object" || Array.isArray(value))
            throw new Error("服务器声明必须是对象");
          const declaration = value as Record<string, unknown>;
          const expanded = expandDeclaration(declaration, workspacePath);
          const config = {
            ...validateMcpServerInput({ ...expanded, name }),
            id,
            cwd: workspacePath,
          };
          for (const value of [
            ...Object.values(config.env),
            ...Object.values(config.headers ?? {}),
          ])
            sensitive.get(workspacePath)!.add(value);
          const displayConfig = {
            ...config,
            command:
              typeof declaration.command === "string"
                ? declaration.command
                : "",
            args: Array.isArray(declaration.args) ? declaration.args : [],
            ...(typeof declaration.url === "string"
              ? { url: declaration.url }
              : {}),
            env: Object.fromEntries(
              Object.keys(config.env).map((key) => [key, ""])
            ),
            ...(config.headers
              ? {
                  headers: Object.fromEntries(
                    Object.keys(config.headers).map((key) => [key, ""])
                  ),
                }
              : {}),
          };
          result.servers.push({ name, id, config, displayConfig, error: null });
        } catch (error) {
          result.servers.push({
            name,
            id,
            config: null,
            error: [...(sensitive.get(workspacePath) ?? [])]
              .filter(Boolean)
              .reduce(
                (message, value) => message.split(value).join("[已遮蔽]"),
                error instanceof Error ? error.message : "服务器配置无效"
              ),
          });
        }
      }
      result.digest = hash(
        mcpConfigIdentity(document) +
          "\0" +
          mcpConfigIdentity(
            [...result.servers].sort((a, b) => a.name.localeCompare(b.name))
          )
      );
      result.trusted = state.trusted[workspacePath] === result.digest;
      for (const server of result.servers)
        server.approved =
          result.trusted ||
          (!!server.config &&
            state.approved?.[workspacePath]?.[server.name] ===
              hash(mcpConfigIdentity(server.config)));
      result.shadowedNames = [...shadows];
    } catch (error) {
      result.error =
        error instanceof Error ? error.message : "工作区配置 JSON 无效";
      result.servers = [...shadows].map((name) => ({
        name,
        id: `workspace-${hash(workspacePath + "\0" + name)}`,
        config: null,
        error: result.error,
      }));
    }
    const names = [...shadows].sort();
    if (
      mcpConfigIdentity(names) !==
      mcpConfigIdentity([...(state.shadows?.[workspacePath] ?? [])].sort())
    ) {
      const current = load();
      current.shadows ??= {};
      current.shadows[workspacePath] = names;
      writeJsonFile(file, current);
    }
    return result;
  }
  return {
    inspect,
    resolveConfig(config: McpServerConfig) {
      return {
        ...validateMcpServerInput(
          expandDeclaration(config as unknown as Record<string, unknown>)
        ),
        id: config.id,
      };
    },
    prepare(path?: string) {
      return secrets.prepare(owner(path));
    },
    secretNames(path?: string) {
      return secrets.names(owner(path));
    },
    setSecret(name: string, value: string, path?: string) {
      return secrets.set(owner(path), name, value);
    },
    removeSecret(name: string, path?: string) {
      return secrets.remove(owner(path), name);
    },
    redact<T>(value: T, path?: string, preserveIdentity = false): T {
      const values = [
        ...secrets.values(owner(path)),
        ...(sensitive.get(owner(path)) ?? []),
      ]
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);
      const clean = (text: string) =>
        values.reduce(
          (result, secret) => result.split(secret).join("[已遮蔽]"),
          text
        );
      const redacted = JSON.parse(
        JSON.stringify(value, (_key, item) =>
          typeof item === "string" ? clean(item) : item
        )
      ) as T;
      if (preserveIdentity) {
        // Restore only identities authored by this host, never arbitrary peer metadata/schema fields.
        const restore = (original: unknown, target: unknown) => {
          if (
            !original ||
            !target ||
            typeof original !== "object" ||
            typeof target !== "object"
          )
            return;
          const source = original as Record<string, unknown>,
            result = target as Record<string, unknown>;
          for (const key of ["workspacePath", "digest"])
            if (key in source) result[key] = source[key];
          if (source.config && result.config) {
            const config = source.config as Record<string, unknown>,
              display = result.config as Record<string, unknown>;
            for (const key of ["id", "name", "cwd"])
              if (key in config) display[key] = config[key];
          }
          if (Array.isArray(source.servers) && Array.isArray(result.servers))
            source.servers.forEach((server, index) => {
              const displayed = (result.servers as Record<string, unknown>[])[
                index
              ]!;
              for (const key of ["id", "name"])
                if (key in server) displayed[key] = server[key];
              restore(server, displayed);
            });
          if (Array.isArray(source.tools) && Array.isArray(result.tools))
            source.tools.forEach((tool, index) => {
              const displayed = (result.tools as Record<string, unknown>[])[
                index
              ]!;
              for (const key of [
                "serverId",
                "serverName",
                "originalName",
                "name",
              ])
                if (key in tool) displayed[key] = tool[key];
            });
          if (source.workspace) restore(source.workspace, result.workspace);
        };
        restore(value, redacted);
      }
      return redacted;
    },
    trust(path: string, digest: string, accepted: boolean) {
      const snapshot = inspect(path);
      if (snapshot.digest !== digest)
        throw new Error("工作区配置已变化，请重新检视");
      if (
        accepted &&
        (snapshot.error || snapshot.servers.some((server) => server.error))
      )
        throw new Error("请先修复工作区配置问题");
      const state = load();
      state.approved ??= {};
      state.shadows ??= {};
      state.shadows[snapshot.workspacePath] = [
        ...(observed.get(snapshot.workspacePath) ?? []),
      ];
      if (accepted) {
        state.trusted[snapshot.workspacePath] = digest;
        state.approved[snapshot.workspacePath] = Object.fromEntries(
          snapshot.servers
            .filter((server) => server.config)
            .map((server) => [
              server.name,
              hash(mcpConfigIdentity(server.config)),
            ])
        );
      } else {
        delete state.trusted[snapshot.workspacePath];
        if (snapshot.trusted) delete state.approved[snapshot.workspacePath];
      }
      writeJsonFile(file, state);
    },
    workspaces: () => {
      const state = load();
      return [
        ...new Set([
          ...Object.keys(state.trusted),
          ...Object.keys(state.approved ?? {}),
          ...Object.keys(state.shadows ?? {}),
        ]),
      ];
    },
    disabledTools: () => load().disabledTools,
    setToolEnabled(name: string, enabled: boolean) {
      const state = load();
      const disabled = new Set(state.disabledTools);
      if (enabled) disabled.delete(name);
      else disabled.add(name);
      writeJsonFile(file, { ...state, disabledTools: [...disabled] });
    },
  };
}
export type WorkspaceMcpStore = ReturnType<typeof createWorkspaceMcpStore>;
