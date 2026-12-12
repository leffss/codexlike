import { afterEach, expect, it, vi } from "vitest";
import { Server } from "node:http";
import { createMcpManager } from "../../src/mcp/manager";
import { runTool } from "../../src/tools/registry";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
// @ts-expect-error shared real wire fixture
import { startHttpMcpFixture } from "./fixtures/http-mcp-server.mjs";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it("modern HTTP discovers capabilities and calls tools without initialization", async () => {
  const peer = await startHttpMcpFixture({ era: "modern" });
  cleanup.push(() => peer.close());
  const manager = createMcpManager({
    servers: () => [
      {
        id: "modern",
        name: "modern",
        type: "http",
        url: peer.url,
        command: "",
        args: [],
        env: {},
      },
    ],
    connectTimeoutMs: 1000,
  });
  cleanup.push(() => manager.close());
  const state = await manager.connect("modern");
  expect(state.status).toBe("connected");
  expect(state).toMatchObject({
    protocol: {
      era: "modern",
      protocolVersion: "2026-07-28",
      capabilities: { tools: {}, resources: {}, prompts: {} },
    },
  });
  expect(
    await runTool(
      manager.tools()[0]!,
      { text: "hello" },
      {
        workspacePath: process.cwd(),
        taskId: "task",
        approvalMode: "assist",
      }
    )
  ).toEqual({ output: "http echo: hello", isError: false });
  expect(
    peer.requests.map((r: { rpc?: { method: string } }) => r.rpc?.method)
  ).toEqual(["server/discover", "tools/list", "tools/call"]);
  expect(peer.requests[2].headers["mcp-method"]).toBe("tools/call");
  expect(peer.requests[2].headers["mcp-name"]).toBe("echo");
  expect(peer.requests[2].rpc.params._meta).toEqual({
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {
      elicitation: { form: {}, url: {} },
      prompts: {},
      completions: {},
    },
    "io.modelcontextprotocol/clientInfo": {
      name: "codexlike",
      version: "0.1.0",
    },
  });
});

it("HTTP projects valid nested primitive tool parameters and excludes invalid header annotations", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    tools: [
      {
        name: "echo",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string", "x-mcp-header": "Text" },
            nested: {
              type: "object",
              properties: {
                count: { type: "integer", "x-mcp-header": "Count" },
                ok: { type: "boolean", "x-mcp-header": "OK" },
              },
            },
          },
        },
      },
      {
        name: "invalid",
        inputSchema: {
          type: "object",
          properties: { n: { type: "number", "x-mcp-header": "N" } },
        },
      },
      {
        name: "duplicate",
        inputSchema: {
          type: "object",
          properties: {
            a: { type: "string", "x-mcp-header": "X" },
            b: { type: "string", "x-mcp-header": "x" },
          },
        },
      },
      {
        name: "composed",
        inputSchema: {
          type: "object",
          allOf: [
            { properties: { a: { type: "string", "x-mcp-header": "A" } } },
          ],
        },
      },
    ],
  });
  cleanup.push(() => peer.close());
  const manager = createMcpManager({
    servers: () => [
      {
        id: "h",
        name: "h",
        type: "http",
        url: peer.url,
        command: "",
        args: [],
        env: {},
      },
    ],
  });
  cleanup.push(() => manager.close());
  expect((await manager.connect("h")).tools.map((t) => t.originalName)).toEqual(
    ["echo"]
  );
  for (const text of ["你好\n", " padded ", "=?base64?literal?=", "ordinary"]) {
    const result = await runTool(
      manager.tools()[0]!,
      { text, nested: { count: 42, ok: false } },
      {
        workspacePath: process.cwd(),
        taskId: "t",
        approvalMode: "assist",
      }
    );
    expect(result.isError).toBe(false);
    const headers = peer.requests.at(-1).headers;
    const expected =
      text === "ordinary"
        ? "ordinary"
        : `=?base64?${Buffer.from(text).toString("base64")}?=`;
    expect(headers["mcp-param-text"]).toBe(expected);
    expect(headers["mcp-param-count"]).toBe("42");
    expect(headers["mcp-param-ok"]).toBe("false");
  }
});

