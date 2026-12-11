// @ts-expect-error shared real wire peer
import { startHttpMcpFixture } from "../../../agent-core/tests/mcp/fixtures/http-mcp-server.mjs";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runTool } from "@codexlike/agent-core/node";
import { createMcpStore } from "../../src/mcp/mcp-store";
import { createMcpService } from "../../src/mcp/mcp-service";
import {
  createWorkspaceMcpStore,
  workspaceMcpKey,
} from "../../src/mcp/workspace-mcp-store";

const safeStorage = {
  isEncryptionAvailable: async () => true,
  encryptString: async (text: string) => Buffer.from(text),
  decryptString: async (value: Buffer) => value.toString(),
};

it.each(["global", "workspace"])(
  "%s secret changes drain only affected servers and invalidate their scope identity",
  async (scope) => {
    const root = mkdtempSync(join(tmpdir(), "mcp-live-secret-"));
    const path = join(root, "workspace");
    mkdirSync(path);
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let held = true;
    const peer = await startHttpMcpFixture({
      era: "modern",
      onCall: async () => {
        if (held) {
          arrived();
          await gate;
        }
      },
    });
    const invalidated: { scope: string; serverId: string }[] = [];
    const service = createMcpService({
      store: createMcpStore({ dir: root, safeStorage }),
      workspaceStore: createWorkspaceMcpStore({ dir: root, safeStorage }),
      onConfigurationInvalidated: (change) => {
        invalidated.push(change);
      },
    });
    const owner = scope === "global" ? undefined : path;
    const context = {
      workspacePath: path,
      taskId: "task",
      approvalMode: "full-access" as const,
    };
    try {
      await service.setSecret("TOKEN", "first-private-token", owner);
      const configs = {
        affected: {
          type: "http" as const,
          url: peer.url,
          headers: { "X-Key": "${secret:TOKEN}" },
        },
        stable: { type: "http" as const, url: peer.url },
      };
      if (owner) {
        writeFileSync(
          join(path, ".mcp.json"),
          JSON.stringify({ mcpServers: configs })
        );
        await service.trustWorkspace(
          path,
          (await service.overview(path)).workspace!.digest,
          true
        );
      } else {
        for (const [name, config] of Object.entries(configs))
          await service.addServer({ name, ...config });
      }
      const tools = service.taskTools([], path);
      const affected = tools.find((tool) => tool.name === "mcp_affected_echo")!;
      const stable = tools.find((tool) => tool.name === "mcp_stable_echo")!;
      const pending = runTool(affected, { text: "original" }, context);
      await started;
      await service.setSecret("TOKEN", "second-private-token", owner);
      held = false;
      expect(await runTool(stable, { text: "unrelated" }, context)).toEqual({
        output: "http echo: unrelated",
        isError: false,
      });
      expect(
        (await runTool(affected, { text: "stale" }, context)).isError
      ).toBe(true);
      expect(invalidated.map((change) => change.scope)).toEqual([
        owner ? workspaceMcpKey(owner) : "global",
      ]);
      release();
      expect(await pending).toEqual({
        output: "http echo: original",
        isError: false,
      });
      if (owner)
        await service.trustWorkspace(
          owner,
          (await service.overview(owner)).workspace!.digest,
          true
        );
      expect(
        await runTool(
          service
            .taskTools([], path)
            .find((tool) => tool.name === "mcp_affected_echo")!,
          { text: "replacement" },
          context
        )
      ).toEqual({ output: "http echo: replacement", isError: false });
      expect(
        peer.requests.filter(
          (request: { rpc?: { method: string } }) =>
            request.rpc?.method === "tools/call"
        )
      ).toHaveLength(3);
    } finally {
      release();
      await service.shutdown();
      await peer.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

it("global secret writes block old calls before asynchronous configuration reload completes", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-live-reload-"));
  const peer = await startHttpMcpFixture({ era: "modern" });
  let hold = false,
    arrived!: () => void,
    release!: () => void;
  const started = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const encryption = {
    ...safeStorage,
    decryptString: async (value: Buffer) => {
      if (hold && value.toString().includes("${secret:TOKEN}")) {
        arrived();
        await gate;
      }
      return value.toString();
    },
  };
  const service = createMcpService({
    store: createMcpStore({ dir: root, safeStorage: encryption }),
    workspaceStore: createWorkspaceMcpStore({
      dir: root,
      safeStorage: encryption,
    }),
  });
  try {
    await service.setSecret("TOKEN", "first-token");
    await service.addServer({
      name: "changing",
      type: "http",
      url: peer.url,
      headers: { "X-Key": "${secret:TOKEN}" },
    });
    const old = service.taskTools()[0]!;
    hold = true;
    const saving = service.setSecret("TOKEN", "second-token");
    await started;
    try {
      expect(
        (
          await runTool(
            old,
            { text: "late" },
            { taskId: "task", workspacePath: root, approvalMode: "full-access" }
          )
        ).isError
      ).toBe(true);
      expect(peer.calls()).toBe(0);
    } finally {
      release();
      await saving;
    }
  } finally {
    release();
    await service.shutdown();
    await peer.close();
    rmSync(root, { recursive: true, force: true });
  }
});
