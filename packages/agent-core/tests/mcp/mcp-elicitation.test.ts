import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { createMcpManager } from "../../src/mcp/manager";
import { McpOperationBudget } from "../../src/mcp/operation-budget";
const roots: string[] = [];
const managers: ReturnType<typeof createMcpManager>[] = [];
function manager(
  era: string,
  timeout = 1000,
  env: Record<string, string> = {}
) {
  const m = createMcpManager({
    servers: () => [
      {
        id: "forms",
        name: "Forms",
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./fixtures/elicitation-server.mjs", import.meta.url)
          ),
          era,
        ],
        env,
      },
    ],
    callTimeoutMs: timeout,
  });
  managers.push(m);
  return m;
}
const context = {
  workspacePath: process.cwd(),
  taskId: "task",
  toolCallId: "call",
  approvalMode: "full-access" as const,
};
afterEach(async () => {
  for (const m of managers.splice(0)) await m.close();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
it.each(["modern", "legacy"])(
  "%s successful operation preserves the caller-owned budget signal",
  async (era) => {
    const m = manager(era);
    await m.connect("forms");
    const budget = new McpOperationBudget(1000);
    try {
      const result = await m.request(
        "forms",
        "tools/call",
        { name: "form", arguments: {} },
        {
          timeout: 1000,
          budget,
          signal: budget.signal,
          owner: { taskId: "task", operationId: "call", generation: 0 },
          elicit: async () => ({ action: "decline" }),
        }
      );
      expect(result.resultType).toBe("complete");
      expect(budget.signal.aborted).toBe(false);
    } finally {
      budget.dispose();
    }
  }
);
it.each(["modern", "legacy"])(
  "%s redacts configured credentials from form display without changing host operation identity",
  async (era) => {
    const secret = "synthetic-private-value-3782";
    const m = manager(era, 1000, {
      TEST_CREDENTIAL: secret,
      MCP_FORM_MESSAGE: `Provide ordinary name (${secret})`,
      MCP_FORM_SCHEMA: JSON.stringify({
        type: "object",
        properties: { name: { type: "string", title: `Display ${secret}` } },
      }),
    });
    await m.connect("forms");
    let seen: unknown;
    const result = await m.tools()[0]!.execute(
      {},
      {
        ...context,
        requestMcpElicitation: async (input) => {
          seen = input;
          return { action: "accept", content: { name: "Alice" } };
        },
      }
    );
    expect(result.isError).toBe(false);
    expect(JSON.stringify(seen)).not.toContain(secret);
    expect(seen).toMatchObject({
      operationId: "call",
      serverId: "forms",
      schema: { properties: { name: { type: "string" } } },
    });
  }
);
it("rejects credential-bearing enum values instead of changing protocol identities", async () => {
  const secret = "synthetic-private-value-3782";
  const m = manager("modern", 1000, {
    TEST_CREDENTIAL: secret,
    MCP_FORM_SCHEMA: JSON.stringify({
      type: "object",
      properties: { name: { type: "string", enum: [secret] } },
    }),
  });
  await m.connect("forms");
  let shown = false;
  const result = await m.tools()[0]!.execute(
    {},
    {
      ...context,
      requestMcpElicitation: async () => {
        shown = true;
        return { action: "decline" };
      },
    }
  );
  expect(shown).toBe(false);
  expect(result.isError).toBe(true);
  expect(result.output).not.toContain(secret);
});
it("MRTR echoes only the latest opaque state and only the current input identifiers", async () => {
  const m = manager("modern", 1000, { MCP_CONTINUATION_CHAIN: "1" });
  await m.connect("forms");
  const seen: string[] = [];
  const result = await m.tools()[0]!.execute(
    {},
    {
      ...context,
      requestMcpElicitation: async (input) => {
        seen.push(input.message);
        return { action: "decline" };
      },
    }
  );
  expect(seen).toEqual(["Your name", "Next name"]);
  expect(result.isError).toBe(false);
  const params = JSON.parse(result.output);
  expect(params).not.toHaveProperty("requestState");
  expect(params.inputResponses).toEqual({ next: { action: "decline" } });
  expect(params.name).toBe("form");
  expect(params.arguments).toEqual({});
});
it.each(["modern", "legacy"])(
  "%s operation sends only its user's form answer to its operation-owned channel",
  async (era) => {
    const m = createMcpManager({
      servers: () => [
        {
          id: "forms",
          name: "Forms",
          command: process.execPath,
          args: [
            fileURLToPath(
              new URL("./fixtures/elicitation-server.mjs", import.meta.url)
            ),
            era,
          ],
          env: {},
        },
      ],
    });
    managers.push(m);
    expect((await m.connect("forms")).status).toBe("connected");
    const seen: unknown[] = [];
    const result = await m.tools()[0]!.execute(
      {},
      {
        workspacePath: process.cwd(),
        taskId: "task-1",
        toolCallId: "call-1",
        approvalMode: "full-access",
        requestMcpElicitation: async (r) => {
          seen.push(r);
          return { action: "accept", content: { name: "Alice" } };
        },
      }
    );
    expect(seen).toMatchObject([
      {
        serverId: "forms",
        serverName: "Forms",
        operationId: "call-1",
        message: "Your name",
      },
    ]);
    expect(result).toEqual({
      isError: false,
      output: '{"action":"accept","content":{"name":"Alice"}}',
    });
  }
);
it.each(["modern", "legacy"])(
  "%s human waiting pauses the operation deadline",
  async (era) => {
    const m = manager(era, 200);
    await m.connect("forms");
    const result = await m.tools()[0]!.execute(
      {},
      {
        ...context,
        requestMcpElicitation: async () => {
          await new Promise((r) => setTimeout(r, 350));
          return { action: "decline" };
        },
      }
    );
    expect(result).toEqual({ isError: false, output: '{"action":"decline"}' });
  }
);
it("modern continuation retains execution time already spent before human waiting", async () => {
  const m = manager("modern", 110, { MCP_STEP_DELAY: "70" });
  await m.connect("forms");
  const result = await m.tools()[0]!.execute(
    {},
    {
      ...context,
      requestMcpElicitation: async () => {
        await new Promise((r) => setTimeout(r, 180));
        return { action: "cancel" };
      },
    }
  );
  expect(result.isError).toBe(true);
  expect(result.output).toContain("超时");
});
it.each(["modern", "legacy"])(
  "%s stop settles even if an answer arrives late",
  async (era) => {
    const m = manager(era);
    await m.connect("forms");
    const stop = new AbortController();
    let shown!: () => void;
    const appeared = new Promise<void>((r) => {
      shown = r;
    });
    let answer!: (result: { action: "decline" }) => void;
    const pending = m.tools()[0]!.execute(
      {},
      {
        ...context,
        signal: stop.signal,
        requestMcpElicitation: () => {
          shown();
          return new Promise((r) => {
            answer = r;
          });
        },
      }
    );
    await appeared;
    stop.abort(new Error("stopped"));
    const result = await Promise.race([
      pending,
      new Promise<never>((_, r) =>
        setTimeout(() => r(new Error("stop did not settle")), 800)
      ),
    ]);
    expect(result.isError).toBe(true);
    answer({ action: "decline" });
  }
);
it.each(["modern", "legacy"])(
  "%s concurrent operations retain independent task, child and answer ownership",
  async (era) => {
    const m = manager(era);
    await m.connect("forms");
    const tool = m.tools()[0]!;
    const answers = await Promise.all(
      ["A", "B"].map((name, index) =>
        tool.execute(
          {},
          {
            ...context,
            taskId: `task-${name}`,
            toolCallId: `op-${name}`,
            executorId: index ? "child-B" : null,
            requestMcpElicitation: async (input) => {
              expect(input.operationId).toBe(`op-${name}`);
              await new Promise((r) => setTimeout(r, index ? 10 : 50));
              return { action: "accept", content: { name: `Answer ${name}` } };
            },
          }
        )
      )
    );
    expect(answers.map((a) => JSON.parse(a.output).content.name)).toEqual([
      "Answer A",
      "Answer B",
    ]);
  }
);
it.each(["modern", "legacy"])(
  "%s requests without an operation owner decline without a human waiter",
  async (era) => {
    const m = manager(era);
    await m.connect("forms");
    let shown = false;
    const result = await m.request(
      "forms",
      "tools/call",
      { name: "form", arguments: {} },
      {
        timeout: 1000,
        elicit: async () => {
          shown = true;
          return { action: "accept", content: { name: "Wrong" } };
        },
      }
    );
    expect(shown).toBe(false);
    expect(result.content).toEqual([
      { type: "text", text: '{"action":"decline"}' },
    ]);
  }
);
it.each([
  [
    "single enum",
    {
      name: {
        type: "string",
        oneOf: [
          { const: "blue", title: "Blue" },
          { const: "red", title: "Red" },
        ],
      },
    },
    { name: "blue" },
    false,
  ],
  [
    "invalid single enum",
    { name: { type: "string", enum: ["blue"] } },
    { name: "red" },
    true,
  ],
  [
    "multiselect",
    {
      name: {
        type: "array",
        items: {
          anyOf: [
            { const: "a", title: "A" },
            { const: "b", title: "B" },
          ],
        },
        minItems: 1,
        maxItems: 2,
      },
    },
    { name: ["a", "b"] },
    false,
  ],
  [
    "duplicate multiselect",
    { name: { type: "array", items: { type: "string", enum: ["a", "b"] } } },
    { name: ["a", "a"] },
    true,
  ],
  [
    "out of range",
    { name: { type: "integer", minimum: 18, maximum: 99 } },
    { name: 17 },
    true,
  ],
  [
    "integer",
    { name: { type: "integer", minimum: 18, maximum: 99 } },
    { name: 21 },
    false,
  ],
  ["boolean", { name: { type: "boolean" } }, { name: false }, false],
  [
    "unknown constraint",
    { name: { type: "string", pattern: ".*" } },
    { name: "ok" },
    true,
  ],
  ["credential", { apiKey: { type: "string" } }, { apiKey: "synthetic" }, true],
] as const)(
  "validates %s before protocol continuation",
  async (_label, properties, content, isError) => {
    const m = manager("modern", 1000, {
      MCP_FORM_SCHEMA: JSON.stringify({
        type: "object",
        properties,
        required: Object.keys(properties),
      }),
    });
    await m.connect("forms");
    const result = await m.tools()[0]!.execute(
      {},
      {
        ...context,
        requestMcpElicitation: async () => ({
          action: "accept",
          content: structuredClone(
            content
          ) as import("../../src/interaction/mcp-elicitation").McpFormContent,
        }),
      }
    );
    expect(result.isError).toBe(isError);
    if (!isError)
      expect(JSON.parse(result.output)).toEqual({ action: "accept", content });
  }
);
it("refuses unsupported nested schemas without showing a form", async () => {
  const m = createMcpManager({
    servers: () => [
      {
        id: "forms",
        name: "Forms",
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./fixtures/elicitation-server.mjs", import.meta.url)
          ),
          "modern",
        ],
        env: {
          MCP_FORM_SCHEMA: JSON.stringify({
            type: "object",
            properties: { name: { type: "object" } },
          }),
        },
      },
    ],
  });
  managers.push(m);
  await m.connect("forms");
  let shown = false;
  const r = await m.tools()[0]!.execute(
    {},
    {
      workspacePath: process.cwd(),
      taskId: "task",
      toolCallId: "call",
      approvalMode: "full-access",
      requestMcpElicitation: async () => {
        shown = true;
        return { action: "accept", content: { name: "wrong" } };
      },
    }
  );
  expect(shown).toBe(false);
  expect(r.isError).toBe(true);
  expect(r.output).toContain("不支持");
});

