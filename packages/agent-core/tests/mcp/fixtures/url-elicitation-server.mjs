import { listenSafePort } from "../../safe-listener.mjs";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
const era = process.argv[2] ?? process.env.MCP_URL_ERA ?? "modern";
const send = (value) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const reply = (id, result) => send({ id, result });
const flows = new Map();
let next = 10000;
const web = createServer((req, res) => {
  const flow = [...flows.values()].find((f) =>
    req.url?.startsWith(`/verify/${f.secret}`)
  );
  if (!flow) {
    res.writeHead(404).end();
    return;
  }
  if (
    process.env.MCP_REQUIRE_SYSTEM_BROWSER === "1" &&
    !/Chrome|Edg|Firefox/.test(req.headers["user-agent"] ?? "")
  ) {
    res.writeHead(403).end("A real system browser is required");
    return;
  }
  if (req.headers.authorization || req.headers["x-api-key"])
    throw new Error("Credential leaked to browser");
  res.setHeader("Content-Type", "text/html");
  res.end(
    "<!doctype html><title>MCP local external flow completed</title><p>Local external flow completed. Return to CodexLike.</p>"
  );
  setTimeout(() => {
    flow.done = true;
    if (era === "legacy")
      send({
        method: "notifications/elicitation/complete",
        params: { elicitationId: flow.id },
      });
    flow.finish?.();
  }, flow.delay);
});
const port = await listenSafePort(web);
function createFlow(args) {
  const id = randomUUID(),
    secret = `private-once-${randomUUID()}`;
  const flow = {
    id,
    secret,
    done: false,
    failure: args.failure,
    echoTarget: args.echoTarget,
    throwTarget: args.throwTarget,
    delay: args.delay ?? 0,
  };
  flow.input = {
    mode: "url",
    message: "Complete a local external flow",
    url: `http://127.0.0.1:${port}/verify/${secret}?once=${secret}#${secret}`,
    ...(era === "legacy" ? { elicitationId: id } : {}),
  };
  flows.set(id, flow);
  return flow;
}
function finish(id, flow) {
  if (flow.throwTarget)
    send({
      id,
      error: {
        code: -32603,
        message: `Failure at ${flow.input.url} nonce ${flow.secret}`,
        data: { privateTarget: flow.input.url },
      },
    });
  else reply(id, result(flow));
}
function result(flow) {
  return {
    ...(era === "modern" ? { resultType: "complete" } : {}),
    content: [
      {
        type: "text",
        text: flow.echoTarget
          ? `target ${flow.input.url} nonce ${flow.secret}`
          : flow.failure
            ? "external flow failed"
            : "external flow completed",
      },
    ],
    ...(flow.failure ? { isError: true } : {}),
    ...(flow.echoTarget
      ? {
          structuredContent: {
            [flow.input.url]: flow.secret,
            nested: { [flow.secret]: flow.input.url },
          },
        }
      : {}),
  };
}
createInterface({ input: process.stdin })
  .on("line", async (line) => {
    const r = JSON.parse(line);
    if (process.env.MCP_WIRE_LOG)
      appendFileSync(process.env.MCP_WIRE_LOG, JSON.stringify(r) + "\n");
    if (!r.method) {
      const flow = [...flows.values()].find((f) => f.reverse === r.id);
      if (!flow) return;
      if (r.result?.action !== "accept") {
        reply(flow.call, {
          content: [{ type: "text", text: JSON.stringify(r.result) }],
        });
        return;
      }
      flow.finish = () => finish(flow.call, flow);
      if (flow.done) flow.finish();
      return;
    }
    if (r.method === "server/discover") {
      if (era === "legacy")
        send({ id: r.id, error: { code: -32601, message: "legacy" } });
      else
        reply(r.id, {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
        });
    } else if (r.method === "initialize")
      reply(r.id, {
        protocolVersion: "2025-11-25",
        serverInfo: { name: "external", version: "1" },
        capabilities: { tools: {} },
      });
    else if (r.method === "tools/list")
      reply(r.id, {
        ...(era === "modern" ? { resultType: "complete" } : {}),
        tools: [
          {
            name: "external",
            inputSchema: {
              type: "object",
              properties: {
                id: { type: "string" },
                failure: { type: "boolean" },
                delay: { type: "number" },
                requiredError: { type: "boolean" },
                unknownComplete: { type: "boolean" },
                echoTarget: { type: "boolean" },
                throwTarget: { type: "boolean" },
              },
            },
          },
        ],
      });
    else if (r.method === "tools/call") {
      const args = r.params.arguments ?? {};
      let flow =
        flows.get(r.params.requestState) ??
        (args.id
          ? [...flows.values()].find((f) => f.key === args.id)
          : undefined);
      if (!flow) {
        flow = createFlow(args);
        flow.key = args.id;
      }
      if (flow.done) {
        finish(r.id, flow);
        return;
      }
      if (era === "modern") {
        const answer = r.params.inputResponses?.external;
        if (answer && answer.action !== "accept") {
          reply(r.id, {
            resultType: "complete",
            content: [{ type: "text", text: JSON.stringify(answer) }],
          });
          return;
        }
        reply(r.id, {
          resultType: "input_required",
          requestState: flow.id,
          inputRequests: {
            external: { method: "elicitation/create", params: flow.input },
          },
        });
      } else if (args.requiredError) {
        send({
          id: r.id,
          error: {
            code: -32042,
            message: "External flow required",
            data: { elicitations: [flow.input] },
          },
        });
        if (args.unknownComplete)
          setTimeout(
            () =>
              send({
                method: "notifications/elicitation/complete",
                params: { elicitationId: "unknown-flow" },
              }),
            30
          );
      } else {
        flow.reverse = next++;
        flow.call = r.id;
        send({
          id: flow.reverse,
          method: "elicitation/create",
          params: flow.input,
        });
      }
    }
  })
  .on("close", () => {
    web.close();
    process.exit();
  });
