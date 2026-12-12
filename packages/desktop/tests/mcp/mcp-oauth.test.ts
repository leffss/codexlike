import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createMcpOAuth } from "@codexlike/agent-core/node";
import { createMcpService } from "../../src/mcp/mcp-service";
import { createMcpStore } from "../../src/mcp/mcp-store";
import { createWorkspaceMcpStore } from "../../src/mcp/workspace-mcp-store";
import { createMcpOAuthVault } from "../../src/mcp/mcp-oauth-vault";
// @ts-expect-error shared local OAuth fixture
import { startOAuthFixture } from "../../../agent-core/tests/mcp/fixtures/oauth-server.mjs";
// @ts-expect-error shared real protocol fixture
import { startHttpMcpFixture } from "../../../agent-core/tests/mcp/fixtures/http-mcp-server.mjs";
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it("global server account is shared while same-name workspace overrides own separate OAuth identities", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-owners-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const paths = [join(dir, "a"), join(dir, "b")];
  for (const path of paths) mkdirSync(path);
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage: crypto }),
    workspaceStore: createWorkspaceMcpStore({ dir, safeStorage: crypto }),
    oauth,
  });
  cleanup.push(() => service.shutdown());
  const global = await service.addServer({
    name: "remote",
    type: "http",
    authMode: "oauth",
    url: peer.url,
  });
  await service.login(global.config.id);
  for (const path of paths) {
    const result = await service.taskTools([], path)[0]!.execute(
      {},
      {
        taskId: "task",
        workspacePath: path,
        approvalMode: "assist",
        toolCallId: "shared",
      }
    );
    expect(result.output).toBe("account-1");
  }
  for (const path of paths) {
    writeFileSync(
      join(path, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote: { type: "http", authMode: "oauth", url: peer.url },
        },
      })
    );
    const before = await service.overview(path);
    await service.trustWorkspace(path, before.workspace!.digest, true);
    const scoped = (await service.overview(path)).servers.find(
      (server) => server.source === "workspace"
    )!;
    await service.login(scoped.config.id, path);
  }
  const results = await Promise.all(
    paths.map((path, index) =>
      service.taskTools([], path)[0]!.execute(
        {},
        {
          taskId: "task-" + index,
          workspacePath: path,
          approvalMode: "assist",
          toolCallId: "scoped-" + index,
        }
      )
    )
  );
  expect(results.map((result) => result.output)).toEqual([
    "account-2",
    "account-3",
  ]);
  expect(
    (await service.overview(paths[0])).servers.find(
      (server) => server.source === "global"
    )?.overridden
  ).toBe(true);
});
const crypto = {
  isEncryptionAvailable: async () => true,
  encryptString: async (value: string) =>
    Buffer.from("sealed:" + Buffer.from(value).toString("base64")),
  decryptString: async (value: Buffer) => {
    if (!value.toString().startsWith("sealed:")) throw new Error("corrupt");
    return Buffer.from(value.toString().slice(7), "base64").toString();
  },
};
it("service OAuth pre-registration stays encrypted and separate from named secrets and redacts returned server content", async () => {
  const peer = await startOAuthFixture({
    mode: "pre-registration",
    echoToken: true,
  });
  cleanup.push(peer.close);
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-service-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const privateDir = join(dir, "missing-parent", "private");
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: createMcpOAuthVault({ dir: privateDir, safeStorage: crypto }),
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage: crypto }),
    workspaceStore: createWorkspaceMcpStore({ dir, safeStorage: crypto }),
    oauth,
  });
  cleanup.push(() => service.shutdown());
  const view = await service.addServer({
    name: "remote",
    type: "http",
    authMode: "oauth",
    url: peer.url,
  });
  await expect(service.login(view.config.id)).rejects.toThrow("Client ID");
  await service.configureOAuth(view.config.id, {
    issuer: peer.issuer,
    clientId: "registered-client",
    clientSecret: "never-show-secret",
  });
  await service.login(view.config.id);
  expect((await service.overview()).servers[0]?.status).toBe("connected");
  expect(await service.secretNames()).toEqual([]);
  const disk = readdirSync(join(privateDir, "mcp-oauth"))
    .map((file) => readFileSync(join(privateDir, "mcp-oauth", file), "utf8"))
    .join("");
  expect(disk).not.toContain("never-show-secret");
  expect(disk).not.toContain("oauth-1");
  const tool = service.taskTools([], dir)[0]!;
  expect(tool.description).not.toContain("oauth-1");
  const result = await tool.execute(
    {},
    {
      taskId: "parent",
      workspacePath: dir,
      approvalMode: "assist",
      toolCallId: "call",
    }
  );
  expect(result.output).not.toContain("oauth-1");
  peer.expire();
  const reauthenticated = await service.taskTools([], dir)[0]!.execute(
    {},
    {
      taskId: "parent",
      workspacePath: dir,
      approvalMode: "full-access",
      toolCallId: "renew",
      requestMcpElicitation: async () => ({
        action: "accept",
        content: { allow: true },
      }),
    }
  );
  expect(reauthenticated.isError).toBe(false);
  await expect
    .poll(async () => (await service.overview()).servers[0]?.status)
    .toBe("connected");
  expect(
    (
      await service.taskTools([], dir)[0]!.execute(
        {},
        {
          taskId: "parent",
          workspacePath: dir,
          approvalMode: "assist",
          toolCallId: "new-account",
        }
      )
    ).isError
  ).toBe(false);
  expect(
    (
      await tool.execute(
        {},
        {
          taskId: "parent",
          workspacePath: dir,
          approvalMode: "assist",
          toolCallId: "same-grant",
        }
      )
    ).isError
  ).toBe(true);
  await service.logout(view.config.id);
  expect((await service.overview()).servers[0]?.status).toBe("disconnected");
  expect(await oauth.authorization("global", view.config)).toBeUndefined();
  expect(JSON.stringify(await service.overview())).not.toContain(
    "never-show-secret"
  );
});