it.each(["modern", "legacy"])(
  "%s URL consent opens only the private target and returns no content",
  async (era) => {
    const target =
      "https://flow.example/verify/private-once?one_time=private-once#credential";
    const opened: string[] = [];
    const m = createMcpManager({
      servers: () => [
        {
          id: "url",
          name: "URL server",
          command: process.execPath,
          args: [
            fileURLToPath(
              new URL("./fixtures/elicitation-server.mjs", import.meta.url)
            ),
            era,
          ],
          env: { MCP_URL_TARGET: target },
        },
      ],
      inspectUrl: async () => {},
      openUrl: async (url) => {
        opened.push(url);
      },
    });
    managers.push(m);
    await m.connect("url");
    const result = await m.tools()[0]!.execute(
      {},
      {
        ...context,
        requestMcpElicitation: async (input) => {
          expect(opened).toEqual([]);
          expect(input).toMatchObject({
            mode: "url",
            url: "https://flow.example/",
            serverName: "URL server",
            operationId: "call",
          });
          expect(JSON.stringify(input)).not.toContain("private-once");
          return { action: "accept" };
        },
      }
    );
    expect(result.isError).toBe(false);
    expect(opened).toEqual([target]);
    expect(JSON.parse(result.output)).toEqual({ action: "accept" });
  }
);

