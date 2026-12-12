import { createInterface } from "node:readline";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const mode = process.argv[2] ?? "modern";
const log = process.env.MCP_WIRE_LOG;
const marker = process.env.MCP_CRASH_MARKER;
if (process.env.FAKE_MCP_LIFECYCLE_DIR)
  writeFileSync(
    join(process.env.FAKE_MCP_LIFECYCLE_DIR, `${process.pid}.started`),
    "started"
  );
const input = createInterface({ input: process.stdin });
input.on("close", () => process.exit(0));
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (log) appendFileSync(log, `${JSON.stringify(request)}\n`);
  if (request.id === undefined) return;
  const reply = (result) =>
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`
    );
  const fail = (code, message, data) =>
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message, data } })}\n`
    );
  if (request.method === "server/discover") {
    if (mode === "delayed-legacy") {
      setTimeout(
        () =>
          reply({
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
          }),
        1650
      );
      return;
    }
    if (mode === "silent-legacy") return;
    if (mode === "legacy-error") return fail(-32602, "Must initialize first");
    if (mode === "future")
      return fail(-32022, "Unsupported protocol", {
        supported: ["2099-01-01"],
        requested: "2026-07-28",
      });
    if (mode === "modern-error") return fail(-32021, "Capability unavailable");
    return reply({
      resultType: "complete",
      supportedVersions: ["2026-07-28"],
      capabilities: {
        tools: {},
        resources:
          mode === "subscriptions"
            ? { subscribe: true, listChanged: true }
            : {},
        prompts: {},
      },
      ttlMs: 0,
      cacheScope: "private",
    });
  }
  if (
    request.method === "initialize" &&
    ["dual", "silent-legacy", "legacy-error", "delayed-legacy"].includes(mode)
  ) {
    return reply({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "stdio-fixture", version: "1" },
      capabilities: { tools: {} },
    });
  }
  if (!["silent-legacy", "legacy-error", "delayed-legacy"].includes(mode)) {
    const meta = request.params?._meta;
    if (
      meta?.["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28" ||
      JSON.stringify(meta?.["io.modelcontextprotocol/clientCapabilities"]) !==
        '{"elicitation":{"form":{},"url":{}},"prompts":{},"completions":{}}'
    )
      return fail(-32602, "Required per-request metadata missing");
  }
  if (request.method === "subscriptions/listen") {
    const notify = (method, params, id = request.id) =>
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", method, params: { ...params, _meta: { "io.modelcontextprotocol/subscriptionId": id } } })}\n`
      );
    // Other subscriptions can interleave before this subscription's acknowledgment.
    notify(
      "notifications/resources/updated",
      { uri: "fixture://unrelated" },
      -9999
    );
    notify("notifications/subscriptions/acknowledged", {
      notifications: request.params.notifications,
    });
    setTimeout(
      () =>
        notify("notifications/resources/updated", {
          uri: request.params.notifications.resourceSubscriptions[0],
        }),
      20
    );
    return;
  }
  if (request.method === "tools/list") {
    const result = {
      resultType: "complete",
      tools: [
        {
          name: "echo",
          description: "Modern stdio echo",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
        },
      ],
    };
    if (mode === "delayed-legacy") setTimeout(() => reply(result), 300);
    else reply(result);
    return;
  }
  if (request.method === "tools/call") {
    if (mode === "crash-call" && marker && !existsSync(marker)) {
      writeFileSync(marker, "crashed");
      process.exit(1);
    }
    return reply({
      resultType: "complete",
      content: [
        { type: "text", text: `stdio echo: ${request.params.arguments.text}` },
      ],
    });
  }
  fail(-32601, "Method unavailable");
});