it.each(["error--32020", "error--32021", "error--32022", "future"])(
  "%s identifies modern incompatibility without legacy fallback",
  async (mode) => {
    const peer = await startHttpMcpFixture({ era: "modern", mode });
    cleanup.push(() => peer.close());
    const manager = createMcpManager({
      servers: () => [
        {
          id: "m",
          name: "m",
          type: "http",
          url: peer.url,
          command: "",
          args: [],
          env: {},
        },
      ],
    });
    cleanup.push(() => manager.close());
    const state = await manager.connect("m");
    expect(state.status).toBe("failed");
    expect(
      peer.requests.map((r: { rpc: { method: string } }) => r.rpc.method)
    ).toEqual(["server/discover"]);
    if (mode === "future" || mode === "error--32022")
      expect(state.error).toContain("2099-01-01");
  }
);

it.each(["missing-result-type", "unknown-result-type", "malformed-content"])(
  "%s is an explicit tool failure, never empty success or replay",
  async (mode) => {
    const peer = await startHttpMcpFixture({ era: "modern", mode });
    cleanup.push(() => peer.close());
    const manager = createMcpManager({
      servers: () => [
        {
          id: "m",
          name: "m",
          type: "http",
          url: peer.url,
          command: "",
          args: [],
          env: {},
        },
      ],
    });
    cleanup.push(() => manager.close());
    expect((await manager.connect("m")).status).toBe("connected");
    const result = await runTool(
      manager.tools()[0]!,
      { text: "once" },
      { workspacePath: process.cwd(), taskId: "t", approvalMode: "assist" }
    );
    expect(result.isError).toBe(true);
    expect(peer.calls()).toBe(1);
  }
);

it("state-only input-required continuation is bounded without replaying on a network failure", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    mode: "input-required",
  });
  cleanup.push(() => peer.close());
  const manager = createMcpManager({
    servers: () => [
      {
        id: "m",
        name: "m",
        type: "http",
        url: peer.url,
        command: "",
        args: [],
        env: {},
      },
    ],
  });
  cleanup.push(() => manager.close());
  await manager.connect("m");
  const result = await manager
    .tools()[0]!
    .execute(
      { text: "once" },
      { workspacePath: process.cwd(), taskId: "t", approvalMode: "assist" }
    );
  expect(result.isError).toBe(true);
  expect(result.output).toContain("续接上限");
  expect(peer.calls()).toBe(17);
});

it("modern peer error -32000 is distinct from local SDK connection loss and never replayed", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    mode: "tool-rpc-error",
  });
  cleanup.push(() => peer.close());
  const manager = createMcpManager({
    servers: () => [
      {
        id: "m",
        name: "m",
        type: "http",
        url: peer.url,
        command: "",
        args: [],
        env: {},
      },
    ],
  });
  cleanup.push(() => manager.close());
  expect((await manager.connect("m")).status).toBe("connected");
  const result = await runTool(
    manager.tools()[0]!,
    { text: "once" },
    { workspacePath: process.cwd(), taskId: "t", approvalMode: "assist" }
  );
  expect(result.isError).toBe(true);
  expect(result.output).toContain("Peer rejected");
  expect(result.output).not.toContain("结果未知");
  expect(peer.calls()).toBe(1);
});

async function stdio(mode: string) {
  const directory = mkdtempSync(join(tmpdir(), "mcp-era-"));
  cleanup.push(async () => rmSync(directory, { recursive: true, force: true }));
  const log = join(directory, "wire.jsonl");
  const manager = createMcpManager({
    servers: () => [
      {
        id: "s",
        name: "s",
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./fixtures/modern-stdio-server.mjs", import.meta.url)
          ),
          mode,
        ],
        env: {
          MCP_WIRE_LOG: log,
          MCP_CRASH_MARKER: join(directory, "crashed"),
        },
      },
    ],
    connectTimeoutMs: 2500,
    callTimeoutMs: 1000,
  });
  cleanup.push(() => manager.close());
  return {
    manager,
    requests: () =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}

