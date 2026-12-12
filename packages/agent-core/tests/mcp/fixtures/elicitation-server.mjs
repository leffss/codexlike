import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const era = process.argv[2] ?? process.env.MCP_FORM_ERA;
const reply = (id, result) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const schema = JSON.parse(
  process.env.MCP_FORM_SCHEMA ??
    '{"type":"object","properties":{"name":{"type":"string","minLength":2}},"required":["name"]}'
);
const input = process.env.MCP_URL_TARGET
  ? {
      mode: "url",
      url: process.env.MCP_URL_TARGET,
      elicitationId: "external-flow",
      message: process.env.MCP_URL_MESSAGE ?? "Complete external flow",
    }
  : {
      message: process.env.MCP_FORM_MESSAGE ?? "Your name",
      requestedSchema: schema,
    };
let call;
createInterface({ input: process.stdin })
  .on("line", async (line) => {
    const r = JSON.parse(line);
    if (process.env.MCP_WIRE_LOG)
      appendFileSync(process.env.MCP_WIRE_LOG, JSON.stringify(r) + "\n");
    if (!r.method) {
      reply(call, {
        content: [{ type: "text", text: JSON.stringify(r.result ?? r.error) }],
        ...(r.error ? { isError: true } : {}),
      });
      return;
    }
    if (r.method === "server/discover") {
      if (era === "legacy")
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: r.id,
            error: { code: -32601, message: "legacy" },
          }) + "\n"
        );
      else
        reply(r.id, {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
        });
    } else if (r.method === "initialize")
      reply(r.id, {
        protocolVersion: "2025-11-25",
        serverInfo: { name: "forms", version: "1" },
        capabilities: { tools: {} },
      });
    else if (r.method === "tools/list")
      reply(r.id, {
        ...(era === "modern" ? { resultType: "complete" } : {}),
        tools: [{ name: "form", inputSchema: { type: "object" } }],
      });
    else if (r.method === "tools/call") {
      await new Promise((resolve) =>
        setTimeout(resolve, Number(process.env.MCP_STEP_DELAY ?? 0))
      );
      if (process.env.MCP_CONTINUATION_CHAIN && r.params.inputResponses?.name) {
        reply(r.id, {
          resultType: "input_required",
          inputRequests: {
            next: {
              method: "elicitation/create",
              params: { message: "Next name", requestedSchema: schema },
            },
          },
        });
        return;
      }
      if (process.env.MCP_CONTINUATION_CHAIN && r.params.inputResponses?.next) {
        reply(r.id, {
          resultType: "complete",
          content: [{ type: "text", text: JSON.stringify(r.params) }],
        });
        return;
      }
      if (era === "modern")
        reply(
          r.id,
          r.params.inputResponses
            ? {
                resultType: "complete",
                content: [
                  {
                    type: "text",
                    text: JSON.stringify(r.params.inputResponses.name),
                  },
                ],
              }
            : {
                resultType: "input_required",
                requestState: "opaque",
                inputRequests: {
                  name: {
                    method: "elicitation/create",
                    params: {
                      ...input,
                    },
                  },
                },
              }
        );
      else {
        call = r.id;
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 999,
            method: "elicitation/create",
            params: {
              ...input,
            },
          }) + "\n"
        );
      }
    }
  })
  .on("close", () => process.exit());
