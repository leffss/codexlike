import { join } from "node:path";
import type { McpOAuthStorage } from "@codexlike/agent-core/node";
import type { SafeStorageLike } from "../profiles/profile-store";
import { readJsonFile, writeJsonFile } from "../storage/json-file";

/** Opaque OAuth identities have their own namespace; never appear in named-secret CRUD. */
export function createMcpOAuthVault(options: {
  dir: string;
  safeStorage: SafeStorageLike;
}): McpOAuthStorage {
  let queue: Promise<unknown> = Promise.resolve();
  const failure = () =>
    new Error("OAuth 加密凭据存储不可用或损坏；原凭据已保留");
  const path = (key: string) => {
    if (!/^[a-f0-9]{64}$/.test(key)) throw failure();
    return join(options.dir, "mcp-oauth", key + ".json");
  };
  async function read(key: string) {
    try {
      const stored: unknown = readJsonFile(path(key), null);
      if (stored === null) return undefined;
      if (
        !stored ||
        typeof stored !== "object" ||
        typeof (stored as { encrypted?: unknown }).encrypted !== "string" ||
        !(await options.safeStorage.isEncryptionAvailable())
      )
        throw failure();
      const encoded = (stored as { encrypted: string }).encrypted;
      if (
        !encoded ||
        Buffer.from(encoded, "base64").toString("base64") !== encoded
      )
        throw failure();
      return JSON.parse(
        await options.safeStorage.decryptString(Buffer.from(encoded, "base64"))
      ) as unknown;
    } catch {
      throw failure();
    }
  }
  return {
    async read(key) {
      await queue;
      return read(key);
    },
    write(key, value, assertCurrent) {
      const operation = queue.then(async () => {
        try {
          await read(key);
          if (!(await options.safeStorage.isEncryptionAvailable()))
            throw failure();
          const plain = JSON.stringify(value);
          const encrypted = await options.safeStorage.encryptString(plain);
          if ((await options.safeStorage.decryptString(encrypted)) !== plain)
            throw failure();
          assertCurrent?.();
          writeJsonFile(path(key), { encrypted: encrypted.toString("base64") });
        } catch {
          throw failure();
        }
      });
      queue = operation.catch(() => {});
      return operation;
    },
  };
}
