import { randomUUID } from "node:crypto";
import { join } from "node:path";

import {
  validateMcpHttpConfig,
  type McpServerConfig,
} from "@codexlike/agent-core";

import type { SafeStorageLike } from "../profiles/profile-store";
import { readJsonFile, writeJsonFile } from "../storage/json-file";

/** 新增/编辑 server 的输入（IPC 边界校验后进入存储层） */
export interface McpServerInput {
  name: string;
  type?: "stdio" | "http";
  authMode?: "static" | "oauth";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

/** 编辑中 null 明确保留原值；空字符串替换为空值；省略 key 则删除。 */
export interface McpServerUpdateInput extends Omit<
  McpServerInput,
  "env" | "headers"
> {
  env?: Record<string, string | null>;
  headers?: Record<string, string | null>;
}

/** 落盘形态：env 值逐个加密（base64），磁盘上无明文凭据 */
interface StoredServer {
  type?: "stdio" | "http";
  authMode?: "static" | "oauth";
  url?: string;
  encryptedHeaders?: Record<string, string>;
  id: string;
  name: string;
  command: string;
  args: string[];
  encryptedEnv: Record<string, string>;
}

interface StoredFile {
  servers: StoredServer[];
  /** 被禁用的工具全名（mcp_<server>_<tool>） */
  disabledTools: string[];
}

export interface McpSnapshot {
  servers: McpServerConfig[];
  disabledTools: string[];
}

export interface McpStore {
  /** 全部配置 + 工具启停（env 已解密，仅存在于主进程内存） */
  snapshot(): Promise<McpSnapshot>;
  /** 新建 server 并落盘；env 非空且 safeStorage 不可用时拒绝（不落明文） */
  createServer(input: McpServerInput): Promise<McpServerConfig>;
  updateServer(
    id: string,
    input: McpServerUpdateInput,
    toolNames?: readonly string[]
  ): Promise<McpServerConfig>;
  /** 删除 server；不存在返回 not-found */
  removeServer(id: string): Promise<{ status: "removed" | "not-found" }>;
  /** 工具启停（设置页逐工具开关）；enabled=true 时从禁用表移除 */
  setToolEnabled(toolName: string, enabled: boolean): Promise<void>;
}

const FILE_NAME = "mcp-servers.json";

/** 输入校验（IPC 边界不信任渲染进程） */
export function validateMcpServerInput(
  input: unknown
): Omit<McpServerConfig, "id"> {
  if (typeof input !== "object" || input === null) {
    throw new Error("MCP server 配置不合法");
  }
  const { name, command, args, env, type, url, headers, authMode } =
    input as Record<string, unknown>;
  const parsedName = typeof name === "string" ? name.trim() : "";
  const parsedCommand = typeof command === "string" ? command.trim() : "";
  if (parsedName === "") {
    throw new Error("MCP server 名称不能为空");
  }
  if (type !== undefined && type !== "stdio" && type !== "http")
    throw new Error("不支持的 MCP transport");
  if (authMode !== undefined && authMode !== "static" && authMode !== "oauth")
    throw new Error("MCP 认证模式无效");
  if (authMode === "oauth" && type !== "http")
    throw new Error("OAuth 仅适用于 HTTP MCP");
  if (type === "http") {
    if (
      authMode === "oauth" &&
      Object.keys(parseHeaders(headers)).some(
        (key) => key.toLowerCase() === "authorization"
      )
    )
      throw new Error("静态 Authorization 与 OAuth 模式互斥");
    validateMcpHttpConfig(url, parseHeaders(headers));
    return {
      name: parsedName,
      type: "http",
      ...(authMode ? { authMode } : {}),
      url: typeof url === "string" ? url : "",
      headers: parseHeaders(headers),
      command: "",
      args: [],
      env: {},
    };
  }
  if (parsedCommand === "") {
    throw new Error("MCP server 启动命令不能为空");
  }
  if (args !== undefined && !Array.isArray(args)) {
    throw new Error("MCP server 参数必须是字符串数组");
  }
  if (env !== undefined && typeof env !== "object") {
    throw new Error("MCP server 环境变量必须是键值对对象");
  }
  const parsedArgs = (args === undefined ? [] : (args as unknown[])).map(
    (arg) => (typeof arg === "string" ? arg : String(arg))
  );
  const parsedEnv: Record<string, string> = {};
  if (env !== undefined && env !== null) {
    for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
      if (typeof value !== "string") {
        throw new Error(`环境变量 ${key} 的值必须是字符串`);
      }
      parsedEnv[key] = value;
    }
  }
  return {
    name: parsedName,
    command: parsedCommand,
    args: parsedArgs,
    env: parsedEnv,
  };
}

