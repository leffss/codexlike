import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { McpResourceAttachment } from "@codexlike/agent-core";
import { readJsonFile, writeJsonFile } from "../storage/json-file";
import { workspaceMcpKey } from "./workspace-mcp-store";

export interface McpResourceInfo {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}
export interface McpResourcePage {
  resources: McpResourceInfo[];
  nextCursor?: string;
}
export const RESOURCE_SNAPSHOT_BYTES = 1024 * 1024;

/** UTF-8 byte budgets never split a code point. */
export function resourceTextWithin(text: string, bytes: number): string {
  const encoded = Buffer.from(text);
  if (encoded.length <= bytes) return text;
  let end = bytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return encoded.subarray(0, end).toString("utf8");
}

/** Immutable host-owned inputs, independent of connection state and remote URI schemes. */
export function createResourceSnapshotStore(dir: string) {
  return {
    save(
      input: Omit<McpResourceAttachment, "ref" | "createdAt"> & {
        createdAt?: string;
      }
    ) {
      const snapshot: McpResourceAttachment = {
        ...input,
        ref: randomUUID(),
        createdAt: input.createdAt ?? new Date().toISOString(),
      };
      writeJsonFile(join(dir, snapshot.ref + ".json"), snapshot);
      return snapshot;
    },
    read(ref: string, workspacePath: string): McpResourceAttachment {
      if (!/^[a-f0-9-]{36}$/.test(ref)) throw new Error("资源快照引用无效");
      const snapshot = readJsonFile<McpResourceAttachment | null>(
        join(dir, ref + ".json"),
        null
      );
      if (!snapshot) throw new Error("资源快照不存在");
      if (snapshot.workspacePath !== workspaceMcpKey(workspacePath))
        throw new Error("资源快照不属于此工作区");
      return snapshot;
    },
  };
}