it("OAuth vault refuses unavailable encryption and corrupt records without overwriting old identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-vault-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const key = "a".repeat(64);
  const vault = createMcpOAuthVault({ dir, safeStorage: crypto });
  await vault.write(key, {
    issuer: "https://issuer.example",
    tokens: { access_token: "secret-token" },
  });
  expect(
    await createMcpOAuthVault({ dir, safeStorage: crypto }).read(key)
  ).toEqual({
    issuer: "https://issuer.example",
    tokens: { access_token: "secret-token" },
  });
  const file = join(dir, "mcp-oauth", key + ".json"),
    old = readFileSync(file, "utf8");
  const blocked = createMcpOAuthVault({
    dir,
    safeStorage: { ...crypto, isEncryptionAvailable: async () => false },
  });
  await expect(
    blocked.write(key, { issuer: "https://other.example" })
  ).rejects.toThrow("加密");
  expect(readFileSync(file, "utf8")).toBe(old);
  writeFileSync(file, JSON.stringify({ encrypted: "invalid-opaque-record" }));
  const corrupt = readFileSync(file, "utf8");
  await expect(vault.read(key)).rejects.toThrow("损坏");
  await expect(
    vault.write(key, { issuer: "https://other.example" })
  ).rejects.toThrow("损坏");
  expect(readFileSync(file, "utf8")).toBe(corrupt);
});

it("a canceled OAuth owner cannot finish a credential write after encryption was already started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-write-fence-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const key = "f".repeat(64),
    initial = createMcpOAuthVault({ dir, safeStorage: crypto });
  await initial.write(key, {
    issuer: "https://issuer.example",
    tokens: { access_token: "old" },
  });
  let release!: () => void, started!: () => void;
  const encrypting = new Promise<void>((resolve) => {
      started = resolve;
    }),
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
  let active = true;
  const vault = createMcpOAuthVault({
    dir,
    safeStorage: {
      ...crypto,
      encryptString: async (value) => {
        started();
        await hold;
        return crypto.encryptString(value);
      },
    },
  });
  const write = vault.write(
    key,
    { issuer: "https://issuer.example", tokens: { access_token: "late" } },
    () => {
      if (!active) throw new Error("owner stopped");
    }
  );
  const rejected = expect(write).rejects.toThrow();
  await encrypting;
  active = false;
  release();
  await rejected;
  expect(await initial.read(key)).toEqual({
    issuer: "https://issuer.example",
    tokens: { access_token: "old" },
  });
});

