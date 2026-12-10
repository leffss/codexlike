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