/** 基于 JSON 文件 + safeStorage 的 MCP server 配置存储（设置页「MCP servers」区） */
export function createMcpStore(options: {
  dir: string;
  safeStorage: SafeStorageLike;
}): McpStore {
  const { dir, safeStorage } = options;
  const filePath = join(dir, FILE_NAME);

  function loadFile(): StoredFile {
    return readJsonFile<StoredFile>(filePath, {
      servers: [],
      disabledTools: [],
    });
  }

  function saveFile(file: StoredFile): void {
    try {
      writeJsonFile(filePath, file);
    } catch {
      throw new Error("MCP 配置保存失败，原配置已保留");
    }
  }

  async function credential<T>(operation: () => Promise<T> | T): Promise<T> {
    try {
      return await operation();
    } catch {
      throw new Error("系统凭据加密存储不可用或数据损坏，已拒绝处理凭据");
    }
  }

  async function toStored(
    input: Omit<McpServerConfig, "id">,
    id: string
  ): Promise<StoredServer> {
    const encryptedEnv: Record<string, string> = {};
    const entries = Object.entries(input.env);
    if (entries.length > 0) {
      if (!(await credential(() => safeStorage.isEncryptionAvailable()))) {
        throw new Error(
          "系统加密存储（safeStorage）不可用，为避免环境变量明文落盘已拒绝保存（请清空环境变量后重试）"
        );
      }
      for (const [key, value] of entries) {
        encryptedEnv[key] = (
          await credential(() => safeStorage.encryptString(value))
        ).toString("base64");
      }
    }
    const encryptedHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.headers ?? {})) {
      if (!(await credential(() => safeStorage.isEncryptionAvailable())))
        throw new Error("系统凭据加密存储不可用，已拒绝保存 Headers");
      encryptedHeaders[key] = (
        await credential(() => safeStorage.encryptString(value))
      ).toString("base64");
    }
    return {
      ...(input.type === "http"
        ? {
            type: input.type,
            url: input.url,
            encryptedHeaders,
            authMode: input.authMode,
          }
        : {}),
      id,
      name: input.name,
      command: input.command,
      args: input.args,
      encryptedEnv,
    };
  }

  async function toConfig(stored: StoredServer): Promise<McpServerConfig> {
    const env: Record<string, string> = {};
    for (const [key, encrypted] of Object.entries(stored.encryptedEnv)) {
      env[key] = await credential(() =>
        safeStorage.decryptString(Buffer.from(encrypted, "base64"))
      );
    }
    const headers: Record<string, string> = {};
    for (const [key, encrypted] of Object.entries(
      stored.encryptedHeaders ?? {}
    ))
      headers[key] = await credential(() =>
        safeStorage.decryptString(Buffer.from(encrypted, "base64"))
      );
    return {
      ...(stored.type === "http"
        ? {
            type: stored.type,
            url: stored.url,
            headers,
            authMode: stored.authMode,
          }
        : {}),
      id: stored.id,
      name: stored.name,
      command: stored.command,
      args: stored.args,
      env,
    };
  }

  return {
    async snapshot() {
      const file = loadFile();
      return {
        servers: await Promise.all(file.servers.map(toConfig)),
        disabledTools: [...file.disabledTools],
      };
    },

    async createServer(input) {
      const validated = validateMcpServerInput(input);
      const stored = await toStored(validated, randomUUID());
      // 全部新 env 可解密后再提交，失败不能留下半成功的 server 配置。
      const config = await toConfig(stored);
      // 凭据处理期间的删除与工具启停可能已提交；重读到写回之间不再 await。
      const file = loadFile();
      saveFile({ ...file, servers: [...file.servers, stored] });
      return config;
    },

    async updateServer(id, input, toolNames = []) {
      const previous = loadFile().servers.find((server) => server.id === id);
      if (!previous) throw new Error("MCP server 不存在");
      const rawEnv = input?.env ?? (input?.type === "http" ? {} : undefined);
      if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) {
        throw new Error("MCP server 环境变量必须是键值对对象");
      }
      const replacements: Record<string, string> = {};
      const retained: Record<string, string> = {};
      for (const [key, value] of Object.entries(rawEnv)) {
        if (value === null) {
          if (!Object.hasOwn(previous.encryptedEnv, key))
            throw new Error("无法保留不存在的环境变量");
          retained[key] = previous.encryptedEnv[key]!;
        } else if (typeof value === "string") {
          replacements[key] = value;
        } else {
          throw new Error("环境变量的值必须是字符串或保留标记");
        }
      }
      if (
        input.headers !== undefined &&
        (typeof input.headers !== "object" ||
          input.headers === null ||
          Array.isArray(input.headers))
      )
        throw new Error("Headers 必须是键值对对象");
      const headerReplacements: Record<string, string> = {};
      const headerRetained: Record<string, string> = {};
      for (const [key, value] of Object.entries(input.headers ?? {})) {
        if (value === null) {
          if (!Object.hasOwn(previous.encryptedHeaders ?? {}, key))
            throw new Error("无法保留不存在的 Header");
          headerRetained[key] = previous.encryptedHeaders![key]!;
        } else if (typeof value === "string") headerReplacements[key] = value;
        else throw new Error("Header 值必须是字符串或保留标记");
      }
      const validated = validateMcpServerInput({
        ...input,
        env: replacements,
        headers: headerReplacements,
      });
      const stored = await toStored(validated, id);
      stored.encryptedEnv = { ...retained, ...stored.encryptedEnv };
      if (stored.type === "http")
        stored.encryptedHeaders = {
          ...headerRetained,
          ...stored.encryptedHeaders,
        };
      const config = await toConfig(stored);
      if (config.type === "http")
        validateMcpHttpConfig(config.url, config.headers);
      const file = loadFile();
      // 等待加密期间另一编辑/删除不得被旧快照覆盖。
      const current = file.servers.find((server) => server.id === id);
      if (JSON.stringify(current) !== JSON.stringify(previous))
        throw new Error("MCP server 已变化，请重新编辑");
      const prefix = (name: string) =>
        `mcp_${
          name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "_")
            .replace(/^_+|_+$/g, "") || "server"
        }_`;
      const oldPrefix = prefix(previous.name);
      const newPrefix = prefix(stored.name);
      saveFile({
        servers: file.servers.map((server) =>
          server.id === id ? stored : server
        ),
        disabledTools: [
          ...new Set(
            file.disabledTools.map((name) =>
              toolNames.includes(name) && name.startsWith(oldPrefix)
                ? newPrefix + name.slice(oldPrefix.length)
                : name
            )
          ),
        ],
      });
      return config;
    },

    async removeServer(id) {
      const file = loadFile();
      const remaining = file.servers.filter((server) => server.id !== id);
      if (remaining.length === file.servers.length) {
        return { status: "not-found" as const };
      }
      saveFile({ servers: remaining, disabledTools: file.disabledTools });
      return { status: "removed" as const };
    },

    async setToolEnabled(toolName, enabled) {
      const file = loadFile();
      const disabledTools = new Set(file.disabledTools);
      if (enabled) {
        disabledTools.delete(toolName);
      } else {
        disabledTools.add(toolName);
      }
      saveFile({
        servers: file.servers,
        disabledTools: [...disabledTools],
      });
    },
  };
}

function parseHeaders(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Headers 必须是键值对对象");
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") throw new Error("Header 值必须是字符串");
    result[key] = item;
  }
  return result;
}