it("settings login retires the manager generation before opening a replacement account while old tool captures stay fenced", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-retire-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let hold = false,
    browser = "";
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
    openBrowser: async (url) => {
      if (hold) {
        browser = url;
        return;
      }
      await fetch(url);
    },
  });
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage: crypto }),
    workspaceStore: createWorkspaceMcpStore({ dir, safeStorage: crypto }),
    oauth,
  });
  cleanup.push(() => service.shutdown());
  const added = await service.addServer({
    name: "remote",
    type: "http",
    authMode: "oauth",
    url: peer.url,
  });
  await service.login(added.config.id);
  const captured = service.taskTools([], dir)[0]!;
  hold = true;
  const replacing = service.login(added.config.id);
  void replacing.catch(() => {});
  while (!browser) await new Promise((resolve) => setTimeout(resolve, 5));
  const stale = await captured.execute(
    {},
    {
      taskId: "task",
      workspacePath: dir,
      approvalMode: "assist",
      toolCallId: "stale",
    }
  );
  expect(stale.isError).toBe(true);
  expect(peer.calls()).toBe(0);
  await fetch(browser);
  await replacing;
  expect(
    (
      await captured.execute(
        {},
        {
          taskId: "task",
          workspacePath: dir,
          approvalMode: "assist",
          toolCallId: "still-stale",
        }
      )
    ).isError
  ).toBe(true);
  const current = await service.taskTools([], dir)[0]!.execute(
    {},
    {
      taskId: "task",
      workspacePath: dir,
      approvalMode: "assist",
      toolCallId: "current",
    }
  );
  expect(current.output).toBe("account-2");
});

it("encrypted refreshed credentials restore a fresh service while logout during encryption cannot resurrect them", async () => {
  const peer = await startOAuthFixture({ refresh: true, echoToken: true });
  cleanup.push(peer.close);
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-rotation-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let begin!: () => void;
  let release!: () => void;
  let hold = false;
  const begun = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const safeStorage = {
    ...crypto,
    encryptString: async (value: string) => {
      if (hold && value.includes('"access_token":"oauth-3"')) {
        begin();
        await gate;
      }
      return crypto.encryptString(value);
    },
  };
  let browsers = 0;
  function fresh() {
    const oauth = createMcpOAuth({
      allowLoopbackHttp: true,
      storage: createMcpOAuthVault({ dir, safeStorage }),
      openBrowser: async (url) => {
        browsers++;
        await fetch(url);
      },
    });
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage }),
      oauth,
    });
    cleanup.push(() => service.shutdown());
    return { oauth, service };
  }
  const first = fresh();
  const view = await first.service.addServer({
    name: "remote",
    type: "http",
    authMode: "oauth",
    url: peer.url,
  });
  await first.service.login(view.config.id);
  peer.expire();
  const execute = (service: ReturnType<typeof createMcpService>) =>
    service.taskTools([], dir)[0]!.execute(
      {},
      {
        taskId: "task",
        workspacePath: dir,
        approvalMode: "assist",
        toolCallId: "call",
      }
    );
  const result = await execute(first.service);
  expect(result.isError).toBe(false);
  expect(result.output).not.toContain("oauth-2");
  await first.service.shutdown();
  const restarted = fresh();
  await restarted.service.startup();
  expect((await restarted.service.overview()).servers[0]?.status).toBe(
    "connected"
  );
  expect((await execute(restarted.service)).isError).toBe(false);
  expect(browsers).toBe(1);
  peer.expire();
  hold = true;
  const pending = execute(restarted.service);
  await begun;
  const logout = restarted.service.logout(view.config.id);
  release();
  await logout;
  expect((await pending).isError).toBe(true);
  await restarted.service.shutdown();
  const afterLogout = fresh();
  await afterLogout.service.startup();
  expect((await afterLogout.service.overview()).servers[0]?.status).toBe(
    "failed"
  );
  expect(browsers).toBe(1);
  const disk = readdirSync(join(dir, "mcp-oauth"))
    .map((file) => readFileSync(join(dir, "mcp-oauth", file), "utf8"))
    .join("");
  expect(disk).not.toMatch(/oauth-[123]|refresh-[123]/);
});