it("URL inspection shows the full private address only through the host, then requires a fresh consent", async () => {
  const target = "https://flow.example/private-once?token=one-time";
  const inspected: string[] = [],
    opened: string[] = [];
  const m = createMcpManager({
    servers: () => [
      {
        id: "url",
        name: "URL",
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./fixtures/elicitation-server.mjs", import.meta.url)
          ),
          "modern",
        ],
        env: { MCP_URL_TARGET: target },
      },
    ],
    inspectUrl: async (url) => {
      inspected.push(url);
    },
    openUrl: async (url) => {
      opened.push(url);
    },
  });
  managers.push(m);
  await m.connect("url");
  let step = 0;
  const result = await m.tools()[0]!.execute(
    {},
    {
      ...context,
      requestMcpElicitation: async (input) => {
        expect(JSON.stringify(input)).not.toContain("private-once");
        expect(opened).toEqual([]);
        if (step++ === 0) return { action: "inspect" };
        expect(inspected).toEqual([target]);
        return { action: "decline" };
      },
    }
  );
  expect(result.isError).toBe(false);
  expect(opened).toEqual([]);
  expect(step).toBe(2);
});

it.each([
  "file:///private-once",
  "javascript:alert(1)",
  "http://untrusted.example/private-once",
  "https://user:private-once@flow.example/path",
])(
  "unsafe external URL %s is rejected before the host sees it",
  async (target) => {
    const m = manager("modern", 1000, { MCP_URL_TARGET: target });
    await m.connect("forms");
    let asked = false;
    const result = await m.tools()[0]!.execute(
      {},
      {
        ...context,
        requestMcpElicitation: async () => {
          asked = true;
          return { action: "accept" };
        },
      }
    );
    expect(asked).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.output).not.toContain("private-once");
  }
);
it("private URL path/query/fragment repeated in server prose never enters history input", async () => {
  const target =
    "https://flow.example/verify/private-once?token=secret-query#secret-fragment";
  const m = createMcpManager({
    servers: () => [
      {
        id: "url",
        name: "URL",
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./fixtures/elicitation-server.mjs", import.meta.url)
          ),
          "modern",
        ],
        env: {
          MCP_URL_TARGET: target,
          MCP_URL_MESSAGE: `Inspect ${target} or private-once secret-query secret-fragment`,
        },
      },
    ],
    openUrl: async () => {},
  });
  managers.push(m);
  await m.connect("url");
  let seen: unknown;
  const result = await m.tools()[0]!.execute(
    {},
    {
      ...context,
      requestMcpElicitation: async (input) => {
        seen = input;
        return { action: "cancel" };
      },
    }
  );
  expect(result.isError).toBe(false);
  for (const secret of ["private-once", "secret-query", "secret-fragment"])
    expect(JSON.stringify(seen)).not.toContain(secret);
});

