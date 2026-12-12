import { afterEach, expect, it } from "vitest";
import { createMcpManager, type McpManager } from "../../src/mcp/manager";
import { runTool } from "../../src/tools/registry";
// @ts-expect-error shared JS protocol fixture
import { startHttpMcpFixture } from "./fixtures/http-mcp-server.mjs";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function setup(
  options = {},
  headers: Record<string, string> = { Authorization: "Bearer fixture-secret" }
) {
  const peer = await startHttpMcpFixture(options);
  cleanup.push(() => peer.close());
  const manager: McpManager = createMcpManager({
    servers: () => [
      {
        id: "http",
        name: "remote",
        type: "http",
        url: peer.url,
        headers,
        command: "",
        args: [],
        env: {},
      },
    ],
    connectTimeoutMs: 1000,
    callTimeoutMs: 500,
  });
  cleanup.push(() => manager.close());
  return { peer, manager };
}
it("discovers and calls legacy HTTP JSON tools with static Bearer credentials", async () => {
  const { manager, peer } = await setup({ token: "Bearer fixture-secret" });
  expect((await manager.connect("http")).status).toBe("connected");
  const tool = manager.tools()[0]!;
  expect(tool.permission).toBe("command");
  expect(
    await runTool(
      tool,
      { text: "hello" },
      {
        workspacePath: process.cwd(),
        taskId: "http-test",
        approvalMode: "assist",
      }
    )
  ).toEqual({ output: "http echo: hello", isError: false });
  expect(peer.calls()).toBe(1);
});

it("lost HTTP tool response is unknown and is never replayed", async () => {
  const { manager, peer } = await setup({
    mode: "disconnect",
    streaming: true,
  });
  expect((await manager.connect("http")).status).toBe("connected");
  const result = await runTool(
    manager.tools()[0]!,
    { text: "effect" },
    {
      workspacePath: process.cwd(),
      taskId: "http-test",
      approvalMode: "assist",
    }
  );
  expect(result.isError).toBe(true);
  expect(result.output).toContain("结果未知");
  expect(peer.calls()).toBe(1);
});

it("SSE discovery retries a lost read-only list once and can call the discovered tool", async () => {
  const { manager, peer } = await setup({ mode: "list-once", streaming: true });
  expect((await manager.connect("http")).status).toBe("connected");
  expect(peer.listAttempts()).toBe(2);
  expect(
    await runTool(
      manager.tools()[0]!,
      { text: "stream" },
      {
        workspacePath: process.cwd(),
        taskId: "http-test",
        approvalMode: "assist",
      }
    )
  ).toEqual({ output: "http echo: stream", isError: false });
});

it.each(["unsupported", "standalone-sse"])(
  "incompatible %s endpoint never reports connected",
  async (mode) => {
    const { manager } = await setup({ mode });
    const state = await manager.connect("http");
    expect(state.status).toBe("failed");
    expect(state.error).toContain("Streamable HTTP");
    expect(manager.tools()).toEqual([]);
  }
);
it("permanent read-only transport loss stops after one retry", async () => {
  const { manager, peer } = await setup({ mode: "list-disconnect" });
  expect((await manager.connect("http")).status).toBe("failed");
  expect(peer.listAttempts()).toBe(2);
});
it.each([undefined, "cross-origin"])(
  "server headers never follow %s redirects",
  async (target) => {
    const sink = await startHttpMcpFixture();
    cleanup.push(() => sink.close());
    const { manager, peer } = await setup({
      mode: "redirect",
      ...(target ? { redirectUrl: sink.url } : {}),
    });
    const state = await manager.connect("http");
    expect(state.status).toBe("failed");
    expect(state.error).toContain("重定向已拒绝");
    expect(peer.requests).toHaveLength(1);
    expect(sink.requests).toHaveLength(0);
  }
);
it("HTTP rejection diagnostics redact static credentials and preserve policy failure", async () => {
  const { manager } = await setup({ mode: "reject" });
  const state = await manager.connect("http");
  expect(state.status).toBe("failed");
  expect(state.error).not.toContain("fixture-secret");
  expect(state.error).toContain("403");
});
it.each<Record<string, string>>([{}, { "X-API-Key": "fixture-api-key" }])(
  "anonymous and API-key headers use the HTTP tools path",
  async (headers) => {
    const { manager, peer } = await setup({}, headers);
    expect((await manager.connect("http")).status).toBe("connected");
    expect(peer.requests[0].headers["x-api-key"]).toBe(headers["X-API-Key"]);
  }
);

