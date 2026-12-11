// @ts-expect-error shared real protocol peer
import { startHttpMcpFixture } from "../../../agent-core/tests/mcp/fixtures/http-mcp-server.mjs";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createMcpStore } from "../../src/mcp/mcp-store";
import { createMcpService } from "../../src/mcp/mcp-service";
import { createWorkspaceMcpStore } from "../../src/mcp/workspace-mcp-store";

it.each(["legacy", "modern"])(
  "%s readonly retry cannot migrate an in-flight read to newly trusted configuration",
  async (era) => {
    const root = mkdtempSync(join(tmpdir(), "mcp-resource-generation-"));
    const workspacePath = join(root, "workspace");
    mkdirSync(workspacePath);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalPeer = await startHttpMcpFixture({
      era,
      capabilities: { resources: {} },
      resourceMode: "once-disconnect",
      onResourceRead: async (_message: unknown, attempt: number) => {
        if (attempt === 1) await gate;
      },
    });
    const replacementPeer = await startHttpMcpFixture({
      era,
      capabilities: { resources: {} },
      resourceText: "replacement account content",
    });
    const safeStorage = {
      isEncryptionAvailable: async () => true,
      encryptString: async (text: string) => Buffer.from(text),
      decryptString: async (value: Buffer) => value.toString(),
    };
    const service = createMcpService({
      store: createMcpStore({ dir: root, safeStorage }),
      workspaceStore: createWorkspaceMcpStore({ dir: root }),
    });
    const write = (url: string) =>
      writeFileSync(
        join(workspacePath, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            affected: { type: "http", url },
            stable: { type: "http", url: originalPeer.url },
          },
        })
      );
    const reads = (peer: typeof originalPeer) =>
      peer.requests.filter(
        (request: { rpc?: { method: string } }) =>
          request.rpc?.method === "resources/read"
      );
    try {
      write(originalPeer.url);
      const first = (await service.overview(workspacePath)).workspace!;
      await service.trustWorkspace(workspacePath, first.digest, true);
      const affectedId = first.servers.find(
        (server) => server.name === "affected"
      )!.id;
      const stableId = first.servers.find(
        (server) => server.name === "stable"
      )!.id;
      const original = service
        .readResource(affectedId, "fixture://one", workspacePath)
        .catch((error: unknown) => error);
      await originalPeer.readStarted;
      write(replacementPeer.url);
      const latest = (await service.overview(workspacePath)).workspace!;
      expect(
        (await service.readResource(stableId, "fixture://one", workspacePath))
          .content
      ).toBe("resource fixture");
      await service.trustWorkspace(workspacePath, latest.digest, true);
      release();
      const outcome = await original;
      expect(outcome).toBeInstanceOf(Error);
      expect(outcome).toMatchObject({
        message: expect.stringContaining("配置已变化"),
      });
      expect(reads(originalPeer)).toHaveLength(2);
      expect(reads(replacementPeer)).toHaveLength(0);
      expect(
        (await service.readResource(affectedId, "fixture://one", workspacePath))
          .content
      ).toBe("replacement account content");
      expect(reads(replacementPeer)).toHaveLength(1);
    } finally {
      release();
      await service.shutdown();
      await Promise.all([originalPeer.close(), replacementPeer.close()]);
      rmSync(root, { recursive: true, force: true });
    }
  }
);
