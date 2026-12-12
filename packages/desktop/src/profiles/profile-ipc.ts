import { ipcMain, type IpcMainInvokeEvent } from "electron";

import {
  fetchRemoteModels,
  normalizeModelEntries,
  parseThinkingProvider,
  testModelConnection,
  validateProviderProfile,
  type ModelEntry,
  type ProviderProfileInput,
} from "@codexlike/agent-core/node";

import { IPC } from "../shared/ipc";
import type { ProfileStore } from "./profile-store";

export interface RegisterProviderProfileHandlersOptions {
  /** 可注入自定义 ipcMain（测试 seam，默认 Electron ipcMain） */
  ipc?: Pick<typeof ipcMain, "handle">;
  /** 可注入自定义 fetch（测试 seam，默认 globalThis.fetch） */
  fetch?: typeof globalThis.fetch;
  /** 可选探针超时（毫秒，测试可缩短） */
  timeoutMs?: number;
}

/** IPC 边界不信任渲染进程：模型项逐个宽容解析后交由 agent-core 强校验 */
function parseModelEntryInput(raw: unknown): ModelEntry {
  if (typeof raw === "string") {
    return { id: raw };
  }
  if (typeof raw === "object" && raw !== null) {
    const obj = raw as Record<string, unknown>;
    const id = String(obj.id ?? "");
    const displayName =
      typeof obj.displayName === "string" && obj.displayName.trim() !== ""
        ? obj.displayName.trim()
        : undefined;
    const rawWindow = obj.contextWindowTokens;
    const contextWindowTokens =
      rawWindow === undefined || rawWindow === null || rawWindow === ""
        ? undefined
        : Number(rawWindow);
    return {
      id,
      ...(obj.imageInput === true ? { imageInput: true } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    };
  }
  return { id: "" };
}

export function assertValidProfileInput(input: unknown): ProviderProfileInput {
  if (typeof input !== "object" || input === null) {
    throw new Error("Provider Profile 输入不合法");
  }
  const {
    presetId,
    name,
    baseURL,
    apiKey,
    models,
    contextWindowTokens,
    thinkingProvider,
  } = input as Record<string, unknown>;
  const windowTokens =
    contextWindowTokens === undefined ||
    contextWindowTokens === null ||
    contextWindowTokens === ""
      ? undefined
      : Number(contextWindowTokens);
  const normalizedPresetId =
    typeof presetId === "string" && presetId.trim() !== ""
      ? presetId.trim()
      : undefined;
  const parsed: ProviderProfileInput = {
    ...(normalizedPresetId !== undefined
      ? { presetId: normalizedPresetId }
      : {}),
    name: String(name ?? ""),
    baseURL: String(baseURL ?? ""),
    apiKey: String(apiKey ?? ""),
    models: Array.isArray(models) ? models.map(parseModelEntryInput) : [],
    ...(thinkingProvider !== undefined
      ? { thinkingProvider: parseThinkingProvider(thinkingProvider) }
      : {}),
    ...(windowTokens !== undefined
      ? { contextWindowTokens: windowTokens }
      : {}),
  };
  const errors = validateProviderProfile(parsed);
  const first = Object.values(errors).find((message) => message !== undefined);
  if (first !== undefined) {
    throw new Error(first);
  }
  return {
    ...parsed,
    models: normalizeModelEntries(parsed.models),
  };
}

/** 注册 Provider Profile 的全部 IPC 指令（含草稿态只读远端发现与探针测连） */
export function registerProviderProfileHandlers(
  store: ProfileStore,
  options: RegisterProviderProfileHandlersOptions = {}
): void {
  const ipc = options.ipc ?? ipcMain;
  const probeOptions = {
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
  };

  ipc.handle(IPC.providerProfiles.list, () => store.list());

  ipc.handle(
    IPC.providerProfiles.create,
    (_e: IpcMainInvokeEvent, input: unknown) => {
      const parsed = assertValidProfileInput(input);
      return store.create(parsed);
    }
  );

  ipc.handle(
    IPC.providerProfiles.update,
    (_e: IpcMainInvokeEvent, id: unknown, input: unknown) => {
      if (typeof id !== "string") {
        throw new Error("update：id 必须是字符串");
      }
      const parsed = assertValidProfileInput(input);
      return store.update(id, parsed);
    }
  );

  ipc.handle(
    IPC.providerProfiles.remove,
    (_e: IpcMainInvokeEvent, id: unknown) => {
      if (typeof id !== "string") {
        throw new Error("remove：id 必须是字符串");
      }
      return store.remove(id);
    }
  );

  ipc.handle(
    IPC.providerProfiles.fetchModels,
    (_e: IpcMainInvokeEvent, input: unknown) => {
      if (typeof input !== "object" || input === null) {
        throw new Error("fetchModels：参数不合法");
      }
      const obj = input as Record<string, unknown>;
      return fetchRemoteModels(
        {
          baseURL: typeof obj.baseURL === "string" ? obj.baseURL : "",
          apiKey: typeof obj.apiKey === "string" ? obj.apiKey : "",
        },
        probeOptions
      );
    }
  );

  ipc.handle(
    IPC.providerProfiles.testConnection,
    (_e: IpcMainInvokeEvent, input: unknown) => {
      if (typeof input !== "object" || input === null) {
        throw new Error("testConnection：参数不合法");
      }
      const obj = input as Record<string, unknown>;
      return testModelConnection(
        {
          baseURL: typeof obj.baseURL === "string" ? obj.baseURL : "",
          apiKey: typeof obj.apiKey === "string" ? obj.apiKey : "",
          model: typeof obj.model === "string" ? obj.model : "",
        },
        probeOptions
      );
    }
  );
}
