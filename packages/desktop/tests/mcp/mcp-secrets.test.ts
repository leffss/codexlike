import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createWorkspaceMcpStore } from "../../src/mcp/workspace-mcp-store";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const crypto = {
  isEncryptionAvailable: async () => true,
  encryptString: async (value: string) =>
    Buffer.from(`encrypted:${Buffer.from(value).toString("base64")}`),
  decryptString: async (value: Buffer) => {
    if (!value.toString().startsWith("encrypted:"))
      throw new Error("corrupt secret");
    return Buffer.from(value.toString().slice(10), "base64").toString();
  },
};
it("scope-owned private secrets resolve declarations without global fallback and survive restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-secrets-"));
  roots.push(root);
  const a = join(root, "a"),
    b = join(root, "b");
  for (const path of [a, b]) {
    mkdirSync(path);
    writeFileSync(
      join(path, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          local: {
            command: "node",
            args: ["${secret:TOKEN}"],
            env: { TOKEN: "${secret:TOKEN}" },
          },
        },
      })
    );
  }
  const store = createWorkspaceMcpStore({
    dir: join(root, "private"),
    safeStorage: crypto,
  });
  await store.setSecret("TOKEN", "a-private", a);
  await store.setSecret("TOKEN", "global-private");
  await store.prepare(b);
  expect(store.inspect(a).servers[0]?.config?.env.TOKEN).toBe("a-private");
  expect(store.inspect(b).servers[0]?.error).toContain("TOKEN");
  await store.setSecret("TOKEN", "b-private", b);
  expect(store.inspect(b).servers[0]?.config?.args).toEqual(["b-private"]);
  expect(store.secretNames(a)).toEqual(["TOKEN"]);
  const restarted = createWorkspaceMcpStore({
    dir: join(root, "private"),
    safeStorage: crypto,
  });
  await restarted.prepare(a);
  expect(restarted.inspect(a).servers[0]?.config?.env.TOKEN).toBe("a-private");
  expect(readFileSync(join(a, ".mcp.json"), "utf8")).toContain(
    "${secret:TOKEN}"
  );
  await restarted.removeSecret("TOKEN", a);
  expect(restarted.inspect(a).servers[0]?.error).toContain("TOKEN");
});
it("references fail closed and validation never quotes expanded credentials", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-reference-"));
  roots.push(root);
  const store = createWorkspaceMcpStore({
    dir: join(root, "private"),
    safeStorage: crypto,
  });
  const declare = (config: unknown) =>
    writeFileSync(
      join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { remote: config } })
    );
  await store.setSecret("TOKEN", "fixture-private-token", root);
  declare({
    type: "http",
    url: "http://${secret:TOKEN}.example/mcp",
    headers: {},
  });
  expect(JSON.stringify(store.inspect(root))).not.toContain(
    "fixture-private-token"
  );
  declare({ command: "node", env: { TOKEN: "${secret:TOKEN:-fallback}" } });
  expect(store.inspect(root).servers[0]?.error).toContain("无效");
  declare({ command: "node", args: ["${secret:TOKEN"] });
  expect(store.inspect(root).servers[0]?.error).toContain("无效");
  declare({
    type: "http",
    url: "https://example.com/mcp",
    authMode: "oauth",
    headers: { Authorization: "Bearer ${secret:TOKEN}" },
  });
  expect(store.inspect(root).servers[0]?.error).toContain("互斥");
});
it("service displays declarations and masks resolved secrets in every ordinary view", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-secret-view-"));
  roots.push(root);
  writeFileSync(
    join(root, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        local: {
          command: "${secret:COMMAND}",
          args: ["${secret:ARG}"],
          env: {},
        },
      },
    })
  );
  const workspaceStore = createWorkspaceMcpStore({
    dir: join(root, "private"),
    safeStorage: crypto,
  });
  await workspaceStore.setSecret("COMMAND", "private-executable", root);
  await workspaceStore.setSecret("ARG", "private-argument", root);
  const { createMcpService } = await import("../../src/mcp/mcp-service");
  const { createMcpStore } = await import("../../src/mcp/mcp-store");
  const service = createMcpService({
    store: createMcpStore({ dir: join(root, "private"), safeStorage: crypto }),
    workspaceStore,
  });
  try {
    const view = await service.overview(root);
    expect(JSON.stringify(view)).not.toMatch(
      /private-executable|private-argument/
    );
    expect(view.workspace?.servers[0]?.config?.command).toBe(
      "${secret:COMMAND}"
    );
  } finally {
    await service.shutdown();
  }
});
it("encryption unavailability and ciphertext corruption preserve the last credential without plaintext fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-secret-failure-"));
  roots.push(root);
  let unavailable = false;
  const storage = {
    ...crypto,
    isEncryptionAvailable: async () => !unavailable,
  };
  const store = createWorkspaceMcpStore({ dir: root, safeStorage: storage });
  await store.setSecret("TOKEN", "durable-fake-secret");
  unavailable = true;
  await expect(store.setSecret("TOKEN", "replacement-secret")).rejects.toThrow(
    "原凭据已保留"
  );
  unavailable = false;
  await store.prepare();
  expect(store.secretNames()).toEqual(["TOKEN"]);
  const { readdirSync } = await import("node:fs");
  const file = join(
    root,
    "mcp-secrets",
    readdirSync(join(root, "mcp-secrets"))[0]!
  );
  const original = readFileSync(file, "utf8");
  expect(original).not.toContain("durable-fake-secret");
  writeFileSync(
    file,
    JSON.stringify({ TOKEN: Buffer.from("corrupt").toString("base64") })
  );
  await expect(store.prepare()).rejects.toThrow("损坏");
  await expect(store.setSecret("OTHER", "new-secret")).rejects.toThrow(
    "原凭据已保留"
  );
  expect(readFileSync(file, "utf8")).toContain(
    Buffer.from("corrupt").toString("base64")
  );
  writeFileSync(file, original);
  await store.prepare();
  expect(store.secretNames()).toEqual(["TOKEN"]);
});
it("a failed atomic credential replacement retains the original ciphertext and cache", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-secret-atomic-"));
  roots.push(root);
  let fail = false;
  const { readdirSync, renameSync } = await import("node:fs");
  const storage = {
    ...crypto,
    encryptString: async (value: string) => {
      const encrypted = await crypto.encryptString(value);
      if (fail) {
        const dir = join(root, "mcp-secrets");
        const file = join(
          dir,
          readdirSync(dir).find((name) => name.endsWith(".json"))!
        );
        renameSync(file, file + ".saved");
        mkdirSync(file);
      }
      return encrypted;
    },
  };
  const store = createWorkspaceMcpStore({ dir: root, safeStorage: storage });
  await store.setSecret("TOKEN", "old-secret");
  const file = join(
    root,
    "mcp-secrets",
    readdirSync(join(root, "mcp-secrets"))[0]!
  );
  const original = readFileSync(file, "utf8");
  fail = true;
  await expect(store.setSecret("TOKEN", "new-secret")).rejects.toThrow(
    "原凭据已保留"
  );
  expect(readFileSync(file + ".saved", "utf8")).toBe(original);
  expect(store.secretNames()).toEqual(["TOKEN"]);
  rmSync(file, { recursive: true });
  renameSync(file + ".saved", file);
  const restarted = createWorkspaceMcpStore({ dir: root, safeStorage: crypto });
  await restarted.prepare();
  expect(restarted.secretNames()).toEqual(["TOKEN"]);
});
it("global declarations resolve their own owner and redact tool results independently of task workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-global-secret-"));
  roots.push(root);
  const { createMcpService } = await import("../../src/mcp/mcp-service");
  const { createMcpStore } = await import("../../src/mcp/mcp-store");
  const { runTool } = await import("@codexlike/agent-core/node");
  const workspaceStore = createWorkspaceMcpStore({
    dir: root,
    safeStorage: crypto,
  });
  const service = createMcpService({
    store: createMcpStore({ dir: root, safeStorage: crypto }),
    workspaceStore,
  });
  try {
    await service.setSecret("TOKEN", "global-fake-credential");
    await service.setSecret("TOKEN", "workspace-fake-credential", root);
    await service.addServer({
      name: "global",
      command: process.execPath,
      args: [
        join(
          __dirname,
          "../../../agent-core/tests/mcp/fixtures/fake-mcp-server.mjs"
        ),
        "credential-proof",
        join(root, "proof"),
        "2a4c7c3a4c498505ec836bf440116647678eac7de00945de2cc4b6c24e32f0cc",
      ],
      env: { TEST_SYNTHETIC_CREDENTIAL: "${secret:TOKEN}" },
    });
    expect(readFileSync(join(root, "proof"), "utf8")).toBe(
      "credential received"
    );
    const tool = service
      .taskTools([], root)
      .find((tool) => tool.name === "mcp_global_echo")!;
    const result = await runTool(
      tool,
      { text: "global-fake-credential" },
      { workspacePath: root, approvalMode: "full-access", taskId: "test" }
    );
    expect(result.output).toBe("echo: [已遮蔽]");
    expect(JSON.stringify(await service.overview(root))).not.toContain(
      "global-fake-credential"
    );
  } finally {
    await service.shutdown();
  }
});
