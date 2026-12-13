import { afterEach, expect, it } from "vitest";
import { createMcpOAuth } from "../../src/mcp/oauth";
import { createMcpManager } from "../../src/mcp/manager";
import type { McpElicitationResponse } from "../../src/interaction/mcp-elicitation";
// @ts-expect-error shared real local OAuth/MRTR fixture
import { startOAuthFixture } from "./fixtures/oauth-server.mjs";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
async function mixed(refresh = false, autoComplete = true) {
  const peer = await startOAuthFixture({ inputAfterAuth: "mixed", refresh });
  cleanup.push(peer.close);
  const values = new Map<string, unknown>();
  let target = "";
  let logins = 0,
    opened = 0,
    inspected = 0;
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
      logins++;
      await fetch(url);
    },
  });
  const config = {
    id: "mixed",
    name: "Mixed",
    type: "http" as const,
    authMode: "oauth" as const,
    url: peer.url,
    headers: { "X-Private": "server-only-credential" },
    command: "",
    args: [],
    env: {},
  };
  await oauth.login("workspace", config);
  const manager = createMcpManager({
    servers: () => [config],
    httpFetch: (server, operation) =>
      oauth.httpFetch("workspace", server, operation),
    inspectUrl: async () => {
      inspected++;
    },
    openUrl: async (url) => {
      opened++;
      target = url;
      if (autoComplete) await fetch(url);
    },
    redact: (text) => oauth.redact(text),
  });
  cleanup.push(() => manager.close());
  expect((await manager.connect("mixed")).status).toBe("connected");
  return {
    peer,
    manager,
    counts: () => ({ logins, opened, inspected }),
    target: () => target,
  };
}
const context = {
  taskId: "task",
  toolCallId: "mixed-operation",
  workspacePath: process.cwd(),
  approvalMode: "full-access" as const,
};
it("a newly authenticated owner continues one operation through ordinary form and private URL MRTR", async () => {
  const { peer, manager, counts } = await mixed();
  peer.expire();
  const seen: string[] = [];
  const result = await manager.tools()[0]!.execute(
    {},
    {
      ...context,
      requestMcpElicitation: async (input): Promise<McpElicitationResponse> => {
        expect(JSON.stringify(input)).not.toContain("private-once");
        seen.push(
          input.mode === "url"
            ? "url"
            : Object.hasOwn(input.schema.properties as object, "allow")
              ? "login"
              : "form"
        );
        return input.mode === "url"
          ? { action: "accept" }
          : {
              action: "accept",
              content: Object.hasOwn(input.schema.properties as object, "allow")
                ? { allow: true }
                : { value: "ordinary-value" },
            };
      },
    }
  );
  expect(result).toMatchObject({ isError: false, output: "account-2" });
  expect(new Set(seen)).toEqual(new Set(["login", "form", "url"]));
  expect(counts()).toEqual({ logins: 2, opened: 1, inspected: 1 });
  const resumed = peer.requests.find(
    (entry: { rpc?: { params?: { inputResponses?: unknown } } }) =>
      entry.rpc?.params?.inputResponses
  );
  expect(resumed.rpc.params).toMatchObject({
    requestState: "account-bound-state",
    inputResponses: {
      choice: { action: "accept", content: { value: "ordinary-value" } },
      external: { action: "accept" },
    },
  });
  expect(
    peer.requests.find((entry: { path: string }) =>
      entry.path.startsWith("/external/")
    ).headers
  ).not.toHaveProperty("authorization");
  expect(
    peer.requests.find((entry: { path: string }) =>
      entry.path.startsWith("/external/")
    ).headers
  ).not.toHaveProperty("x-private");
});
it.each([false, true])(
  "URL-bound state uses same-identity refresh=%s and never opens a replacement account",
  async (refresh) => {
    const { peer, manager, counts } = await mixed(refresh);
    let expired = false;
    const result = await manager.tools()[0]!.execute(
      {},
      {
        ...context,
        requestMcpElicitation: async (
          input
        ): Promise<McpElicitationResponse> => {
          if (input.mode === "url") {
            if (!expired) {
              expired = true;
              peer.expire();
            }
            return { action: "accept" };
          }
          return { action: "accept", content: { value: "ordinary-value" } };
        },
      }
    );
    expect(result.isError).toBe(!refresh);
    expect(counts().logins).toBe(1);
    expect(counts().opened).toBe(1);
    expect(result.output).not.toContain("private-once");
    if (refresh)
      expect(
        peer.requests.filter(
          (entry: { path: string; body: string }) =>
            entry.path === "/token" &&
            entry.body.includes("grant_type=refresh_token")
        )
      ).toHaveLength(1);
    else expect(result.output).toContain("未完成远端操作不会跨账号续跑");
  }
);