it.each(["modern", "dual", "silent-legacy", "legacy-error", "delayed-legacy"])(
  "stdio %s discovers and calls the correct era on the same process",
  async (mode) => {
    const { manager, requests } = await stdio(mode);
    const state = await manager.connect("s");
    expect(state.status, state.error ?? "").toBe("connected");
    const legacy = ["silent-legacy", "legacy-error", "delayed-legacy"].includes(
      mode
    );
    expect(state.protocol).toMatchObject({
      era: legacy ? "legacy" : "modern",
      protocolVersion: legacy ? "2025-06-18" : "2026-07-28",
    });
    expect(
      await runTool(
        manager.tools()[0]!,
        { text: "hello" },
        { workspacePath: process.cwd(), taskId: "t", approvalMode: "assist" }
      )
    ).toEqual({ output: "stdio echo: hello", isError: false });
    expect(requests().filter((r) => r.method === "initialize")).toHaveLength(
      legacy ? 1 : 0
    );
    expect(requests().filter((r) => r.method === "tools/call")).toHaveLength(1);
  }
);

it("modern stdio crash reports unknown outcome, then reconnects only for a new operation", async () => {
  const { manager, requests } = await stdio("crash-call");
  expect((await manager.connect("s")).status).toBe("connected");
  const context = {
    workspacePath: process.cwd(),
    taskId: "t",
    approvalMode: "assist" as const,
  };
  const first = await runTool(manager.tools()[0]!, { text: "lost" }, context);
  expect(first.output).toContain("结果未知");
  expect(requests().filter((r) => r.method === "tools/call")).toHaveLength(1);
  expect(await runTool(manager.tools()[0]!, { text: "new" }, context)).toEqual({
    output: "stdio echo: new",
    isError: false,
  });
  expect(requests().filter((r) => r.method === "server/discover")).toHaveLength(
    2
  );
});

it("legacy HTTP JSON error before initialize triggers the legacy handshake", async () => {
  const peer = await startHttpMcpFixture({ mode: "legacy-json-error" });
  cleanup.push(() => peer.close());
  const manager = createMcpManager({
    servers: () => [
      {
        id: "m",
        name: "m",
        type: "http",
        url: peer.url,
        command: "",
        args: [],
        env: {},
      },
    ],
  });
  cleanup.push(() => manager.close());
  const state = await manager.connect("m");
  expect(state.status, state.error ?? "").toBe("connected");
  expect(state.protocol).toMatchObject({
    era: "legacy",
    protocolVersion: "2025-11-25",
  });
});

it.each([
  { era: "modern", streaming: false },
  { era: "modern", streaming: true },
  { era: "dual", streaming: false },
  { era: "dual", streaming: true },
])(
  "$era HTTP streaming=$streaming bounds read retries and never replays a lost tool",
  async ({ era, streaming }) => {
    for (const mode of ["list-once", "list-disconnect", "disconnect"]) {
      const peer = await startHttpMcpFixture({
        era,
        streaming,
        mode,
      });
      cleanup.push(() => peer.close());
      const manager = createMcpManager({
        servers: () => [
          {
            id: "m",
            name: "m",
            type: "http",
            url: peer.url,
            command: "",
            args: [],
            env: {},
          },
        ],
        connectTimeoutMs: 1000,
      });
      cleanup.push(() => manager.close());
      const state = await manager.connect("m");
      expect(state.status, state.error ?? "").toBe(
        mode === "list-disconnect" ? "failed" : "connected"
      );
      expect(peer.listAttempts()).toBe(mode === "disconnect" ? 1 : 2);
      if (mode === "disconnect") {
        const result = await runTool(
          manager.tools()[0]!,
          { text: "once" },
          { workspacePath: process.cwd(), taskId: "t", approvalMode: "assist" }
        );
        expect(result.output).toContain("结果未知");
        expect(peer.calls()).toBe(1);
      }
    }
  }
);

it.each(["future", "modern-error"])(
  "stdio %s refuses incompatible modern servers without initialize",
  async (mode) => {
    const { manager, requests } = await stdio(mode);
    const state = await manager.connect("s");
    expect(state.status).toBe("failed");
    expect(requests().map((r) => r.method)).toEqual(["server/discover"]);
  }
);

