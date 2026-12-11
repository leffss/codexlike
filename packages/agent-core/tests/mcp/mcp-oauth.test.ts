import { createServer, request as httpRequest } from "node:http";
import { afterEach, expect, it } from "vitest";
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
