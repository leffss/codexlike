import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { McpServerConfig } from "@codexlike/agent-core";
import { readJsonFile, writeJsonFile } from "../storage/json-file";
import { validateMcpServerInput } from "./mcp-store";

export interface WorkspaceMcpDeclaration {
  name: string;
  id: string;
  config: McpServerConfig | null;
  error: string | null;
}
export interface WorkspaceMcpSnapshot {
  workspacePath: string;
  digest: string;
  trusted: boolean;
  error: string | null;
  servers: WorkspaceMcpDeclaration[];
}
interface State {
  trusted: Record<string, string>;
  disabledTools: string[];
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
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Disk declarations remain the authority; this file stores only content approvals and local preferences. */
export function createWorkspaceMcpStore(options: { dir: string }) {
  const file = join(options.dir, "mcp-workspace-state.json");
  const load = (): State =>
    readJsonFile(file, { trusted: {}, disabledTools: [] });
  function inspect(path: string): WorkspaceMcpSnapshot {
    const workspacePath = workspaceMcpKey(path);
    const result: WorkspaceMcpSnapshot = {
      workspacePath,
      digest: "",
      trusted: false,
      error: null,
      servers: [],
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
        const id = `workspace-${hash(workspacePath + "\0" + name)}`;
        try {
          if (!value || typeof value !== "object" || Array.isArray(value))
            throw new Error("服务器声明必须是对象");
          const expanded = JSON.parse(
            JSON.stringify(value).replace(
              /\$\{([^}]+)\}/g,
              (_match, key: string) => {
                if (key.startsWith("secret:"))
                  throw new Error(`缺少工作区私有凭据引用 ${key}`);
                const replacement = process.env[key];
                if (replacement === undefined)
                  throw new Error(`缺少环境变量引用 ${key}`);
                return JSON.stringify(replacement).slice(1, -1);
              }
            )
          );
          const config = {
            ...validateMcpServerInput({ ...expanded, name }),
            id,
            cwd: workspacePath,
          };
          result.servers.push({ name, id, config, error: null });
        } catch (error) {
          result.servers.push({
            name,
            id,
            config: null,
            error: error instanceof Error ? error.message : "服务器配置无效",
          });
        }
      }
      result.digest = hash(raw + "\0" + JSON.stringify(result.servers));
      result.trusted = load().trusted[workspacePath] === result.digest;
    } catch (error) {
      result.error =
        error instanceof Error ? error.message : "工作区配置 JSON 无效";
    }
    return result;
  }
  return {
    inspect,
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
      if (accepted) state.trusted[snapshot.workspacePath] = digest;
      else delete state.trusted[snapshot.workspacePath];
      writeJsonFile(file, state);
    },
    workspaces: () => Object.keys(load().trusted),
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
