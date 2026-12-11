import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createWorkspaceMcpStore } from "../../src/mcp/workspace-mcp-store";
import { createMcpStore } from "../../src/mcp/mcp-store";
import { createMcpService } from "../../src/mcp/mcp-service";
import { runTool } from "@codexlike/agent-core/node";
import { pathToFileURL } from "node:url";

it("trusted workspace tools remain isolated, scoped toggles survive restart, and stale tools cannot cross workspaces", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-mcp-"));
  roots.push(root);
  const a = join(root, "a"),
    b = join(root, "b");
  for (const path of [a, b]) mkdirSync(path);
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (value: string) => Buffer.from(value),
    decryptString: async (value: Buffer) => value.toString(),
  };
  const create = () =>
    createMcpService({
      store: createMcpStore({ dir: root, safeStorage }),
      workspaceStore: createWorkspaceMcpStore({ dir: root }),
    });
  let service = create();
  try {
    writeFileSync(
      join(a, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          local: {
            command: process.execPath,
            args: [
              join(
                __dirname,
                "../../../agent-core/tests/mcp/fixtures/fake-mcp-server.mjs"
              ),
            ],
          },
        },
      })
    );
    const review = (await service.overview(a)).workspace!;
    await service.trustWorkspace(a, review.digest, true);
    const tool = service
      .taskTools([], a)
      .find((tool) => tool.name === "mcp_local_echo")!;
    expect(service.taskTools([], b)).toEqual([]);
    expect(
      await runTool(
        tool,
        { text: "scope" },
        { workspacePath: a, approvalMode: "full-access", taskId: "a" }
      )
    ).toEqual({ output: "echo: scope", isError: false });
    expect(
      (
        await runTool(
          tool,
          { text: "scope" },
          { workspacePath: b, approvalMode: "full-access", taskId: "b" }
        )
      ).isError
    ).toBe(true);
    await service.setToolEnabled(tool.name, false, a);
    expect(
      (await service.overview(a)).servers
        .find((server) => server.source === "workspace")
        ?.tools.find((item) => item.name === tool.name)?.enabled
    ).toBe(false);
    expect(service.taskTools([], a).map((tool) => tool.name)).not.toContain(
      tool.name
    );
    await service.shutdown();
    service = create();
    await service.startup();
    expect((await service.overview(a)).workspace?.trusted).toBe(true);
    expect(service.taskTools([], a).map((tool) => tool.name)).not.toContain(
      tool.name
    );
    await service.setToolEnabled(tool.name, true, a);
    expect(service.taskTools([], a).map((tool) => tool.name)).toContain(
      tool.name
    );
    await service.trustWorkspace(a, review.digest, false);
    expect(service.taskTools([], a)).toEqual([]);
  } finally {
    await service.shutdown();
  }
});

it("untrusted and invalid workspace overrides hide global tools without connecting", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-mcp-"));
  roots.push(root);
  const a = join(root, "a");
  const b = join(root, "b");
  mkdirSync(a);
  mkdirSync(b);
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (value: string) => Buffer.from(value),
    decryptString: async (value: Buffer) => value.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir: root, safeStorage }),
    workspaceStore: createWorkspaceMcpStore({ dir: root }),
  });
  try {
    await service.addServer({
      name: "same",
      command: process.execPath,
      args: [
        join(
          __dirname,
          "../../../agent-core/tests/mcp/fixtures/fake-mcp-server.mjs"
        ),
      ],
    });
    writeFileSync(
      join(a, ".mcp.json"),
      JSON.stringify({ mcpServers: { same: { command: "must-never-spawn" } } })
    );
    expect(service.taskTools([], a)).toEqual([]);
    expect(service.taskTools([], b).map((tool) => tool.name)).toContain(
      "mcp_same_echo"
    );
    const overview = await service.overview(a);
    expect(overview.workspace?.trusted).toBe(false);
    expect(
      overview.servers.find((server) => server.source === "workspace")?.status
    ).toBe("disconnected");
    writeFileSync(
      join(a, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          same: { type: "http", url: "http://unsafe.example/mcp" },
        },
      })
    );
    expect(service.taskTools([], a)).toEqual([]);
    expect(
      (await service.overview(a)).servers.find(
        (server) => server.source === "workspace"
      )?.error
    ).toMatch(/HTTPS/);
    await expect(
      service.setToolEnabled("mcp_same_echo", false, a)
    ).rejects.toThrow(/工作区/);
    expect(service.taskTools([], b).map((tool) => tool.name)).toContain(
      "mcp_same_echo"
    );
  } finally {
    await service.shutdown();
  }
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it("malformed JSON diagnostics never expose source credential snippets through overview", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-mcp-"));
  roots.push(root);
  const a = join(root, "a");
  mkdirSync(a);
  writeFileSync(join(a, ".mcp.json"), "FAKEKEY123");
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (value: string) => Buffer.from(value),
    decryptString: async (value: Buffer) => value.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir: root, safeStorage }),
    workspaceStore: createWorkspaceMcpStore({ dir: root }),
  });
  try {
    const view = await service.overview(a);
    expect(JSON.stringify(view)).not.toContain("FAKEKEY123");
    expect(view.workspace?.error).toMatch(/JSON.*语法/);
  } finally {
    await service.shutdown();
  }
});

