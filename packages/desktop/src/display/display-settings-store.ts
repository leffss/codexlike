import { join } from "node:path";

import { readJsonFile, writeJsonFile } from "../storage/json-file";

/**
 * 消息流显示设置（ADR 0041 二期票 06）：全局「只看正文」开关。
 * 落 `~/.codexlike/display-settings.json`，与现有各设置文件同形态
 * （readJsonFile / writeJsonFile，文件缺失、损坏或字段非法均回落默认值）。
 * 默认关闭：保持票 02/03/05 的完整过程序列呈现。
 */
export interface DisplaySettings {
  /**
   * 只看正文：开启后每轮过程段收成一行摘要，展开可回看完整过程；
   * 失败工具卡、交互问答、错误段、compact 摘要与最终正文始终可见。
   */
  finalTextOnly: boolean;
}

export const DEFAULT_DISPLAY_SETTINGS: DisplaySettings = {
  finalTextOnly: false,
};

export interface DisplaySettingsStore {
  get(): Promise<DisplaySettings>;
  /** 保存显示设置（布尔校验；非法输入拒绝） */
  set(input: DisplaySettings): Promise<DisplaySettings>;
}

const FILE_NAME = "display-settings.json";

/** 读取值收敛（防手改文件）：布尔值生效，其余按默认关闭处理 */
function resolveDisplaySettings(parsed: unknown): DisplaySettings {
  const record =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Partial<DisplaySettings>)
      : {};
  return {
    finalTextOnly:
      typeof record.finalTextOnly === "boolean"
        ? record.finalTextOnly
        : DEFAULT_DISPLAY_SETTINGS.finalTextOnly,
  };
}

/**
 * IPC 边界输入解析（纯函数，不信任渲染进程）：unknown → DisplaySettings，
 * 形状/类型校验失败以中文异常抛回（与 tray-settings-ipc 的布尔校验同构）。
 */
export function parseDisplaySettingsInput(input: unknown): DisplaySettings {
  if (typeof input !== "object" || input === null) {
    throw new Error("显示设置输入不合法");
  }
  const { finalTextOnly } = input as Record<string, unknown>;
  if (typeof finalTextOnly !== "boolean") {
    throw new Error("只看正文必须是布尔值");
  }
  return { finalTextOnly };
}

/** 显示设置的本地存储（`~/.codexlike/display-settings.json`）；损坏文件按默认值处理 */
export function createDisplaySettingsStore(options: {
  dir: string;
}): DisplaySettingsStore {
  const filePath = join(options.dir, FILE_NAME);

  return {
    async get() {
      return resolveDisplaySettings(
        readJsonFile<unknown>(
          filePath,
          {},
          {
            corruptAsFallback: true,
          }
        )
      );
    },

    async set(input) {
      if (typeof input.finalTextOnly !== "boolean") {
        throw new Error("只看正文必须是布尔值");
      }
      const next: DisplaySettings = { finalTextOnly: input.finalTextOnly };
      writeJsonFile(filePath, next);
      return next;
    },
  };
}