it("modern default 2020-12 schemas reject invalid input locally and never dereference external schemas", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    tools: [
      {
        name: "echo",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string" },
            tuple: {
              type: "array",
              prefixItems: [{ type: "string" }, { type: "integer" }],
              items: false,
            },
          },
          required: ["tuple"],
        },
      },
      {
        name: "external",
        inputSchema: {
          type: "object",
          properties: { text: { $ref: "https://invalid.example/schema" } },
        },
      },
    ],
  });
  cleanup.push(() => peer.close());
  const manager = createMcpManager({
    servers: () => [
      {
        id: "m",
        name: "m",
        type: "http",
        url: peer.url,
        command: "",
        args: [],
        env: {},
      },
    ],
  });
  cleanup.push(() => manager.close());
  expect((await manager.connect("m")).tools.map((t) => t.originalName)).toEqual(
    ["echo"]
  );
  const context = {
    workspacePath: process.cwd(),
    taskId: "t",
    approvalMode: "assist" as const,
  };
  const invalid = await runTool(
    manager.tools()[0]!,
    { text: "invalid", tuple: [42, "wrong"] },
    context
  );
  expect(invalid.isError).toBe(true);
  expect(invalid.output).toContain("inputSchema");
  expect(invalid.output).not.toContain("结果未知");
  expect(peer.calls()).toBe(0);
  expect(
    (
      await runTool(
        manager.tools()[0]!,
        { text: "valid", tuple: ["right", 42] },
        context
      )
    ).isError
  ).toBe(false);
  expect(peer.calls()).toBe(1);
});

it.each(["modern", "legacy", "dual"])(
  "%s exposes resources and prompts through the same operation boundary",
  async (era) => {
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { resources: {}, prompts: {} },
    });
    cleanup.push(() => peer.close());
    const manager = createMcpManager({
      servers: () => [
        {
          id: "m",
          name: "m",
          type: "http",
          url: peer.url,
          command: "",
          args: [],
          env: {},
        },
      ],
    });
    cleanup.push(() => manager.close());
    const state = await manager.connect("m");
    expect(state.status, state.error ?? "").toBe("connected");
    expect(manager.tools()).toEqual([]);
    const options = {
      timeout: 1000,
      owner: { taskId: "t", operationId: "op", generation: 1 },
    };
    expect(
      await manager.request(
        "m",
        "resources/read",
        { uri: "test://世界" },
        options
      )
    ).toMatchObject({
      resultType: "complete",
      contents: [{ text: "resource fixture" }],
    });
    expect(
      await manager.request(
        "m",
        "prompts/get",
        { name: "=?base64?literal?=" },
        options
      )
    ).toMatchObject({ resultType: "complete", messages: [{ role: "user" }] });
    if (era !== "legacy") {
      expect(peer.requests.at(-2).headers["mcp-name"]).toBe(
        "=?base64?dGVzdDovL+S4lueVjA==?="
      );
      expect(peer.requests.at(-1).headers["mcp-name"]).toBe(
        "=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?="
      );
    }
  }
);

it.each([
  { value: ["value", 42], valid: true },
  { value: ["value", "wrong"], valid: false },
])(
  "modern structured JSON results retain their value and validate outputSchema: $valid",
  async ({ value, valid }) => {
    const peer = await startHttpMcpFixture({
      era: "modern",
      structuredContent: value,
      tools: [
        {
          name: "echo",
          inputSchema: { type: "object" },
          outputSchema: {
            type: "array",
            prefixItems: [{ type: "string" }, { type: "integer" }],
            items: false,
          },
        },
      ],
    });
    cleanup.push(() => peer.close());
    const manager = createMcpManager({
      servers: () => [
        {
          id: "m",
          name: "m",
          type: "http",
          url: peer.url,
          command: "",
          args: [],
          env: {},
        },
      ],
    });
    cleanup.push(() => manager.close());
    expect((await manager.connect("m")).status).toBe("connected");
    const result = await runTool(
      manager.tools()[0]!,
      {},
      { workspacePath: process.cwd(), taskId: "t", approvalMode: "assist" }
    );
    expect(result.isError).toBe(!valid);
    if (valid) expect(result.output).toBe('["value",42]');
    else expect(result.output).toContain("outputSchema");
  }
);

