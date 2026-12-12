import { createServer, request as httpRequest } from "node:http";
import { afterEach, expect, it } from "vitest";
import type { McpElicitationResult } from "../../src/interaction/mcp-elicitation";
import { createMcpOAuth } from "../../src/mcp/oauth";
import { createMcpManager } from "../../src/mcp/manager";
import { McpOperationBudget } from "../../src/mcp/operation-budget";
// @ts-expect-error shared JS OAuth fixture
import { startOAuthFixture } from "./fixtures/oauth-server.mjs";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
it("completes a scoped native PKCE login without leaking MCP headers to authorization endpoints", async () => {
  let base = "";
  let issued = 0;
  const server = createServer(async (req, res) => {
    if (req.url !== "/mcp") expect(req.headers["x-private"]).toBeUndefined();
    res.setHeader("content-type", "application/json");
    if (req.url?.includes("oauth-protected-resource"))
      res.end(
        JSON.stringify({
          resource: base + "/mcp",
          authorization_servers: [base],
        })
      );
    else if (req.url?.includes("oauth-authorization-server"))
      res.end(
        JSON.stringify({
          issuer: base,
          authorization_endpoint: base + "/authorize",
          token_endpoint: base + "/token",
          registration_endpoint: base + "/register",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
        })
      );
    else if (req.url === "/register")
      res.end(
        JSON.stringify({
          client_id: "native-test",
          redirect_uris: ["http://127.0.0.1/callback"],
          token_endpoint_auth_method: "none",
        })
      );
    else if (req.url === "/token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      expect(
        new URLSearchParams(body).get("code_verifier")?.length
      ).toBeGreaterThan(40);
      issued++;
      res.end(
        JSON.stringify({ access_token: "private-access", token_type: "Bearer" })
      );
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  for (;;) {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    if ((server.address() as { port: number }).port > 10080) break;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  cleanup.push(() => new Promise((resolve) => server.close(() => resolve())));
  const values = new Map<string, unknown>();
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    },
    openBrowser: async (href) => {
      const auth = new URL(href);
      expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
      expect(auth.searchParams.get("resource")).toBe(base + "/mcp");
      const callback = new URL(auth.searchParams.get("redirect_uri")!);
      callback.searchParams.set("state", auth.searchParams.get("state")!);
      callback.searchParams.set("iss", base);
      callback.searchParams.set("code", "test-code");
      expect((await fetch(callback)).status).toBe(200);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: base + "/mcp",
    headers: { "X-Private": "secret" },
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace-a", config);
  expect(await oauth.authorization("workspace-a", config)).toBe(
    "Bearer private-access"
  );
  expect(await oauth.authorization("workspace-b", config)).toBeUndefined();
  expect(issued).toBe(1);
});

it.each(["modern", "legacy"])(
  "%s HTTP task handles 401 with the same operation budget while startup stays noninteractive",
  async (era) => {
    const peer = await startOAuthFixture({ era });
    cleanup.push(peer.close);
    const values = new Map<string, unknown>();
    let browsers = 0;
    const oauth = createMcpOAuth({
      allowLoopbackHttp: true,
      storage: {
        read: async (key) => values.get(key),
        write: async (key, value) => {
          values.set(key, value);
        },
      },
      openBrowser: async (url) => {
        browsers++;
        await fetch(url);
      },
    });
    const config = {
      id: "remote",
      name: "remote",
      type: "http" as const,
      authMode: "oauth" as const,
      url: peer.url,
      headers: { "X-Private": "private-server-header" },
      command: "",
      args: [],
      env: {},
    };
    const manager = createMcpManager({
      servers: () => [config],
      httpFetch: (server, operation) =>
        oauth.httpFetch("global", server, operation),
    });
    cleanup.push(() => manager.close());
    expect((await manager.connect(config.id)).status).toBe("failed");
    expect(browsers).toBe(0);
    await oauth.login("global", config);
    expect((await manager.connect(config.id)).status).toBe("connected");
    peer.expire();
    const budget = new McpOperationBudget(1500);
    try {
      const result = await manager.request(
        config.id,
        "tools/call",
        { name: "account", arguments: {} },
        {
          timeout: 1500,
          budget,
          signal: budget.signal,
          owner: { taskId: "task", operationId: "call", generation: 0 },
        }
      );
      expect(JSON.stringify(result)).toContain("account-2");
      expect(peer.calls()).toBe(1);
      expect(
        peer.requests
          .filter((entry: { path: string }) => entry.path !== "/mcp")
          .every(
            (entry: { headers: Record<string, string> }) =>
              entry.headers["x-private"] === undefined &&
              entry.headers.authorization === undefined
          )
      ).toBe(true);
    } finally {
      budget.dispose();
    }
  }
);

it("changed discovered issuer prevents sending old credentials to the configured MCP URL", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace", config);
  peer.setMode("changed-issuer");
  expect(await oauth.authorization("workspace", config)).toBeUndefined();
  const before = peer.requests.length;
  await expect(
    oauth.httpFetch("workspace", config, { timeout: 1000 })(peer.url, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
      }),
    })
  ).rejects.toThrow("需要登录");
  expect(
    peer.requests
      .slice(before)
      .filter((entry: { path: string }) => entry.path === "/mcp")
      .every(
        (entry: { headers: Record<string, string> }) =>
          !entry.headers.authorization
      )
  ).toBe(true);
});

