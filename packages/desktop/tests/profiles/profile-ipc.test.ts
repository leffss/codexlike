import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { IpcMainInvokeEvent } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerProviderProfileHandlers } from "../../src/profiles/profile-ipc";
import { createProfileStore } from "../../src/profiles/profile-store";
import { IPC } from "../../src/shared/ipc";

const fakeSafeStorage = {
  isEncryptionAvailable: async () => true,
  encryptString: async (plainText: string) =>
    Buffer.from(`enc:${Buffer.from(plainText, "utf8").toString("base64")}`),
  decryptString: async (encrypted: Buffer) => {
    const text = encrypted.toString("utf8");
    return Buffer.from(text.slice(4), "base64").toString("utf8");
  },
};

let tempDir = "";

function makeHarness(fetchImpl?: typeof globalThis.fetch) {
  tempDir = mkdtempSync(join(tmpdir(), "codexlike-profile-ipc-"));
  const store = createProfileStore({
    dir: tempDir,
    safeStorage: fakeSafeStorage,
  });
  const handlers = new Map<
    string,
    (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  >();
  registerProviderProfileHandlers(store, {
    ipc: {
      handle(channel, listener) {
        handlers.set(channel, listener);
      },
    },
    fetch: fetchImpl,
    timeoutMs: 100,
  });
  const invoke = (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`未注册通道：${channel}`);
    return handler({} as IpcMainInvokeEvent, ...args);
  };
  return { store, invoke };
}

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("providerProfiles IPC（草稿态拉取、单模型探针与校验边界）", () => {
  it("fetchModels 可在未落盘草稿态直调，透传结果且不产生存储副作用", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "gpt-5.4", owned_by: "openai" },
              { id: "text-embedding-3-small", owned_by: "openai" },
            ],
          }),
          { status: 200 }
        )
    );
    const { store, invoke } = makeHarness(fetchSpy);

    const res = (await invoke(IPC.providerProfiles.fetchModels, {
      baseURL: "https://api.openai.com/v1",
      apiKey: "sk-draft-only",
    })) as { ok: true; models: Array<{ id: string; isChatModel: boolean }> };

    expect(res.ok).toBe(true);
    expect(res.models.map((m) => [m.id, m.isChatModel])).toEqual([
      ["gpt-5.4", true],
      ["text-embedding-3-small", false],
    ]);
    expect(await store.list()).toEqual([]);
  });

  it("testConnection 可在未落盘草稿态直调，返回耗时或分类错误且不回显 apiKey", async () => {
    const fetchSpy = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ index: 0 }] }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: "bad auth for sk-super-secret" },
          }),
          { status: 401 }
        )
      );
    const { store, invoke } = makeHarness(fetchSpy);

    const ok = (await invoke(IPC.providerProfiles.testConnection, {
      baseURL: "https://api.openai.com/v1",
      apiKey: "sk-super-secret",
      model: "gpt-5.4",
    })) as { ok: boolean; model: string };
    expect(ok.ok).toBe(true);
    expect(ok.model).toBe("gpt-5.4");

    const fail = (await invoke(IPC.providerProfiles.testConnection, {
      baseURL: "https://api.openai.com/v1",
      apiKey: "sk-super-secret",
      model: "gpt-5.4",
    })) as { ok: false; kind: string; message: string };
    expect(fail.ok).toBe(false);
    expect(fail.kind).toBe("auth");
    expect(fail.message).not.toContain("sk-super-secret");
    expect(await store.list()).toEqual([]);
  });

  it("create 校验结构化 ModelEntry 并归一后落盘，拒绝非法单模型上下文窗口", async () => {
    const { invoke } = makeHarness();

    await expect(
      Promise.resolve().then(() =>
        invoke(IPC.providerProfiles.create, {
          name: "测试",
          baseURL: "https://api.example.com/v1",
          apiKey: "sk-1",
          models: [{ id: "m1", contextWindowTokens: -10 }],
        })
      )
    ).rejects.toThrow("上下文窗口必须是正整数");

    const created = (await invoke(IPC.providerProfiles.create, {
      presetId: "openai",
      name: "OpenAI 主力",
      baseURL: "https://api.openai.com/v1",
      apiKey: "sk-1",
      models: [
        {
          id: " gpt-5.4 ",
          displayName: " GPT-5.4 主力 ",
          contextWindowTokens: 1_000_000,
        },
      ],
    })) as { presetId?: string; models: unknown[] };

    expect(created.presetId).toBe("openai");
    expect(created.models).toEqual([
      {
        id: "gpt-5.4",
        displayName: "GPT-5.4 主力",
        contextWindowTokens: 1_000_000,
      },
    ]);
  });
});