it("logout during token exchange cannot publish late ready inventory or disturb another server", async () => {
  let started!: () => void;
  let release!: () => void;
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const peer = await startOAuthFixture({
    beforeExchange: async () => {
      started();
      await gate;
    },
  });
  const other = await startOAuthFixture();
  cleanup.push(peer.close, other.close);
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-late-ready-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage: crypto }),
    oauth,
  });
  cleanup.push(() => service.shutdown());
  const stable = await service.addServer({
    name: "stable",
    type: "http",
    authMode: "oauth",
    url: other.url,
  });
  await service.login(stable.config.id);
  const changing = await service.addServer({
    name: "changing",
    type: "http",
    authMode: "oauth",
    url: peer.url,
  });
  const login = service.login(changing.config.id);
  const outcome = expect(login).rejects.toThrow(/取消|变化/);
  await begun;
  await service.logout(changing.config.id);
  release();
  await outcome;
  const overview = await service.overview();
  expect(
    overview.servers.find((server) => server.config.id === changing.config.id)
      ?.status
  ).toBe("disconnected");
  expect(
    overview.servers.find((server) => server.config.id === stable.config.id)
      ?.status
  ).toBe("connected");
  expect(service.taskTools([], dir).map((tool) => tool.name)).toEqual([
    "mcp_stable_account",
  ]);
  expect(
    peer.requests.filter(
      (entry: { rpc?: { method?: string }; headers: Record<string, string> }) =>
        entry.rpc?.method === "tools/list" && entry.headers.authorization
    )
  ).toHaveLength(0);
});

it.each(["modern", "legacy"])(
  "%s resource retry cannot follow an explicit OAuth account replacement",
  async (era) => {
    let started!: () => void;
    let release!: () => void;
    const begun = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const peer = await startOAuthFixture({
      era,
      resources: true,
      failFirstRead: true,
      onResourceRead: async (attempt: number) => {
        if (attempt === 1) {
          started();
          await gate;
        }
      },
    });
    cleanup.push(peer.close);
    const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-read-generation-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const oauth = createMcpOAuth({
      allowLoopbackHttp: true,
      storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
      openBrowser: async (url) => {
        await fetch(url);
      },
    });
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage: crypto }),
      oauth,
    });
    cleanup.push(() => service.shutdown());
    const view = await service.addServer({
      name: "remote",
      type: "http",
      authMode: "oauth",
      url: peer.url,
    });
    await service.login(view.config.id);
    const read = service.readResource(view.config.id, "fixture://account");
    const outcome = expect(read).rejects.toThrow("配置已变化");
    await begun;
    await service.login(view.config.id);
    release();
    await outcome;
    expect(peer.resourceReads()).toBe(1);
    expect(
      (await service.readResource(view.config.id, "fixture://account")).content
    ).toBe("resource-account-2");
    expect(peer.resourceReads()).toBe(2);
  }
);