it("a task can request a protected server after noninteractive startup discovery failed", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  const manager = createMcpManager({
    servers: () => [config],
    httpFetch: (server, operation) =>
      oauth.httpFetch("global", server, operation),
  });
  cleanup.push(() => manager.close());
  await manager.connect(config.id);
  const result = await manager.request(
    config.id,
    "tools/call",
    { name: "account", arguments: {} },
    {
      timeout: 2000,
      owner: { taskId: "task", operationId: "cold", generation: 0 },
    }
  );
  expect(JSON.stringify(result)).toContain("account-1");
});

it("task OAuth cancellation is human-owned and never opens a browser or exchanges tokens", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  let browsers = 0;
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: { read: async () => undefined, write: async () => {} },
    openBrowser: async () => {
      browsers++;
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await expect(
    oauth.login("workspace", config, {
      owner: {
        taskId: "parent",
        subagentId: "child",
        operationId: "oauth-call",
        generation: 0,
      },
      elicit: async (input) => {
        expect(input.operationId).toBe("oauth-call");
        return { action: "cancel" };
      },
    })
  ).rejects.toThrow("取消");
  expect(browsers).toBe(0);
  expect(peer.issued()).toBe(0);
});

it.each(["issuer-mismatch", "no-pkce", "deny"])(
  "refuses %s without saving an authorized identity",
  async (mode) => {
    const peer = await startOAuthFixture({ mode });
    cleanup.push(peer.close);
    const values = new Map<string, unknown>();
    const oauth = createMcpOAuth({
      allowLoopbackHttp: true,
      storage: {
        read: async (key) => values.get(key),
        write: async (key, value) => {
          values.set(key, value);
        },
      },
      openBrowser: async (url) => {
        await fetch(url);
      },
    });
    const config = {
      id: "remote",
      name: "remote",
      type: "http" as const,
      authMode: "oauth" as const,
      url: peer.url,
      command: "",
      args: [],
      env: {},
    };
    await expect(oauth.login("a", config)).rejects.toThrow(/issuer|S256|拒绝/);
    expect(peer.issued()).toBe(0);
    expect(await oauth.authorization("a", config)).toBeUndefined();
  }
);

it.each(["wrong-state", "wrong-iss", "missing-iss"])(
  "invalid %s callback cannot finish a login and cancellation closes the callback listener",
  async (mode) => {
    const peer = await startOAuthFixture({ mode });
    cleanup.push(peer.close);
    let callbackUrl = "";
    const stop = new AbortController();
    const oauth = createMcpOAuth({
      allowLoopbackHttp: true,
      storage: { read: async () => undefined, write: async () => {} },
      openBrowser: async (url) => {
        const response = await fetch(url, { redirect: "manual" });
        callbackUrl = response.headers.get("location")!;
        expect((await fetch(callbackUrl)).status).toBe(400);
        stop.abort();
      },
    });
    const config = {
      id: "remote",
      name: "remote",
      type: "http" as const,
      authMode: "oauth" as const,
      url: peer.url,
      command: "",
      args: [],
      env: {},
    };
    await expect(
      oauth.login("a", config, { signal: stop.signal })
    ).rejects.toThrow("取消");
    expect(peer.issued()).toBe(0);
    await expect(fetch(callbackUrl)).rejects.toThrow();
  }
);