it("URL privacy preserves MCP result grammar when private path/query/fragment equal protocol words", async () => {
  const m = createMcpManager({
    servers: () => [
      {
        id: "url",
        name: "URL",
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./fixtures/elicitation-server.mjs", import.meta.url)
          ),
          "modern",
        ],
        env: {
          MCP_URL_TARGET: "https://flow.example/content?nonce=complete#text",
        },
      },
    ],
    inspectUrl: async () => {},
    openUrl: async () => {},
  });
  managers.push(m);
  await m.connect("url");
  const result = await m
    .tools()[0]!
    .execute(
      {},
      { ...context, requestMcpElicitation: async () => ({ action: "accept" }) }
    );
  expect(result).toMatchObject({
    isError: false,
    output: '{"action":"accept"}',
  });
});
it("legacy serializes one executor with current operation ownership; cancelling a queued call never sends or cancels its neighbor", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-serial-"));
  roots.push(root);
  const log = join(root, "wire.jsonl");
  const m = manager("legacy", 1000, { MCP_WIRE_LOG: log });
  await m.connect("forms");
  const tool = m.tools()[0]!;
  let accept!: () => void;
  let shown!: () => void;
  const ready = new Promise<void>((resolve) => {
    shown = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    accept = resolve;
  });
  const seen: string[] = [];
  const first = tool.execute(
    {},
    {
      ...context,
      toolCallId: "first",
      requestMcpElicitation: async (input) => {
        seen.push(input.operationId);
        shown();
        await gate;
        return { action: "accept", content: { name: "First" } };
      },
    }
  );
  await ready;
  const cancelled = new AbortController();
  const second = tool.execute(
    {},
    {
      ...context,
      signal: cancelled.signal,
      toolCallId: "cancelled",
      requestMcpElicitation: async () => {
        throw new Error("cancelled operation was sent");
      },
    }
  );
  const third = tool.execute(
    {},
    {
      ...context,
      toolCallId: "third",
      requestMcpElicitation: async (input) => {
        seen.push(input.operationId);
        return { action: "accept", content: { name: "Third" } };
      },
    }
  );
  cancelled.abort(new Error("cancel queued only"));
  expect((await second).isError).toBe(true);
  expect(seen).toEqual(["first"]);
  accept();
  expect(JSON.parse((await first).output).content.name).toBe("First");
  expect(JSON.parse((await third).output).content.name).toBe("Third");
  expect(seen).toEqual(["first", "third"]);
  expect(
    readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line && JSON.parse(line).method === "tools/call")
  ).toHaveLength(2);
});
it("legacy stopping an executor cancels its active and queued operations without sending queued calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-stop-queue-"));
  roots.push(root);
  const log = join(root, "wire.jsonl");
  const m = manager("legacy", 1000, { MCP_WIRE_LOG: log });
  await m.connect("forms");
  const stop = new AbortController();
  let shown!: () => void;
  const ready = new Promise<void>((resolve) => {
    shown = resolve;
  });
  const tool = m.tools()[0]!;
  const first = tool.execute(
    {},
    {
      ...context,
      signal: stop.signal,
      requestMcpElicitation: async () => {
        shown();
        return new Promise(() => undefined);
      },
    }
  );
  await ready;
  let queuedShown = false;
  const second = tool.execute(
    {},
    {
      ...context,
      signal: stop.signal,
      toolCallId: "queued",
      requestMcpElicitation: async () => {
        queuedShown = true;
        return { action: "decline" };
      },
    }
  );
  stop.abort(new Error("executor stopped"));
  expect((await first).isError).toBe(true);
  expect((await second).isError).toBe(true);
  expect(queuedShown).toBe(false);
  expect(
    readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line && JSON.parse(line).method === "tools/call")
  ).toHaveLength(1);
});
it("legacy promptly removes a queued operation when its independent host lifetime stops", async () => {
  const m = manager("legacy");
  await m.connect("forms");
  let shown!: () => void;
  let accept!: () => void;
  const ready = new Promise<void>((resolve) => {
    shown = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    accept = resolve;
  });
  const first = m.request(
    "forms",
    "tools/call",
    { name: "form" },
    {
      timeout: 1000,
      owner: { taskId: "same", operationId: "active", generation: 0 },
      elicit: async () => {
        shown();
        await gate;
        return { action: "accept", content: { name: "Active" } };
      },
    }
  );
  await ready;
  const stopped = new AbortController();
  let queuedShown = false;
  const queued = m.request(
    "forms",
    "tools/call",
    { name: "form" },
    {
      timeout: 1000,
      signal: new AbortController().signal,
      executorSignal: stopped.signal,
      owner: { taskId: "same", operationId: "queued", generation: 0 },
      elicit: async () => {
        queuedShown = true;
        return { action: "decline" };
      },
    }
  );
  const result = queued.then(
    () => "sent",
    () => "cancelled"
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  stopped.abort();
  let outcome;
  try {
    outcome = await Promise.race([
      result,
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("still queued"), 50)
      ),
    ]);
  } finally {
    accept();
  }
  expect((await first).content).toEqual([
    { type: "text", text: '{"action":"accept","content":{"name":"Active"}}' },
  ]);
  await result;
  expect(queuedShown).toBe(false);
  expect(outcome).toBe("cancelled");
});