it("late external page completion after owner stop cannot resume its OAuth-bound URL operation", async () => {
  const { peer, manager, target, counts } = await mixed(false, false);
  const stop = new AbortController();
  let waiting!: () => void, release!: (value: McpElicitationResponse) => void;
  const ready = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  const running = manager.tools()[0]!.execute(
    {},
    {
      ...context,
      signal: stop.signal,
      requestMcpElicitation: async (input): Promise<McpElicitationResponse> => {
        if (input.mode === "url") {
          if (input.phase === "resume") {
            waiting();
            return await new Promise((resolve) => {
              release = resolve;
            });
          }
          return { action: "accept" };
        }
        return { action: "accept", content: { value: "ordinary-value" } };
      },
    }
  );
  await ready;
  stop.abort(new Error("owner stopped"));
  expect((await running).isError).toBe(true);
  const calls = peer.calls();
  expect((await fetch(target())).status).toBe(200);
  release({ action: "accept" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(peer.calls()).toBe(calls);
  expect(counts()).toEqual({ logins: 1, opened: 1, inspected: 1 });
});
it.each(["original", "lookalike", "revoked"])(
  "legacy initialize 401 permits only the verified original owner (%s)",
  async (variant) => {
    const peer = await startOAuthFixture({ era: "legacy" });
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
      id: "legacy",
      name: "Legacy",
      type: "http" as const,
      authMode: "oauth" as const,
      url: peer.url,
      command: "",
      args: [],
      env: {},
    };
    await oauth.login("workspace", config);
    let observedOwner: unknown;
    const manager = createMcpManager({
      servers: () => [config],
      httpFetch: (server, operation) => {
        if (operation.owner) observedOwner = operation.owner;
        return oauth.httpFetch("workspace", server, operation);
      },
    });
    cleanup.push(() => manager.close());
    // The callback is the public authentication-to-manager integration boundary.
    oauth.onIdentityReplaced((_scope, server, owner) => {
      expect(owner).toBe(observedOwner);
      void manager.retire(
        server.id,
        variant === "lookalike" ? { ...owner! } : owner
      );
    });
    await manager.connect(config.id);
    peer.expire();
    const result = await manager.tools()[0]!.execute(
      {},
      {
        ...context,
        toolCallId: "initializing",
        requestMcpElicitation: async () => {
          if (variant === "revoked") await manager.retire(config.id);
          return { action: "accept", content: { allow: true } };
        },
      }
    );
    const initializations = peer.requests
      .filter(
        (entry: {
          rpc?: { method?: string };
          headers: { authorization?: string };
        }) => entry.rpc?.method === "initialize"
      )
      .map(
        (entry: { headers: { authorization: string } }) =>
          entry.headers.authorization
      );
    expect(initializations).toContain("Bearer oauth-2");
    if (variant === "original") {
      expect(result).toMatchObject({ isError: false, output: "account-2" });
      expect(peer.calls()).toBe(1);
    } else {
      expect(result.isError).toBe(true);
      expect(result.output).not.toContain("结果未知");
      expect(peer.calls()).toBe(0);
    }
  }
);