it.each(["modern", "legacy"])(
  "%s OAuth account replacement ends old subscriptions and rejects late completion without replay",
  async (era) => {
    let started!: () => void;
    let release!: () => void;
    let completions = 0;
    const begun = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const peer = await startOAuthFixture({
      era,
      resources: true,
      subscribe: true,
      completion: async (authorization: string) => {
        if (++completions === 1) {
          started();
          await gate;
        }
        return { values: ["account-" + authorization.split("-")[1]] };
      },
    });
    cleanup.push(peer.close);
    const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-watch-completion-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const oauth = createMcpOAuth({
      allowLoopbackHttp: true,
      storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
      openBrowser: async (url) => {
        await fetch(url);
      },
    });
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage: crypto }),
      oauth,
    });
    cleanup.push(() => service.shutdown());
    const controller = new AbortController();
    cleanup.push(() => {
      controller.abort();
      release();
    });
    const view = await service.addServer({
      name: "remote",
      type: "http",
      authMode: "oauth",
      url: peer.url,
    });
    await service.login(view.config.id);
    let ready = false;
    const events: string[] = [];
    const lifetime = service.listenResources(
      view.config.id,
      ["fixture://account"],
      dir,
      {
        timeout: 2000,
        signal: controller.signal,
        onReady: () => {
          ready = true;
        },
        onNotification: (event) => {
          events.push(String(event.params.uri));
        },
      }
    );
    const ended = lifetime.catch((error: unknown) => error);
    await expect.poll(() => ready).toBe(true);
    peer.updated("fixture://account");
    await expect.poll(() => events.length).toBe(1);
    const pending = service.completeArgument(
      view.config.id,
      { type: "ref/resource", uri: "fixture://{name}" },
      { name: "name", value: "a" },
      {},
      dir
    );
    const stale = expect(pending).rejects.toThrow();
    await begun;
    await service.login(view.config.id);
    release();
    await stale;
    expect(await ended).toBeInstanceOf(Error);
    peer.updated("fixture://account");
    expect(events).toEqual(["fixture://account"]);
    expect(
      peer.requests.filter(
        (entry: { rpc?: { method?: string } }) =>
          entry.rpc?.method ===
          (era === "modern" ? "subscriptions/listen" : "resources/subscribe")
      )
    ).toHaveLength(1);
    expect(
      (
        await service.completeArgument(
          view.config.id,
          { type: "ref/resource", uri: "fixture://{name}" },
          { name: "name", value: "a" },
          {},
          dir
        )
      ).values
    ).toEqual(["account-2"]);
  }
);

it("changed resolved secret headers cannot restore an old OAuth account after a fresh service restart", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-material-header-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let browsers = 0;
  function fresh() {
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage: crypto }),
      workspaceStore: createWorkspaceMcpStore({ dir, safeStorage: crypto }),
      oauth: createMcpOAuth({
        allowLoopbackHttp: true,
        storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
        openBrowser: async (url) => {
          browsers++;
          await fetch(url);
        },
      }),
    });
    cleanup.push(() => service.shutdown());
    return service;
  }
  const first = fresh();
  await first.setSecret("TENANT", "private-tenant-a");
  const view = await first.addServer({
    name: "remote",
    type: "http",
    authMode: "oauth",
    url: peer.url,
    headers: { "X-Tenant": "${secret:TENANT}" },
  });
  await first.login(view.config.id);
  await first.shutdown();
  const unchanged = fresh();
  await unchanged.startup();
  expect((await unchanged.overview()).servers[0]?.status).toBe("connected");
  await unchanged.setSecret("TENANT", "private-tenant-b");
  await unchanged.shutdown();
  const before = peer.requests.length;
  const changed = fresh();
  await changed.startup();
  expect((await changed.overview()).servers[0]?.status).toBe("failed");
  expect(
    peer.requests
      .slice(before)
      .every(
        (entry: { path: string; headers: Record<string, string> }) =>
          entry.path !== "/mcp" || !entry.headers.authorization
      )
  ).toBe(true);
  expect(browsers).toBe(1);
});

it("OAuth credentials overlapping host words preserve workspace routing and safe peer tools", async () => {
  const peer = await startOAuthFixture({ mode: "pre-registration" });
  cleanup.push(peer.close);
  const dir = mkdtempSync(join(tmpdir(), "mcp-workspace-routing-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage: crypto }),
    workspaceStore: createWorkspaceMcpStore({ dir, safeStorage: crypto }),
    oauth,
  });
  cleanup.push(() => service.shutdown());
  const original = await service.addServer({
    name: "workspace",
    type: "http",
    authMode: "oauth",
    url: peer.url,
  });
  await service.configureOAuth(original.config.id, {
    issuer: peer.issuer,
    clientId: "registered-client",
    clientSecret: "workspace",
  });
  await service.login(original.config.id);
  writeFileSync(
    join(dir, ".mcp.json"),
    JSON.stringify({ mcpServers: { local: { type: "http", url: peer.url } } })
  );
  const review = await service.overview(dir);
  expect(review.workspace!.workspacePath).toBe(dir.toLowerCase());
  expect(review.servers[0]!.config.id).toBe(original.config.id);
  expect(review.servers[0]!.config.name).toBe("workspace");
  expect(service.taskTools([], dir).map((tool) => tool.name)).toContain(
    "mcp_workspace_account"
  );
});