it("two workspace accounts authorize concurrently and human waiting pauses only their existing budgets", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let opened = 0;
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      opened++;
      await hold;
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  const a = new McpOperationBudget(500),
    b = new McpOperationBudget(500);
  try {
    const logins = Promise.all([
      oauth.login("workspace-a", config, { budget: a, signal: a.signal }),
      oauth.login("workspace-b", config, { budget: b, signal: b.signal }),
    ]);
    while (opened < 2) await new Promise((resolve) => setTimeout(resolve, 10));
    const remaining = a.remaining;
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(a.signal.aborted).toBe(false);
    expect(a.remaining).toBe(remaining);
    release();
    await logins;
    const first = await oauth.authorization("workspace-a", config),
      second = await oauth.authorization("workspace-b", config);
    expect(first).toMatch(/^Bearer oauth-/);
    expect(second).not.toBe(first);
    expect(a.remaining).toBeLessThanOrEqual(remaining);
  } finally {
    release();
    a.dispose();
    b.dispose();
  }
});

it("stopping one child login fences its late callback while the other workspace login completes", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const values = new Map<string, unknown>(),
    urls: string[] = [];
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      urls.push(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  const stopped = new AbortController();
  const first = oauth.login("a", config, {
    signal: stopped.signal,
    owner: {
      taskId: "parent",
      subagentId: "child-a",
      operationId: "a",
      generation: 0,
    },
  });
  const rejected = expect(first).rejects.toThrow("取消");
  while (urls.length < 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  const second = oauth.login("b", config, {
    owner: {
      taskId: "parent",
      subagentId: "child-b",
      operationId: "b",
      generation: 0,
    },
  });
  while (urls.length < 2)
    await new Promise((resolve) => setTimeout(resolve, 5));
  stopped.abort();
  await rejected;
  await expect(fetch(urls[0]!)).rejects.toThrow();
  await fetch(urls[1]!);
  await second;
  expect(await oauth.authorization("a", config)).toBeUndefined();
  expect(await oauth.authorization("b", config)).toBe("Bearer oauth-1");
  expect(peer.issued()).toBe(1);
});

it("native callback checks the exact route and rejects duplicate state before accepting a valid response", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: { read: async () => undefined, write: async () => {} },
    openBrowser: async (url) => {
      const response = await fetch(url, { redirect: "manual" }),
        callback = new URL(response.headers.get("location")!);
      const wrong = new URL(callback);
      wrong.pathname += "/other";
      expect((await fetch(wrong)).status).toBe(404);
      const duplicate = new URL(callback);
      duplicate.searchParams.append(
        "state",
        callback.searchParams.get("state")!
      );
      expect((await fetch(duplicate)).status).toBe(400);
      const forged = await new Promise<number | undefined>(
        (resolve, reject) => {
          const request = httpRequest(
            callback,
            { headers: { Host: "forged.invalid" } },
            (response) => {
              response.resume();
              resolve(response.statusCode);
            }
          );
          request.on("error", reject);
          request.end();
        }
      );
      expect(forged).toBe(400);
      expect(peer.issued()).toBe(0);
      expect((await fetch(callback)).status).toBe(200);
    },
  });
  await oauth.login("a", {
    id: "remote",
    name: "remote",
    type: "http",
    authMode: "oauth",
    url: peer.url,
    command: "",
    args: [],
    env: {},
  });
  expect(peer.issued()).toBe(1);
});

it("rejects a malformed issuer-response capability instead of weakening callback validation", async () => {
  const peer = await startOAuthFixture({
    mode: "invalid-iss-flag",
    discovery: "oidc",
  });
  cleanup.push(peer.close);
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: { read: async () => undefined, write: async () => {} },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  await expect(
    oauth.login("a", {
      id: "remote",
      name: "remote",
      type: "http",
      authMode: "oauth",
      url: peer.url,
      command: "",
      args: [],
      env: {},
    })
  ).rejects.toThrow("issuer");
  expect(peer.issued()).toBe(0);
});

