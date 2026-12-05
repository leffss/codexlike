import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createDisplaySettingsStore,
  parseDisplaySettingsInput,
} from "../../src/display/display-settings-store";

/**
 * 消息流显示设置（ADR 0041 二期票 06）：只看正文开关默认关闭，
 * 落 `~/.codexlike/display-settings.json`，重启（新实例）后保持。
 */
let tempDir: string;

function makeDir(): string {
  tempDir = mkdtempSync(join(tmpdir(), "codexlike-display-settings-"));
  return tempDir;
}

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("display-settings-store", () => {
  it("未配置（无文件）默认关闭；保存后恢复，重启（新实例）仍读到", async () => {
    const dir = makeDir();
    const store = createDisplaySettingsStore({ dir });
    expect(await store.get()).toEqual({ finalTextOnly: false });

    expect(await store.set({ finalTextOnly: true })).toEqual({
      finalTextOnly: true,
    });
    expect(await store.get()).toEqual({ finalTextOnly: true });

    const reopened = createDisplaySettingsStore({ dir });
    expect(await reopened.get()).toEqual({ finalTextOnly: true });
    expect(readFileSync(join(dir, "display-settings.json"), "utf8")).toBe(
      '{\n  "finalTextOnly": true\n}'
    );

    expect(await reopened.set({ finalTextOnly: false })).toEqual({
      finalTextOnly: false,
    });
  });

  it("set 拒绝非布尔值", async () => {
    const dir = makeDir();
    const store = createDisplaySettingsStore({ dir });
    await expect(store.set({ finalTextOnly: "yes" as never })).rejects.toThrow(
      "只看正文必须是布尔值"
    );
  });

  it("损坏文件或字段非法按默认关闭处理，不抛错", async () => {
    const broken = makeDir();
    writeFileSync(join(broken, "display-settings.json"), "{oops", "utf8");
    expect(await createDisplaySettingsStore({ dir: broken }).get()).toEqual({
      finalTextOnly: false,
    });

    const invalid = makeDir();
    writeFileSync(
      join(invalid, "display-settings.json"),
      '{"finalTextOnly":"on"}',
      "utf8"
    );
    expect(await createDisplaySettingsStore({ dir: invalid }).get()).toEqual({
      finalTextOnly: false,
    });

    const nullFile = makeDir();
    writeFileSync(join(nullFile, "display-settings.json"), "null", "utf8");
    expect(await createDisplaySettingsStore({ dir: nullFile }).get()).toEqual({
      finalTextOnly: false,
    });
  });

  it("父目录不存在时首次写入自建目录", async () => {
    const dir = join(makeDir(), "nested", "codexlike");
    const store = createDisplaySettingsStore({ dir });
    expect(await store.set({ finalTextOnly: true })).toEqual({
      finalTextOnly: true,
    });
    expect(await createDisplaySettingsStore({ dir }).get()).toEqual({
      finalTextOnly: true,
    });
  });
});

describe("parseDisplaySettingsInput", () => {
  it("只接受带布尔 finalTextOnly 的对象", () => {
    expect(parseDisplaySettingsInput({ finalTextOnly: true })).toEqual({
      finalTextOnly: true,
    });
    expect(() => parseDisplaySettingsInput({ finalTextOnly: "true" })).toThrow(
      "只看正文必须是布尔值"
    );
    expect(() => parseDisplaySettingsInput({})).toThrow("只看正文必须是布尔值");
    expect(() => parseDisplaySettingsInput(null)).toThrow("输入不合法");
  });
});