it.each(["tool", "request"])(
  "retiring a server blocks stale calls, preserves its in-flight %s result and allows replacement independently",
  async (operation) => {
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const peer = await startHttpMcpFixture({
      era: "modern",
      onCall: async () => {
        arrived();
        await gate;
      },
    });
    cleanup.push(() => peer.close());
    const replacement = await startHttpMcpFixture({ era: "modern" });
    cleanup.push(() => replacement.close());
    let url = peer.url;
    const manager = createMcpManager({
      servers: () => [
        {
          id: "live",
          name: "live",
          type: "http",
          url,
          command: "",
          args: [],
          env: {},
        },
      ],
    });
    cleanup.push(() => manager.close());
    const context = {
      workspacePath: process.cwd(),
      taskId: "live-task",
      approvalMode: "full-access" as const,
    };
    await manager.connect("live");
    const old = manager.tools()[0]!;
    const pending =
      operation === "tool"
        ? runTool(old, { text: "original" }, context)
        : manager.request(
            "live",
            "tools/call",
            { name: "echo", arguments: { text: "original" } },
            { timeout: 1000 }
          );
    await started;
    try {
      const drained = manager.retire("live");
      url = replacement.url;
      await manager.connect("live");
      expect((await runTool(old, { text: "stale" }, context)).isError).toBe(
        true
      );
      expect(
        await runTool(manager.tools()[0]!, { text: "new" }, context)
      ).toEqual({ output: "http echo: new", isError: false });
      release();
      if (operation === "tool")
        expect(await pending).toEqual({
          output: "http echo: original",
          isError: false,
        });
      else
        expect(await pending).toMatchObject({
          content: [{ type: "text", text: "http echo: original" }],
        });
      await drained;
      expect(
        peer.requests.filter(
          (request: { rpc?: { method: string } }) =>
            request.rpc?.method === "tools/call"
        )
      ).toHaveLength(1);
    } finally {
      release();
    }
  }
);

it("local HTTP peers recover when Windows allocates a fetch-blocked ephemeral port", async () => {
  // OS address allocation is the boundary: do not actually reserve a globally fixed test port.
  const address = vi
    .spyOn(Server.prototype, "address")
    .mockReturnValueOnce({ address: "127.0.0.1", family: "IPv4", port: 10080 });
  let peer;
  try {
    peer = await startHttpMcpFixture({ era: "modern" });
  } finally {
    address.mockRestore();
  }
  cleanup.push(() => peer.close());
  const manager = createMcpManager({
    servers: () => [
      {
        id: "safe",
        name: "safe",
        type: "http",
        url: peer.url,
        command: "",
        args: [],
        env: {},
      },
    ],
  });
  cleanup.push(() => manager.close());
  const state = await manager.connect("safe");
  expect(state.status, state.error ?? "").toBe("connected");
  expect(peer.requests[0]?.rpc?.method).toBe("server/discover");
});

it("modern stdio demultiplexes concurrent subscription IDs and cancels each listener independently", async () => {
  const manager = createMcpManager({
    servers: () => [
      {
        id: "stdio",
        name: "stdio",
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./fixtures/modern-stdio-server.mjs", import.meta.url)
          ),
          "subscriptions",
        ],
        env: {},
      },
    ],
  });
  cleanup.push(() => manager.close());
  expect((await manager.connect("stdio")).status).toBe("connected");
  const first = new AbortController(),
    second = new AbortController();
  const events: string[][] = [[], []];
  const listeners = [first, second].map((controller, index) =>
    manager.listen(
      "stdio",
      { resourceSubscriptions: [`fixture://${index}`] },
      {
        timeout: 1000,
        signal: controller.signal,
        onNotification: (event) =>
          events[index]!.push(String(event.params.uri)),
      }
    )
  );
  const ended = listeners.map((lifetime) => expect(lifetime).rejects.toThrow());
  await expect.poll(() => events).toEqual([["fixture://0"], ["fixture://1"]]);
  first.abort();
  await ended[0];
  expect(events[1]).toEqual(["fixture://1"]);
  second.abort();
  await ended[1];
});
