import { afterEach, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { createMcpManager } from "../../src/mcp/manager";
import { startStatefulHttp } from "./fixtures/stateful-server.mjs";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
it.each(["stdio", "http"])(
  "legacy %s preserves state across main and child calls with executor isolation",
  async (type) => {
    const http = type === "http" ? await startStatefulHttp() : undefined;
    if (http) cleanup.push(http.close);
    const config = http
      ? { type: "http" as const, url: http.url }
      : {
          command: process.execPath,
          args: [
            fileURLToPath(
              new URL("./fixtures/stateful-server.mjs", import.meta.url)
            ),
          ],
        };
    const manager = createMcpManager({
      servers: () => [
        {
          id: "stateful",
          name: "stateful",
          command: "",
          args: [],
          env: {},
          ...config,
        },
      ],
    });
    cleanup.push(() => manager.close());
    expect((await manager.connect("stateful")).status).toBe("connected");
    const tools = manager.tools();
    let operation = 0;
    const call = (name: string, session?: string, executorId?: string) =>
      tools
        .find((t) => t.name === `mcp_stateful_${name}`)!
        .execute(
          { session },
          {
            workspacePath: process.cwd(),
            taskId: "task",
            executorId,
            toolCallId: `call-${++operation}`,
            approvalMode: "full-access",
            requestMcpElicitation: async () => ({ action: "decline" }),
          }
        );
    const main = await call("create_session");
    const child = await call("create_session", undefined, "child");
    expect(main.isError).toBe(false);
    expect(child.isError).toBe(false);
    expect(await call("use_session", main.output)).toMatchObject({
      isError: false,
      output: "session retained",
    });
    expect(await call("use_session", child.output, "child")).toMatchObject({
      isError: false,
      output: "session retained",
    });
    expect((await call("use_session", main.output, "child")).isError).toBe(
      true
    );
    expect((await call("use_session", child.output)).isError).toBe(true);
  }
);

it.each(["stdio", "http"])(
  "legacy %s drops idle executor state on stop and retires every executor state on configuration replacement",
  async (type) => {
    const http = type === "http" ? await startStatefulHttp() : undefined;
    if (http) cleanup.push(http.close);
    const config = http
      ? { type: "http" as const, url: http.url }
      : {
          command: process.execPath,
          args: [
            fileURLToPath(
              new URL("./fixtures/stateful-server.mjs", import.meta.url)
            ),
          ],
        };
    const manager = createMcpManager({
      servers: () => [
        {
          id: "stateful",
          name: "stateful",
          command: "",
          args: [],
          env: {},
          ...config,
        },
      ],
    });
    cleanup.push(() => manager.close());
    await manager.connect("stateful");
    let operation = 0;
    const call = (name: string, session?: string, signal?: AbortSignal) =>
      manager
        .tools()
        .find((t) => t.name === `mcp_stateful_${name}`)!
        .execute(
          { session },
          {
            workspacePath: process.cwd(),
            taskId: "task",
            signal,
            toolCallId: `call-${++operation}`,
            approvalMode: "full-access",
            requestMcpElicitation: async () => ({ action: "decline" }),
          }
        );
    const stop = new AbortController();
    const original = await call("create_session", undefined, stop.signal);
    stop.abort();
    expect((await call("use_session", original.output)).isError).toBe(true);
    const replacement = await call("create_session");
    expect((await call("use_session", replacement.output)).output).toBe(
      "session retained"
    );
    await manager.retire("stateful");
    await manager.connect("stateful");
    expect((await call("use_session", replacement.output)).isError).toBe(true);
  }
);
it("legacy HTTP bounds executor sessions without evicting existing state, and stop releases capacity", async () => {
  const http = await startStatefulHttp();
  cleanup.push(http.close);
  const manager = createMcpManager({
    servers: () => [
      {
        id: "stateful",
        name: "stateful",
        command: "",
        args: [],
        env: {},
        type: "http",
        url: http.url,
      },
    ],
  });
  cleanup.push(() => manager.close());
  await manager.connect("stateful");
  const stop = new AbortController();
  const call = (
    taskId: string,
    name = "create_session",
    session?: string,
    signal?: AbortSignal
  ) =>
    manager.request(
      "stateful",
      "tools/call",
      { name, arguments: { session } },
      {
        timeout: 1000,
        signal,
        owner: { taskId, operationId: name, generation: 0 },
        elicit: async () => ({ action: "decline" }),
      }
    );
  const first = await call("task-0", "create_session", undefined, stop.signal);
  for (let index = 1; index < 64; index++) await call(`task-${index}`);
  await expect(call("overflow")).rejects.toThrow("上限");
  expect(
    (
      await call(
        "task-0",
        "use_session",
        (first.content as { text: string }[])[0]!.text
      )
    ).isError
  ).toBe(false);
  // Rebind the current executor's stop signal after checking its retained state.
  await call("task-0", "create_session", undefined, stop.signal);
  stop.abort();
  expect((await call("overflow")).resultType).toBe("complete");
});
it("legacy HTTP resolves authentication fetch against the current operation and active budget on a retained session", async () => {
  const http = await startStatefulHttp();
  cleanup.push(http.close);
  const seen: string[] = [];
  const manager = createMcpManager({
    servers: () => [
      {
        id: "stateful",
        name: "stateful",
        command: "",
        args: [],
        env: {},
        type: "http",
        url: http.url,
      },
    ],
    httpFetch: (_config, operation) => async (input, init) => {
      if (
        typeof init?.body === "string" &&
        JSON.parse(init.body).method === "tools/call"
      ) {
        operation.signal?.throwIfAborted();
        expect(operation.budget?.signal).toBe(operation.signal);
        seen.push(operation.owner!.operationId);
      }
      return fetch(input, init);
    },
  });
  cleanup.push(() => manager.close());
  await manager.connect("stateful");
  const call = (operationId: string, name: string, session?: string) =>
    manager.request(
      "stateful",
      "tools/call",
      { name, arguments: { session } },
      {
        timeout: 1000,
        owner: { taskId: "task", operationId, generation: 0 },
        elicit: async () => ({ action: "decline" }),
      }
    );
  const first = await call("create", "create_session");
  await call(
    "use",
    "use_session",
    (first.content as { text: string }[])[0]!.text
  );
  expect(seen).toEqual(["create", "use"]);
});
it("legacy rejects a pre-aborted host executor lifetime even when its operation signal is live", async () => {
  const http = await startStatefulHttp();
  cleanup.push(http.close);
  const manager = createMcpManager({
    servers: () => [
      {
        id: "stateful",
        name: "stateful",
        command: "",
        args: [],
        env: {},
        type: "http",
        url: http.url,
      },
    ],
  });
  cleanup.push(() => manager.close());
  await manager.connect("stateful");
  const stopped = new AbortController();
  stopped.abort(new Error("executor already stopped"));
  await expect(
    manager.request(
      "stateful",
      "tools/call",
      { name: "create_session" },
      {
        timeout: 1000,
        executorSignal: stopped.signal,
        signal: new AbortController().signal,
        owner: { taskId: "stopped", operationId: "never-send", generation: 0 },
        elicit: async () => ({ action: "decline" }),
      }
    )
  ).rejects.toThrow();
});
it("legacy source retirement during owned initialization never sends the pending first tool call", async () => {
  const http = await startStatefulHttp();
  cleanup.push(http.close);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const manager = createMcpManager({
    servers: () => [
      {
        id: "stateful",
        name: "stateful",
        command: "",
        args: [],
        env: {},
        type: "http",
        url: http.url,
      },
    ],
    httpFetch: (_server, operation) => async (input, init) => {
      if (
        operation.owner?.operationId === "initializing" &&
        typeof init?.body === "string" &&
        JSON.parse(init.body).method === "initialize"
      ) {
        entered();
        await gate;
      }
      return fetch(input, init);
    },
  });
  cleanup.push(() => manager.close());
  await manager.connect("stateful");
  const pending = manager
    .request(
      "stateful",
      "tools/call",
      { name: "create_session" },
      {
        timeout: 1000,
        owner: { taskId: "task", operationId: "initializing", generation: 0 },
        elicit: async () => ({ action: "decline" }),
      }
    )
    .then(
      () => "sent",
      () => "not-sent"
    );
  await started;
  const draining = manager.retire("stateful");
  release();
  expect(await pending).toBe("not-sent");
  await draining;
  expect(http.calls).toHaveLength(0);
});