it("step-up authorization preserves the previously granted scope and retries only the explicit scope challenge", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("a", config);
  peer.setMode("step-up");
  const manager = createMcpManager({
    servers: () => [config],
    httpFetch: (server, operation) => oauth.httpFetch("a", server, operation),
  });
  cleanup.push(() => manager.close());
  await manager.connect(config.id);
  await manager.request(
    config.id,
    "tools/call",
    { name: "account", arguments: {} },
    {
      timeout: 2000,
      owner: { taskId: "task", operationId: "scope", generation: 0 },
    }
  );
  expect(
    peer.requests
      .filter((request: { path: string }) => request.path === "/authorize")
      .at(-1).scope
  ).toBe("fixture.read fixture.write");
  expect(peer.calls()).toBe(1);
});

it("uses supported DCR when CIMD is advertised without an actual configured hosted client identity", async () => {
  const peer = await startOAuthFixture({ cimd: true });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await expect(
    oauth.configure("a", config, {
      issuer: peer.issuer,
      metadataUrl: peer.issuer + "/client.json",
    })
  ).rejects.toThrow("HTTPS");
  await expect(
    oauth.configure("a", config, {
      issuer: peer.issuer,
      clientId: "registered",
      redirectUri: "http://127.0.0.1:6666/oauth/callback",
    })
  ).rejects.toThrow("端口");
  await oauth.login("a", config);
  expect(peer.clients.size).toBe(1);
  expect(peer.issued()).toBe(1);
  expect(
    peer.requests.find(
      (request: { path: string }) => request.path === "/register"
    )
  ).toBeDefined();
});

it("production OAuth policy rejects HTTP authorization metadata even for a configured loopback MCP resource", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  let browsers = 0;
  const oauth = createMcpOAuth({
    storage: { read: async () => undefined, write: async () => {} },
    openBrowser: async () => {
      browsers++;
    },
  });
  await expect(
    oauth.login("a", {
      id: "remote",
      name: "remote",
      type: "http",
      authMode: "oauth",
      url: peer.url,
      command: "",
      args: [],
      env: {},
    })
  ).rejects.toThrow("HTTPS");
  expect(browsers).toBe(0);
  expect(
    peer.requests.every((request: { path: string }) => request.path === "/mcp")
  ).toBe(true);
});

it("a new settings login cannot attach an older logical operation continuation to the replacement account", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("a", config);
  const operation = {
    timeout: 2000,
    owner: { taskId: "task", operationId: "original", generation: 0 },
  };
  const request = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "account", arguments: {} },
    }),
  };
  await (
    await oauth.httpFetch("a", config, operation)(peer.url, request)
  ).body?.cancel();
  await oauth.login("a", config);
  const calls = peer.calls();
  await expect(
    oauth.httpFetch("a", config, operation)(peer.url, request)
  ).rejects.toThrow("变化");
  expect(peer.calls()).toBe(calls);
});

it("settings identity replacement notifies its host synchronously while task 401 and config invalidation remain one-way", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const values = new Map<string, unknown>(),
    replaced: string[] = [];
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value) => {
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  const unsubscribe = oauth.onIdentityReplaced((scope, server) => {
    replaced.push(scope + ":" + server.id);
  });
  const pending = oauth.login("global", config);
  expect(replaced).toEqual(["global:remote"]);
  await pending;
  oauth.invalidate("global", config);
  await oauth.login("global", config, {
    owner: { taskId: "task", operationId: "auth-continuation", generation: 0 },
  });
  expect(replaced).toEqual(["global:remote"]);
  unsubscribe();
  oauth.replaceIdentity("global", config);
  expect(replaced).toEqual(["global:remote"]);
});

