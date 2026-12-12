import { randomUUID } from "node:crypto";
import { join } from "node:path";

import {
  normalizeModelEntries,
  type ModelEntry,
  type ModelEntryInput,
  type ProviderProfile,
  type ProviderProfileInput,
} from "@codexlike/agent-core/node";

import { readJsonFile, writeJsonFile } from "../storage/json-file";

/**
 * Electron safeStorage 的最小接口（async 形态，Electron 45 起同步 API 已弃用）。
 * 注入而非直接 import，使存储逻辑可脱离 Electron 单测（对应 ADR-0002 的宿主注入思想）。
 */
export interface SafeStorageLike {
  isEncryptionAvailable(): Promise<boolean>;
  encryptString(plainText: string): Promise<Buffer>;
  decryptString(encrypted: Buffer): Promise<string>;
}

/** 落盘形态：apiKey 只以加密后的 base64 出现，磁盘上无明文 */
interface StoredProfile {
  id: string;
  presetId?: string;
  name: string;
  baseURL: string;
  /** 模型项列表（ADR 0045 结构化项；读时无损兼容旧 string[]） */
  models?: ModelEntryInput[];
  /** 旧格式的单模型字段：读取时包成单元素列表，保存时不再写出 */
  model?: string;
  encryptedApiKey: string;
  /** 旧版 Profile 级上下文窗口（tokens，可选；读时保留供单模型未配置时回退） */
  contextWindowTokens?: number;
  thinkingProvider?: ProviderProfile["thinkingProvider"];
}

interface StoredFile {
  profiles: StoredProfile[];
}

export interface ProfileStore {
  /** 全部 Provider Profile（apiKey 已解密） */
  list(): Promise<ProviderProfile[]>;
  /** 新建并落盘；safeStorage 不可用时抛错，绝不落明文 */
  create(input: ProviderProfileInput): Promise<ProviderProfile>;
  /** 更新指定 Profile；不存在时返回 null */
  update(
    id: string,
    input: ProviderProfileInput
  ): Promise<ProviderProfile | null>;
  /** 删除指定 Profile；不存在时返回 false */
  remove(id: string): Promise<boolean>;
}

const FILE_NAME = "provider-profiles.json";

function readStoredModels(stored: StoredProfile): ModelEntry[] {
  const raw: unknown[] = Array.isArray(stored.models)
    ? stored.models
    : typeof stored.model === "string"
      ? [stored.model]
      : [];
  const valid: ModelEntryInput[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      valid.push(item);
    } else if (
      typeof item === "object" &&
      item !== null &&
      typeof (item as { id?: unknown }).id === "string"
    ) {
      const obj = item as {
        id: string;
        displayName?: unknown;
        imageInput?: unknown;
        contextWindowTokens?: unknown;
      };
      const displayName =
        typeof obj.displayName === "string" && obj.displayName.trim() !== ""
          ? obj.displayName.trim()
          : undefined;
      const contextWindowTokens =
        typeof obj.contextWindowTokens === "number" &&
        Number.isInteger(obj.contextWindowTokens) &&
        obj.contextWindowTokens > 0
          ? obj.contextWindowTokens
          : undefined;
      valid.push({
        id: obj.id,
        ...(obj.imageInput === true ? { imageInput: true } : {}),
        ...(displayName !== undefined ? { displayName } : {}),
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      });
    }
  }
  return normalizeModelEntries(valid);
}

/**
 * 基于 JSON 文件 + safeStorage 的 Provider Profile 存储。
 * 供 Electron 主进程装配（`~/.codexlike/` 目录 + 真实 safeStorage 的 async 适配）。
 */
export function createProfileStore(options: {
  dir: string;
  safeStorage: SafeStorageLike;
}): ProfileStore {
  const { dir, safeStorage } = options;
  const filePath = join(dir, FILE_NAME);

  function loadFile(): StoredFile {
    return readJsonFile<StoredFile>(filePath, { profiles: [] });
  }

  function saveFile(file: StoredFile): void {
    writeJsonFile(filePath, file);
  }

  async function toStored(
    id: string,
    input: ProviderProfileInput
  ): Promise<StoredProfile> {
    const encrypted = await safeStorage.encryptString(input.apiKey);
    const presetId =
      typeof input.presetId === "string" && input.presetId.trim() !== ""
        ? input.presetId.trim()
        : undefined;
    return {
      id,
      ...(presetId !== undefined ? { presetId } : {}),
      name: input.name,
      baseURL: input.baseURL,
      models: normalizeModelEntries(input.models),
      ...(input.thinkingProvider !== undefined
        ? { thinkingProvider: input.thinkingProvider }
        : {}),
      encryptedApiKey: encrypted.toString("base64"),
      ...(input.contextWindowTokens !== undefined
        ? { contextWindowTokens: input.contextWindowTokens }
        : {}),
    };
  }

  async function toProfile(stored: StoredProfile): Promise<ProviderProfile> {
    const encrypted = Buffer.from(stored.encryptedApiKey, "base64");
    const presetId =
      typeof stored.presetId === "string" && stored.presetId.trim() !== ""
        ? stored.presetId.trim()
        : undefined;
    return {
      id: stored.id,
      ...(presetId !== undefined ? { presetId } : {}),
      name: stored.name,
      baseURL: stored.baseURL,
      apiKey: await safeStorage.decryptString(encrypted),
      // 读时无损升级（ADR 0024 / ADR 0045）：兼容单 model、旧 string[]、新 ModelEntry[]
      models: readStoredModels(stored),
      ...(stored.thinkingProvider !== undefined
        ? { thinkingProvider: stored.thinkingProvider }
        : {}),
      ...(stored.contextWindowTokens !== undefined
        ? { contextWindowTokens: stored.contextWindowTokens }
        : {}),
    };
  }

  async function requireEncryption(): Promise<void> {
    if (!(await safeStorage.isEncryptionAvailable())) {
      throw new Error(
        "系统加密存储（safeStorage）不可用，为避免明文落盘已拒绝保存 API key"
      );
    }
  }

  return {
    async list() {
      const stored = loadFile().profiles;
      return Promise.all(stored.map(toProfile));
    },

    async create(input) {
      await requireEncryption();
      const stored = await toStored(randomUUID(), input);
      // 返回值的解密也可能失败，必须在提交前完成，不能报错却已覆盖原文件。
      const profile = await toProfile(stored);
      // 从重读到写回之间没有 await，合并凭据处理期间已完成的新增、更新与删除。
      const file = loadFile();
      saveFile({ profiles: [...file.profiles, stored] });
      return profile;
    },

    async update(id, input) {
      await requireEncryption();
      if (!loadFile().profiles.some((p) => p.id === id)) {
        return null;
      }
      const updated = await toStored(id, input);
      const profile = await toProfile(updated);
      // 凭据处理期间其它操作可以提交；同步提交段重读，不能带回旧快照或已删除项。
      const file = loadFile();
      const index = file.profiles.findIndex((p) => p.id === id);
      if (index === -1) {
        return null;
      }
      const profiles = [...file.profiles];
      profiles[index] = updated;
      saveFile({ profiles });
      return profile;
    },

    async remove(id) {
      const file = loadFile();
      const remaining = file.profiles.filter((p) => p.id !== id);
      if (remaining.length === file.profiles.length) {
        return false;
      }
      saveFile({ profiles: remaining });
      return true;
    },
  };
}