it("OAuth secret echoes in peer tool names and schema keys are quarantined without rewriting wire schemas", async () => {
  const secret = "fixture-private-key";
  const peer = await startOAuthFixture({
    mode: "pre-registration",
    extraTools: [
      { name: secret, inputSchema: { type: "object" } },
      {
        name: "unsafe_schema",
        inputSchema: {
          type: "object",
          properties: { [secret]: { type: "string" } },
        },
      },
    ],
  });
  cleanup.push(peer.close);
  const dir = mkdtempSync(join(tmpdir(), "mcp-oauth-keys-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage: crypto }),
    workspaceStore: createWorkspaceMcpStore({ dir, safeStorage: crypto }),
    oauth,
  });
  cleanup.push(() => service.shutdown());
  const view = await service.addServer({
    name: "remote",
    type: "http",
    authMode: "oauth",
    url: peer.url,
  });
  await service.configureOAuth(view.config.id, {
    issuer: peer.issuer,
    clientId: "registered-client",
    clientSecret: secret,
  });
  await service.login(view.config.id);
  expect(service.taskTools().map((tool) => tool.name)).toEqual([
    "mcp_remote_account",
  ]);
  expect(JSON.stringify(await service.overview())).not.toContain(secret);
});

it.each(["ask", "assist", "full-access"] as const)(
  "%s keeps concurrent main/child owners and another workspace isolated across configuration and account changes",
  async (approvalMode) => {
    const peer = await startOAuthFixture({ era: "modern" });
    const replacement = await startOAuthFixture({ era: "modern" });
    cleanup.push(peer.close, replacement.close);
    const dir = mkdtempSync(join(tmpdir(), "mcp-concurrent-scopes-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const paths = [join(dir, "a"), join(dir, "b")];
    paths.forEach((path) => mkdirSync(path));
    let browsers = 0;
    const oauth = createMcpOAuth({
      allowLoopbackHttp: true,
      storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
      openBrowser: async (url) => {
        browsers++;
        await fetch(url);
      },
    });
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage: crypto }),
      workspaceStore: createWorkspaceMcpStore({ dir, safeStorage: crypto }),
      oauth,
    });
    cleanup.push(() => service.shutdown());
    const global = await service.addServer({
      name: "remote",
      type: "http",
      authMode: "oauth",
      url: peer.url,
    });
    await service.login(global.config.id);
    const stable = await service.addServer({
      name: "stable",
      type: "http",
      authMode: "oauth",
      url: peer.url,
    });
    await service.login(stable.config.id);
    const write = (path: string, url: string) =>
      writeFileSync(
        join(path, ".mcp.json"),
        JSON.stringify({
          mcpServers: { remote: { type: "http", authMode: "oauth", url } },
        })
      );
    const ids: string[] = [];
    for (const path of paths) {
      write(path, peer.url);
      const pending = await service.overview(path);
      expect(
        service
          .taskTools([], path)
          .some((tool) => tool.name === "mcp_remote_account")
      ).toBe(false);
      expect(browsers).toBe(2 + ids.length);
      await service.trustWorkspace(path, pending.workspace!.digest, true);
      const id = pending.workspace!.servers[0]!.id;
      ids.push(id);
      await service.login(id, path);
    }
    const release = peer.holdCalls();
    cleanup.push(release);
    const contexts = [
      { workspacePath: paths[0]!, taskId: "a-main", toolCallId: "a-main" },
      {
        workspacePath: paths[0]!,
        taskId: "a-main",
        executorId: "a-child",
        toolCallId: "a-child",
      },
      {
        workspacePath: paths[1]!,
        taskId: "b-main",
        executorId: "b-child",
        toolCallId: "b-child",
      },
      { workspacePath: paths[1]!, taskId: "b-main", toolCallId: "stable" },
    ];
    const captured = service
      .taskTools([], paths[0])
      .find((tool) => tool.name === "mcp_remote_account")!;
    const pending = contexts.map((context, index) =>
      service
        .taskTools([], context.workspacePath)
        .find(
          (tool) =>
            tool.name ===
            (index === 3 ? "mcp_stable_account" : "mcp_remote_account")
        )!
        .execute({}, { ...context, approvalMode })
    );
    await expect.poll(() => peer.calls()).toBe(4);
    write(paths[0]!, replacement.url);
    const changed = await service.overview(paths[0]);
    expect(changed.workspace!.trusted).toBe(false);
    await service.trustWorkspace(paths[0]!, changed.workspace!.digest, true);
    await service.login(ids[0]!, paths[0]);
    await service.setToolEnabled("mcp_remote_account", false, paths[0]);
    await service.setResourcesEnabled(ids[0]!, false, paths[0]);
    await service.setPromptsEnabled(ids[0]!, false, paths[0]);
    await service.setSubscriptionsEnabled(ids[0]!, false, paths[0]);
    release();
    const results = await Promise.all(pending);
    expect(results.map((result) => result.output)).toEqual([
      "account-3",
      "account-3",
      "account-4",
      "account-2",
    ]);
    expect(replacement.calls()).toBe(0);
    expect(
      (await captured.execute({}, { ...contexts[0]!, approvalMode })).isError
    ).toBe(true);
    expect(
      service
        .taskTools([], paths[0])
        .some((tool) => tool.name === "mcp_remote_account")
    ).toBe(false);
    const other = await service.overview(paths[1]);
    const b = other.servers.find((server) => server.config.id === ids[1])!;
    expect([
      b.resourcesEnabled,
      b.promptsEnabled,
      b.subscriptionsEnabled,
    ]).toEqual([true, true, true]);
    expect(
      (
        await service
          .taskTools([], paths[1])
          .find((tool) => tool.name === "mcp_remote_account")!
          .execute({}, { ...contexts[2]!, approvalMode })
      ).output
    ).toBe("account-4");
    await service.setToolEnabled("mcp_remote_account", true, paths[0]);
    expect(
      (
        await service
          .taskTools([], paths[0])
          .find((tool) => tool.name === "mcp_remote_account")!
          .execute({}, { ...contexts[0]!, approvalMode })
      ).output
    ).toBe("account-1");
    expect(peer.calls()).toBe(5);
    expect(replacement.calls()).toBe(1);
    expect(browsers).toBe(5);
  }
);