it("restores credentials after restart and rotates a challenged authorization once for concurrent callers", async () => {
  const peer = await startOAuthFixture({ refresh: true });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const options = {
    allowLoopbackHttp: true,
    storage: {
      read: async (key: string) => values.get(key),
      write: async (key: string, value: unknown) => {
        values.set(key, value);
      },
    },
    openBrowser: async (url: string) => {
      await fetch(url);
    },
  };
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await createMcpOAuth(options).login("workspace", config);
  const restored = createMcpOAuth({
    ...options,
    openBrowser: async () => {
      throw new Error("startup must stay silent");
    },
  });
  expect(await restored.authorization("workspace", config)).toBe(
    "Bearer oauth-1"
  );
  peer.expire();
  const requests = Array.from({ length: 4 }, () =>
    restored.httpFetch("workspace", config, { timeout: 2000 })(peer.url, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "account" },
      }),
    })
  );
  const replies = await Promise.all(requests);
  expect(replies.every((reply) => reply.status === 200)).toBe(true);
  expect(
    peer.requests.filter(
      (entry: { body: string }) =>
        new URLSearchParams(entry.body).get("grant_type") === "refresh_token"
    )
  ).toHaveLength(1);
  expect(await restored.authorization("workspace", config)).toBe(
    "Bearer oauth-2"
  );
  expect(restored.redact("oauth-2 refresh-2")).toBe("[已隐藏] [已隐藏]");
});

it("logout fences a pending refresh, clears persisted secrets and prevents restart resurrection", async () => {
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const peer = await startOAuthFixture({
    refresh: true,
    beforeRefresh: async () => {
      started();
      await gate;
    },
  });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const options = {
    allowLoopbackHttp: true,
    storage: {
      read: async (key: string) => values.get(key),
      write: async (key: string, value: unknown, guard?: () => void) => {
        guard?.();
        values.set(key, value);
      },
    },
    openBrowser: async (url: string) => {
      await fetch(url);
    },
  };
  const oauth = createMcpOAuth(options);
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace", config);
  peer.expire();
  const refresh = oauth.httpFetch("workspace", config, { timeout: 2000 })(
    peer.url,
    { method: "POST", body: JSON.stringify({ method: "tools/list" }) }
  );
  const outcome = expect(refresh).rejects.toThrow(/需要登录|账号已变化/);
  await waiting;
  await oauth.logout("workspace", config);
  release();
  await outcome;
  expect(JSON.stringify([...values.values()])).not.toMatch(/oauth-1|refresh-1/);
  expect(
    await createMcpOAuth(options).authorization("workspace", config)
  ).toBeUndefined();
});

it("stopping one refresh waiter leaves the same authorization usable by another task", async () => {
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const peer = await startOAuthFixture({
    refresh: true,
    beforeRefresh: async () => {
      started();
      await gate;
    },
  });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value, guard) => {
        guard?.();
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace", config);
  peer.expire();
  const stop = new AbortController();
  const request = (signal?: AbortSignal) =>
    oauth.httpFetch("workspace", config, { timeout: 2000, signal })(peer.url, {
      method: "POST",
      body: JSON.stringify({ method: "tools/list" }),
    });
  const first = request(stop.signal);
  const stopped = expect(first).rejects.toThrow();
  await waiting;
  const second = request();
  // The peer's shared refresh remains in progress when the initiating task stops.
  stop.abort(new Error("task stopped"));
  release();
  await stopped;
  expect((await second).status).toBe(200);
  expect(
    peer.requests.filter(
      (entry: { body: string }) =>
        new URLSearchParams(entry.body).get("grant_type") === "refresh_token"
    )
  ).toHaveLength(1);
});

