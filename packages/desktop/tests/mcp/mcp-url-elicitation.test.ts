import { afterEach, expect, it } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMcpStore } from "../../src/mcp/mcp-store";
import { createWorkspaceMcpStore } from "../../src/mcp/workspace-mcp-store";
import { createMcpService } from "../../src/mcp/mcp-service";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const safeStorage = {
  isEncryptionAvailable: async () => true,
  encryptString: async (s: string) => Buffer.from(s),
  decryptString: async (b: Buffer) => b.toString(),
};
it.each(["modern", "legacy"])(
  "%s service keeps private URL targets in active host owners across global/workspace override",
  async (era) => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-url-service-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const workspace = join(dir, "workspace");
    mkdirSync(workspace);
    const opened: string[] = [],
      inspected: string[] = [];
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage }),
      workspaceStore: createWorkspaceMcpStore({ dir, safeStorage }),
      openUrl: async (url) => {
        opened.push(url);
        await fetch(url);
      },
      inspectUrl: async (url) => {
        inspected.push(url);
      },
    });
    cleanup.push(() => service.shutdown());
    const config = {
      name: "external",
      command: process.execPath,
      args: [
        resolve("../agent-core/tests/mcp/fixtures/url-elicitation-server.mjs"),
        era,
      ],
      env: {},
    };
    await service.addServer(config);
    writeFileSync(
      join(workspace, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          external: {
            type: "stdio",
            command: config.command,
            args: config.args,
          },
        },
      })
    );
    let overview = await service.overview(workspace);
    expect(overview.workspace?.trusted).not.toBe(true);
    expect(service.taskTools([], workspace)).toEqual([]);
    await service.trustWorkspace(workspace, overview.workspace!.digest, true);
    for (const path of [undefined, workspace]) {
      let step = 0;
      const result = await service.taskTools([], path)[0]!.execute(
        {},
        {
          workspacePath: path ?? dir,
          taskId: path ? "scoped" : "global",
          toolCallId: "external-call",
          approvalMode: "full-access",
          requestMcpElicitation: async (input) => {
            expect(JSON.stringify(input)).not.toContain("private-once");
            return step++ === 0 ? { action: "inspect" } : { action: "accept" };
          },
        }
      );
      expect(result).toMatchObject({
        isError: false,
        output: "external flow completed",
      });
    }
    expect(opened).toHaveLength(2);
    expect(inspected).toEqual(opened);
    expect(new Set(opened).size).toBe(2);
    overview = await service.overview(workspace);
    expect(
      overview.servers.find((s) => s.source === "global")?.overridden
    ).toBe(true);
    for (const file of readdirSync(dir, { withFileTypes: true }))
      if (file.isFile())
        expect(
          readFileSync(join(dir, file.name)).includes(
            Buffer.from("private-once")
          )
        ).toBe(false);
  }
);