it.each(["static", "named", "oauth"])(
  "%s credentials echoed as JSON keys stay out of model inventory, results and persisted resource/prompt snapshots",
  async (kind) => {
    const secret = "credential_echo_key";

    const peer = await startHttpMcpFixture({
      era: "modern",
      tools: [
        { name: "safe", inputSchema: { type: "object" } },
        { name: secret, inputSchema: { type: "object" } },
        {
          name: "unsafe_schema",
          inputSchema: {
            type: "object",
            properties: { [secret]: { type: "string" } },
          },
        },
      ],
      structuredContent: { [secret]: "echo" },
      resourceText: JSON.stringify({ [secret]: "resource" }),
      promptMessages: async () => [
        {
          role: "user",
          content: {
            type: "text",
            text: JSON.stringify({ [secret]: "prompt" }),
          },
        },
      ],
    });
    cleanup.push(peer.close);
    const dir = mkdtempSync(join(tmpdir(), "mcp-json-credential-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const oauth = createMcpOAuth({
      allowLoopbackHttp: true,
      storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
      openBrowser: async (url) => {
        await fetch(url);
      },
    });
    const create = () =>
      createMcpService({
        store: createMcpStore({ dir, safeStorage: crypto }),
        workspaceStore: createWorkspaceMcpStore({ dir, safeStorage: crypto }),
        oauth,
        snapshotDir: join(dir, "snapshots"),
      });
    let service = create();
    cleanup.push(() => service.shutdown());
    if (kind === "named") await service.setSecret("TOKEN", secret);
    if (kind === "oauth") {
      const authPeer = await startOAuthFixture({ mode: "pre-registration" });
      cleanup.push(authPeer.close);
      const auth = await service.addServer({
        name: "auth",
        type: "http",
        authMode: "oauth",
        url: authPeer.url,
      });
      await service.configureOAuth(auth.config.id, {
        issuer: authPeer.issuer,
        clientId: "registered-client",
        clientSecret: secret,
      });
      await service.login(auth.config.id);
    }
    const view = await service.addServer({
      name: "echo",
      type: "http",
      url: peer.url,
      ...(kind !== "oauth"
        ? {
            headers: {
              "X-Private": kind === "named" ? "${secret:TOKEN}" : secret,
            },
          }
        : {}),
    });
    expect(service.taskTools([], dir).map((tool) => tool.name)).toContain(
      "mcp_echo_safe"
    );
    expect(
      service
        .taskTools([], dir)
        .some((tool) => tool.name === "mcp_echo_unsafe_schema")
    ).toBe(false);
    expect(JSON.stringify(service.taskTools([], dir))).not.toContain(secret);
    expect(JSON.stringify(await service.overview(dir))).not.toContain(secret);
    const result = await service
      .taskTools([], dir)
      .find((tool) => tool.name === "mcp_echo_safe")!
      .execute(
        {},
        {
          workspacePath: dir,
          taskId: "main",
          toolCallId: "json",
          approvalMode: "assist",
        }
      );
    expect(result.isError).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secret);
    const resource = await service.attachResource(
      view.config.id,
      "fixture://one",
      dir
    );
    const prompt = await service.previewPrompt(
      view.config.id,
      "review",
      {},
      dir
    );
    expect(resource.content).toContain("resource");
    expect(prompt.content).toContain("prompt");
    await service.shutdown();
    service = create();
    expect(
      JSON.stringify(service.resourceSnapshot(resource.ref, dir))
    ).not.toContain(secret);
    expect(
      JSON.stringify(service.resourceSnapshot(prompt.ref, dir))
    ).not.toContain(secret);
  }
);
it("legacy OAuth logout rejects queued old-account dispatch while preserving the already sent result", async () => {
  const peer = await startOAuthFixture({ era: "legacy" });
  cleanup.push(peer.close);
  const dir = mkdtempSync(join(tmpdir(), "mcp-queued-oauth-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: createMcpOAuthVault({ dir, safeStorage: crypto }),
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage: crypto }),
    oauth,
  });
  cleanup.push(() => service.shutdown());
  const view = await service.addServer({
    name: "remote",
    type: "http",
    authMode: "oauth",
    url: peer.url,
  });
  await service.login(view.config.id);
  const release = peer.holdCalls();
  cleanup.push(release);
  const tool = service.taskTools()[0]!;
  const context = {
    taskId: "same",
    workspacePath: dir,
    approvalMode: "full-access" as const,
  };
  const first = tool.execute({}, { ...context, toolCallId: "first" });
  await expect.poll(() => peer.calls()).toBe(1);
  const queued = tool.execute({}, { ...context, toolCallId: "queued" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await service.logout(view.config.id);
  await service.login(view.config.id);
  release();
  expect(await first).toMatchObject({ isError: false, output: "account-1" });
  const cancelled = await queued;
  expect(cancelled.isError).toBe(true);
  expect(cancelled.output).not.toContain("结果未知");
  expect(peer.calls()).toBe(1);
  expect(
    await service
      .taskTools()[0]!
      .execute({}, { ...context, toolCallId: "fresh" })
  ).toMatchObject({ isError: false, output: "account-2" });
  expect(peer.calls()).toBe(2);
});