it("a not-yet-executed authentication continuation can complete its new account input round trip", async () => {
  const peer = await startOAuthFixture({ inputAfterAuth: "form" });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  let browsers = 0;
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value, guard) => {
        guard?.();
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      browsers++;
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace", config);
  const manager = createMcpManager({
    servers: () => [config],
    httpFetch: (server, operation) =>
      oauth.httpFetch("workspace", server, operation),
  });
  cleanup.push(() => manager.close());
  oauth.onIdentityReplaced((_scope, server) => {
    void manager.retire(server.id);
  });
  await manager.connect(config.id);
  const generation = manager.generation(config.id);
  let forms = 0;
  peer.expire();
  const result = await manager.request(
    config.id,
    "tools/call",
    { name: "account", arguments: {} },
    {
      timeout: 2000,
      owner: { taskId: "task", operationId: "reauth", generation },
      elicit: async (source): Promise<McpElicitationResult> => {
        if (source.message === "Choose an ordinary account value") {
          forms++;
          return { action: "accept", content: { value: "green" } };
        }
        return { action: "accept", content: { allow: true } };
      },
    }
  );
  expect(JSON.stringify(result)).toContain("account-2");
  expect(manager.generation(config.id)).toBeGreaterThan(generation);
  expect(peer.calls()).toBe(2);
  expect(browsers).toBe(2);
  expect(forms).toBe(1);
  expect(
    peer.requests.some(
      (entry: {
        rpc?: {
          params?: {
            inputResponses?: { choice?: { content?: { value?: string } } };
          };
        };
      }) =>
        entry.rpc?.params?.inputResponses?.choice?.content?.value === "green"
    )
  ).toBe(true);
  expect(
    peer.requests.filter(
      (entry: { rpc?: { params?: { requestState?: string } } }) =>
        entry.rpc?.params?.requestState
    )
  ).toHaveLength(1);
});

it("a repeated 401 after refresh stays bounded and does not execute or open interactive login", async () => {
  const peer = await startOAuthFixture({ refresh: true, rejectAll: true });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  let browsers = 0;
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value, guard) => {
        guard?.();
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      browsers++;
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace", config);
  await expect(
    oauth.httpFetch("workspace", config, {
      timeout: 2000,
      owner: { taskId: "task", operationId: "call", generation: 0 },
    })(peer.url, {
      method: "POST",
      body: JSON.stringify({ method: "tools/call" }),
    })
  ).rejects.toThrow("需要登录");
  expect(browsers).toBe(1);
  expect(peer.calls()).toBe(0);
  expect(
    peer.requests.filter(
      (entry: { body: string }) =>
        new URLSearchParams(entry.body).get("grant_type") === "refresh_token"
    )
  ).toHaveLength(1);
});

it("refreshes expiring credentials before use and scopes concurrent authorizations independently", async () => {
  const peer = await startOAuthFixture({ refresh: true, expiresIn: 10 });
  const other = await startOAuthFixture({ refresh: true });
  cleanup.push(peer.close, other.close);
  const values = new Map<string, unknown>();
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value, guard) => {
        guard?.();
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  const otherConfig = { ...config, url: other.url };
  await oauth.login("a", config);
  await oauth.login("b", config);
  await oauth.login("a", otherConfig);
  const tokens = await Promise.all([
    oauth.authorization("a", config),
    oauth.authorization("b", config),
    oauth.authorization("a", otherConfig),
  ]);
  expect(new Set(tokens.slice(0, 2))).toEqual(
    new Set(["Bearer oauth-3", "Bearer oauth-4"])
  );
  expect(tokens[2]).toBe("Bearer oauth-1");
  expect(
    peer.requests.filter(
      (entry: { body: string }) =>
        new URLSearchParams(entry.body).get("grant_type") === "refresh_token"
    )
  ).toHaveLength(2);
  peer.setMode("revoked");
  expect(await oauth.authorization("a", config)).toBeUndefined();
  expect(await oauth.authorization("a", otherConfig)).toBe("Bearer oauth-1");
  await oauth.logout("a", config);
  peer.setMode("success");
  expect(await oauth.authorization("b", config)).toBe("Bearer oauth-5");
  expect(await oauth.authorization("a", otherConfig)).toBe("Bearer oauth-1");
});

it("restarting after client replacement cannot recover the previous account's token", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const options = {
    allowLoopbackHttp: true,
    storage: {
      read: async (key: string) => values.get(key),
      write: async (key: string, value: unknown, guard?: () => void) => {
        guard?.();
        values.set(key, value);
      },
    },
    openBrowser: async (url: string) => {
      await fetch(url);
    },
  };
  const oauth = createMcpOAuth(options);
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace", config);
  await oauth.configure("workspace", config, {
    issuer: peer.issuer,
    clientId: "different-client",
  });
  expect(
    await createMcpOAuth(options).authorization("workspace", config)
  ).toBeUndefined();
});