it("workspace stdio relative script arguments run in that workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-mcp-"));
  roots.push(root);
  const a = join(root, "relative-workspace");
  mkdirSync(a);
  writeFileSync(
    join(a, "server.mjs"),
    `import ${JSON.stringify(pathToFileURL(join(__dirname, "../../../agent-core/tests/mcp/fixtures/fake-mcp-server.mjs")).href)};`
  );
  writeFileSync(
    join(a, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        relative: { command: process.execPath, args: ["server.mjs"] },
      },
    })
  );
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (value: string) => Buffer.from(value),
    decryptString: async (value: Buffer) => value.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir: root, safeStorage }),
    workspaceStore: createWorkspaceMcpStore({ dir: root }),
  });
  try {
    const review = (await service.overview(a)).workspace!;
    await service.trustWorkspace(a, review.digest, true);
    expect(service.taskTools([], a).map((tool) => tool.name)).toContain(
      "mcp_relative_echo"
    );
  } finally {
    await service.shutdown();
  }
});

it("normalized server collisions expose a concrete problem and never select an arbitrary tool", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-mcp-"));
  roots.push(root);
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (value: string) => Buffer.from(value),
    decryptString: async (value: Buffer) => value.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir: root, safeStorage }),
  });
  try {
    for (const name of ["a-b", "a_b"])
      await service.addServer({
        name,
        command: process.execPath,
        args: [
          join(
            __dirname,
            "../../../agent-core/tests/mcp/fixtures/fake-mcp-server.mjs"
          ),
        ],
      });
    expect(service.taskTools()).toEqual([]);
    expect(
      (await service.overview()).servers.every((server) =>
        server.error?.includes("撞名")
      )
    ).toBe(true);
  } finally {
    await service.shutdown();
  }
});

it("workspace trust binds reviewed content and actual workspace across restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-mcp-"));
  roots.push(root);
  const a = join(root, "a");
  const b = join(root, "b");
  for (const path of [a, b]) {
    mkdirSync(path);
    writeFileSync(
      join(path, ".mcp.json"),
      JSON.stringify({
        mcpServers: { same: { command: "node", args: ["server.mjs"] } },
      })
    );
  }
  const store = createWorkspaceMcpStore({
    dir: join(root, "missing", "state"),
  });
  const first = store.inspect(a);
  expect(first.trusted).toBe(false);
  expect(first.servers[0]?.config?.command).toBe("node");
  store.trust(a, first.digest, true);
  expect(
    createWorkspaceMcpStore({ dir: join(root, "missing", "state") }).inspect(a)
      .trusted
  ).toBe(true);
  expect(store.inspect(b).trusted).toBe(false);
  writeFileSync(
    join(a, ".mcp.json"),
    JSON.stringify({ mcpServers: { same: { command: "other" } } })
  );
  expect(store.inspect(a).trusted).toBe(false);
  expect(() => store.trust(a, first.digest, true)).toThrow(/变化/);
});

