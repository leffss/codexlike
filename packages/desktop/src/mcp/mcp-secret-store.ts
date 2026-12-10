import { join } from "node:path";
import { createHash } from "node:crypto";
import type { SafeStorageLike } from "../profiles/profile-store";
import { readJsonFile, writeJsonFile } from "../storage/json-file";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export function validateSecretName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !NAME.test(name))
    throw new Error("私有凭据名称必须是字母、数字或下划线，且不以数字开头");
}
/** Only this host-side cache holds decrypted credentials. Synchronous consumers fail closed until prepare completes. */
export function createMcpSecretStore(options: {
  dir: string;
  safeStorage?: SafeStorageLike;
}) {
  const cache = new Map<string, Record<string, string>>();
  const failures = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();
  const file = (owner: string) =>
    join(
      options.dir,
      "mcp-secrets",
      createHash("sha256").update(owner).digest("hex") + ".json"
    );
  const message = () =>
    new Error("私有凭据加密存储不可用、损坏或保存失败；原凭据已保留");
  function read(owner: string): Record<string, string> {
    const data: unknown = readJsonFile(file(owner), {});
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw message();
    for (const [name, value] of Object.entries(data)) {
      validateSecretName(name);
      if (
        typeof value !== "string" ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
          value
        ) ||
        !value
      )
        throw message();
    }
    return data as Record<string, string>;
  }
  async function decode(data: Record<string, string>) {
    const plain: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(data)) {
      if (
        !options.safeStorage ||
        !(await options.safeStorage.isEncryptionAvailable())
      )
        throw message();
      plain[name] = await options.safeStorage.decryptString(
        Buffer.from(value, "base64")
      );
    }
    return plain;
  }
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }
  async function prepare(owner: string) {
    return serial(async () => {
      try {
        cache.set(owner, await decode(read(owner)));
        failures.delete(owner);
      } catch {
        cache.delete(owner);
        failures.add(owner);
        throw message();
      }
    });
  }
  return {
    prepare,
    names(owner: string) {
      if (failures.has(owner)) throw message();
      return Object.keys(cache.get(owner) ?? {}).sort();
    },
    resolve(owner: string, name: string) {
      if (failures.has(owner)) throw message();
      return cache.get(owner)?.[name];
    },
    values(owner: string) {
      return Object.values(cache.get(owner) ?? {});
    },
    set(owner: string, name: string, value: string) {
      validateSecretName(name);
      if (typeof value !== "string" || !value)
        throw new Error("私有凭据值不能为空");
      return serial(async () => {
        try {
          const old = read(owner);
          await decode(old);
          if (
            !options.safeStorage ||
            !(await options.safeStorage.isEncryptionAvailable())
          )
            throw message();
          const encrypted = await options.safeStorage.encryptString(value);
          const next = { ...old, [name]: encrypted.toString("base64") };
          const plain = await decode(next);
          if (plain[name] !== value) throw message();
          writeJsonFile(file(owner), next);
          cache.set(owner, plain);
          failures.delete(owner);
        } catch {
          throw message();
        }
      });
    },
    remove(owner: string, name: string) {
      validateSecretName(name);
      return serial(async () => {
        try {
          const next = read(owner);
          await decode(next);
          delete next[name];
          const plain = await decode(next);
          writeJsonFile(file(owner), next);
          cache.set(owner, plain);
          failures.delete(owner);
        } catch {
          throw message();
        }
      });
    },
  };
}