it("logout clears tokens and client secrets for every remembered issuer of the same server", async () => {
  const peer = await startOAuthFixture({ refresh: true });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  let failLogout = false;
  const options = {
    allowLoopbackHttp: true,
    storage: {
      read: async (key: string) => values.get(key),
      write: async (key: string, value: unknown, guard?: () => void) => {
        guard?.();
        values.set(key, value);
        if (failLogout && JSON.stringify(value).includes("loggedOut"))
          throw new Error("simulated process exit during logout");
      },
    },
    openBrowser: async (url: string) => {
      await fetch(url);
    },
  };
  const oauth = createMcpOAuth(options);
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.configure("workspace", config, {
    issuer: peer.issuer,
    clientId: "client-a",
    clientSecret: "client-secret-a",
  });
  await oauth.login("workspace", config);
  peer.setIssuer("/issuer-b");
  await oauth.configure("workspace", config, {
    issuer: peer.issuer,
    clientId: "client-b",
    clientSecret: "client-secret-b",
  });
  await oauth.login("workspace", config);
  expect(await oauth.authorization("workspace", config)).toBe("Bearer oauth-2");
  failLogout = true;
  await expect(oauth.logout("workspace", config)).rejects.toThrow("保存失败");
  expect(
    await createMcpOAuth(options).authorization("workspace", config)
  ).toBeUndefined();
  failLogout = false;
  await oauth.logout("workspace", config);
  expect(JSON.stringify([...values.values()])).not.toMatch(
    /oauth-[12]|refresh-[12]|client-secret-[ab]|access_token|client_secret/
  );
  expect(
    await createMcpOAuth(options).authorization("workspace", config)
  ).toBeUndefined();
});

it("logout also clears an issuer whose login stopped between token persistence and account selection", async () => {
  const peer = await startOAuthFixture({ refresh: true });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value, guard) => {
        guard?.();
        values.set(key, value);
        if (JSON.stringify(value).includes('"access_token":"oauth-2"'))
          oauth.cancel("workspace", config);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  await oauth.login("workspace", config);
  peer.setIssuer("/issuer-b");
  await expect(oauth.login("workspace", config)).rejects.toThrow("取消");
  await oauth.logout("workspace", config);
  expect(JSON.stringify([...values.values()])).not.toMatch(
    /oauth-[12]|refresh-[12]|access_token/
  );
});

it("an old discovery response cannot invalidate a newly authorized account", async () => {
  let hold = false;
  let started!: () => void;
  let release!: () => void;
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const peer = await startOAuthFixture({
    beforeResourceMetadata: async () => {
      if (hold) {
        started();
        await gate;
      }
    },
  });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value, guard) => {
        guard?.();
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace", config);
  hold = true;
  peer.setMode("changed-issuer");
  const old = oauth.authorization("workspace", config);
  await begun;
  hold = false;
  peer.setMode("success");
  await oauth.login("workspace", config);
  release();
  expect(await old).toBeUndefined();
  expect(await oauth.authorization("workspace", config)).toBe("Bearer oauth-2");
});

it("an already issued requestState cannot follow a concurrently replaced OAuth account", async () => {
  const peer = await startOAuthFixture({ inputAfterAuth: true });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value, guard) => {
        guard?.();
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace", config);
  const manager = createMcpManager({
    servers: () => [config],
    httpFetch: (server, operation) =>
      oauth.httpFetch("workspace", server, operation),
  });
  cleanup.push(() => manager.close());
  oauth.onIdentityReplaced((_scope, server) => {
    void manager.retire(server.id);
  });
  await manager.connect(config.id);
  const release = peer.holdCalls();
  cleanup.push(() => {
    release();
    return Promise.resolve();
  });
  const pending = manager.request(
    config.id,
    "tools/call",
    { name: "account", arguments: {} },
    {
      timeout: 2000,
      owner: { taskId: "task", operationId: "old-state", generation: 0 },
    }
  );
  const outcome = expect(pending).rejects.toThrow("配置已变化");
  await expect.poll(() => peer.calls()).toBe(1);
  await oauth.login("workspace", config);
  release();
  await outcome;
  expect(peer.calls()).toBe(1);
  expect(
    peer.requests.filter(
      (entry: { rpc?: { params?: { requestState?: string } } }) =>
        entry.rpc?.params?.requestState
    )
  ).toHaveLength(0);
});