it("redacts the normalized value sent by HTTP Headers from policy errors", async () => {
  const { manager } = await setup(
    { mode: "reject" },
    { "X-API-Key": "  edged-secret  " }
  );
  const state = await manager.connect("http");
  expect(state.status).toBe("failed");
  expect(state.error).not.toContain("edged-secret");
});

it("remote isError tool results redact configured credentials before reaching task snapshots", async () => {
  const { manager, peer } = await setup({ mode: "tool-error" });
  expect((await manager.connect("http")).status).toBe("connected");
  const result = await runTool(
    manager.tools()[0]!,
    { text: "error" },
    {
      workspacePath: process.cwd(),
      taskId: "http-test",
      approvalMode: "assist",
    }
  );
  expect(result.isError).toBe(true);
  expect(result.output).toContain("denied");
  expect(result.output).not.toContain("fixture-secret");
  expect(peer.calls()).toBe(1);
});

it.each(["legacy", "modern"])(
  "%s resource listen delivers updates until cancellation without consuming a tool timeout",
  async (era) => {
    const { manager, peer } = await setup({
      era,
      capabilities: { resources: { subscribe: true, listChanged: true } },
    });
    await manager.connect("http");
    const controller = new AbortController();
    const events: string[] = [];
    let ready!: () => void;
    const acknowledged = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const lifetime = manager.listen(
      "http",
      { resourceSubscriptions: ["fixture://one"], resourcesListChanged: true },
      {
        timeout: 50,
        signal: controller.signal,
        onReady: ready,
        onNotification: (event) => events.push(event.method),
      }
    );
    await acknowledged;
    await new Promise((resolve) => setTimeout(resolve, 80));
    peer.resourceUpdated("fixture://one");
    peer.resourcesChanged();
    await expect
      .poll(() => events)
      .toEqual([
        "notifications/resources/updated",
        "notifications/resources/list_changed",
      ]);
    controller.abort();
    await expect(lifetime).rejects.toThrow();
    await expect.poll(() => peer.listeners()).toBe(era === "legacy" ? 1 : 0);
    if (era === "legacy") expect(peer.subscriptions()).toEqual([]);
  }
);

it.each(["silent", "before-ack"])(
  "modern subscription rejects %s initial handshake",
  async (subscriptionMode) => {
    const { manager } = await setup({
      era: "modern",
      subscriptionMode,
      capabilities: { resources: { subscribe: true } },
    });
    await manager.connect("http");
    await expect(
      manager.listen(
        "http",
        { resourceSubscriptions: ["fixture://one"] },
        {
          timeout: 50,
          signal: new AbortController().signal,
          onNotification: () => {
            throw new Error("must not deliver");
          },
        }
      )
    ).rejects.toThrow();
  }
);
it.each(["legacy", "modern"])(
  "%s unsupported subscription makes no subscription request",
  async (era) => {
    const { manager, peer } = await setup({
      era,
      capabilities: { resources: {} },
    });
    await manager.connect("http");
    await expect(
      manager.listen(
        "http",
        { resourceSubscriptions: ["fixture://one"] },
        {
          timeout: 1000,
          signal: new AbortController().signal,
          onNotification: () => {},
        }
      )
    ).rejects.toThrow();
    expect(
      peer.requests.filter((request: { rpc?: { method: string } }) =>
        ["subscriptions/listen", "resources/subscribe"].includes(
          request.rpc?.method ?? ""
        )
      )
    ).toEqual([]);
  }
);

it.each(["legacy", "modern"])(
  "%s concurrent watchers of the same URI remain independent when one scope leaves",
  async (era) => {
    const { manager, peer } = await setup({
      era,
      capabilities: { resources: { subscribe: true } },
    });
    await manager.connect("http");
    let ready = 0;
    const events: string[][] = [[], []],
      controllers = [new AbortController(), new AbortController()];
    const lifetimes = controllers.map((controller, index) =>
      manager.listen(
        "http",
        { resourceSubscriptions: ["fixture://one"] },
        {
          timeout: 1000,
          signal: controller.signal,
          onReady: () => {
            ready++;
          },
          onNotification: (event) =>
            events[index]!.push(String(event.params.uri)),
        }
      )
    );
    const ended = lifetimes.map((lifetime) =>
      expect(lifetime).rejects.toThrow()
    );
    await expect.poll(() => ready).toBe(2);
    controllers[0]!.abort();
    await ended[0];
    peer.resourceUpdated("fixture://one");
    await expect.poll(() => events).toEqual([[], ["fixture://one"]]);
    controllers[1]!.abort();
    await ended[1];
    if (era === "legacy") expect(peer.subscriptions()).toEqual([]);
  }
);