it("trust ignores JSON formatting and object order but binds resolved server values", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-mcp-"));
  roots.push(root);
  const file = join(root, ".mcp.json");
  const store = createWorkspaceMcpStore({ dir: join(root, "state") });
  writeFileSync(
    file,
    '{"mcpServers":{"local":{"command":"node","env":{"B":"two","A":"one"}},"second":{"command":"node"}}}'
  );
  const first = store.inspect(root);
  store.trust(root, first.digest, true);
  writeFileSync(
    file,
    '{ "mcpServers": {"second":{"command":"node"},"local": {"env":{"A":"one","B":"two"}, "command":"node"}}}'
  );
  expect(store.inspect(root)).toMatchObject({
    trusted: true,
    digest: first.digest,
  });
});

it("changed declarations block only affected tools and deleted overrides never fall back", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-live-"));
  roots.push(root);
  const workspacePath = join(root, "workspace");
  mkdirSync(workspacePath);
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (value: string) => Buffer.from(value),
    decryptString: async (value: Buffer) => value.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir: root, safeStorage }),
    workspaceStore: createWorkspaceMcpStore({ dir: root }),
  });
  const config = {
    command: process.execPath,
    args: [
      join(
        __dirname,
        "../../../agent-core/tests/mcp/fixtures/fake-mcp-server.mjs"
      ),
    ],
  };
  const file = join(workspacePath, ".mcp.json");
  const context = {
    workspacePath,
    taskId: "live",
    approvalMode: "full-access" as const,
  };
  try {
    await service.addServer({ name: "same", ...config });
    await service.addServer({ name: "other", ...config });
    const oldGlobal = service
      .taskTools([], workspacePath)
      .find((tool) => tool.name === "mcp_same_echo")!;
    writeFileSync(
      file,
      JSON.stringify({ mcpServers: { same: config, stable: config } })
    );
    expect((await runTool(oldGlobal, { text: "stale" }, context)).isError).toBe(
      true
    );
    const review = (await service.overview(workspacePath)).workspace!;
    await service.trustWorkspace(workspacePath, review.digest, true);
    const old = service
      .taskTools([], workspacePath)
      .find((tool) => tool.name === "mcp_same_echo")!;
    const changed = new Promise<void>((resolve) => {
      const unsubscribe = service.subscribe(() => {
        unsubscribe();
        resolve();
      });
    });
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          same: { ...config, env: { VERSION: "two" } },
          stable: config,
        },
      })
    );
    await changed;
    expect(
      service.taskTools([], workspacePath).map((tool) => tool.name)
    ).toContain("mcp_stable_echo");
    expect(
      service.taskTools([], workspacePath).map((tool) => tool.name)
    ).not.toContain("mcp_same_echo");
    expect((await runTool(old, { text: "stale" }, context)).isError).toBe(true);
    expect(service.taskTools([], root).map((tool) => tool.name)).toContain(
      "mcp_same_echo"
    );
    await service.setToolEnabled("mcp_stable_echo", false, workspacePath);
    expect(
      service.taskTools([], workspacePath).map((tool) => tool.name)
    ).not.toContain("mcp_stable_echo");
    await service.setToolEnabled("mcp_stable_echo", true, workspacePath);
    await service.trustWorkspace(
      workspacePath,
      (await service.overview(workspacePath)).workspace!.digest,
      false
    );
    expect(
      service.taskTools([], workspacePath).map((tool) => tool.name)
    ).toContain("mcp_stable_echo");
    rmSync(file);
    expect(
      service.taskTools([], workspacePath).map((tool) => tool.name)
    ).not.toContain("mcp_same_echo");
    expect(
      service.taskTools([], workspacePath).map((tool) => tool.name)
    ).toContain("mcp_other_echo");
  } finally {
    await service.shutdown();
  }
});

it("deleted untrusted overrides retain their global fallback barrier after restart", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-mcp-shadow-"));
  roots.push(root);
  const state = join(root, "state");
  const file = join(root, ".mcp.json");
  writeFileSync(
    file,
    JSON.stringify({ mcpServers: { same: { command: "never-trusted" } } })
  );
  createWorkspaceMcpStore({ dir: state }).inspect(root);
  rmSync(file);
  expect(createWorkspaceMcpStore({ dir: state }).inspect(root)).toMatchObject({
    shadowedNames: ["same"],
    trusted: false,
  });
});