it.each([false, true])(
  "an existing requestState permits same-authorization refresh=%s but never interactive account replacement",
  async (refresh) => {
    const peer = await startOAuthFixture({ refresh });
    cleanup.push(peer.close);
    const values = new Map<string, unknown>();
    let browsers = 0;
    let replacements = 0;
    const oauth = createMcpOAuth({
      allowLoopbackHttp: true,
      storage: {
        read: async (key) => values.get(key),
        write: async (key, value, guard) => {
          guard?.();
          values.set(key, value);
        },
      },
      openBrowser: async (url) => {
        browsers++;
        await fetch(url);
      },
    });
    const config = {
      id: "remote",
      name: "remote",
      type: "http" as const,
      authMode: "oauth" as const,
      url: peer.url,
      command: "",
      args: [],
      env: {},
    };
    await oauth.login("workspace", config);
    oauth.onIdentityReplaced(() => {
      replacements++;
    });
    peer.expire();
    const result = oauth.httpFetch("workspace", config, {
      timeout: 2000,
      owner: { taskId: "task", operationId: "state", generation: 0 },
    })(peer.url, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "account",
          requestState: "old-account-state",
          inputResponses: {},
        },
      }),
    });
    if (refresh) expect((await result).status).toBe(200);
    else await expect(result).rejects.toThrow("未完成远端操作不会跨账号续跑");
    expect(peer.calls()).toBe(refresh ? 1 : 0);
    expect(browsers).toBe(1);
    expect(replacements).toBe(0);
  }
);

it("a legacy reverse-response challenge cannot open a new account", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  let browsers = 0;
  const oauth = createMcpOAuth({
    allowLoopbackHttp: true,
    storage: {
      read: async (key) => values.get(key),
      write: async (key, value, guard) => {
        guard?.();
        values.set(key, value);
      },
    },
    openBrowser: async (url) => {
      browsers++;
      await fetch(url);
    },
  });
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace", config);
  peer.expire();
  await expect(
    oauth.httpFetch("workspace", config, {
      timeout: 2000,
      owner: { taskId: "task", operationId: "legacy-response", generation: 0 },
    })(peer.url, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        result: { action: "accept", content: {} },
      }),
    })
  ).rejects.toThrow("请求无法安全续接");
  expect(browsers).toBe(1);
  expect(peer.calls()).toBe(0);
});

it("restart recovery binds material runtime headers while tolerating key order and display name changes", async () => {
  const peer = await startOAuthFixture();
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  const options = {
    allowLoopbackHttp: true,
    storage: {
      read: async (key: string) => values.get(key),
      write: async (key: string, value: unknown, guard?: () => void) => {
        guard?.();
        values.set(key, value);
      },
    },
    openBrowser: async (url: string) => {
      await fetch(url);
    },
  };
  const config = {
    id: "remote",
    name: "remote",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    headers: { "X-Tenant": "private-tenant-a", "X-Region": "one" },
    command: "",
    args: [],
    env: {},
  };
  await createMcpOAuth(options).login("workspace", config);
  expect(await createMcpOAuth(options).authorization("workspace", config)).toBe(
    "Bearer oauth-1"
  );
  expect(
    await createMcpOAuth(options).authorization("workspace", {
      ...config,
      name: "renamed",
      headers: { "X-Region": "one", "X-Tenant": "private-tenant-a" },
    })
  ).toBe("Bearer oauth-1");
  expect(
    await createMcpOAuth(options).authorization("workspace", {
      ...config,
      headers: { ...config.headers, "X-Tenant": "private-tenant-b" },
    })
  ).toBeUndefined();
  expect(
    await createMcpOAuth(options).authorization("workspace", {
      ...config,
      headers: { "X-Tenant": "private-tenant-a" },
    })
  ).toBeUndefined();
  expect(JSON.stringify([...values.values()])).not.toContain(
    "private-tenant-a"
  );
});
