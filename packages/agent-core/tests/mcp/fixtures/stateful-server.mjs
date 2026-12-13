import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { listenSafePort } from "../../safe-listener.mjs";

function peer() {
  const sessions = new Set();
  return (request, send) => {
    const { id, method, params = {} } = request;
    const reply = (result) => send({ jsonrpc: "2.0", id, result });
    if (method === "server/discover")
      return send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "legacy" },
      });
    if (method === "initialize")
      return reply({
        protocolVersion: "2025-11-25",
        serverInfo: { name: "stateful", version: "1" },
        capabilities: { tools: {} },
      });
    if (method === "tools/list")
      return reply({
        tools: ["create_session", "use_session"].map((name) => ({
          name,
          inputSchema: {
            type: "object",
            properties: { session: { type: "string" } },
          },
        })),
      });
    if (method === "tools/call") {
      if (params.name === "create_session") {
        const session = randomUUID();
        sessions.add(session);
        return reply({ content: [{ type: "text", text: session }] });
      }
      return reply({
        isError: !sessions.has(params.arguments?.session),
        content: [
          {
            type: "text",
            text: sessions.has(params.arguments?.session)
              ? "session retained"
              : "unknown session",
          },
        ],
      });
    }
  };
}
export async function startStatefulHttp() {
  const peers = new Map();
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(405).end();
      return;
    }
    if (req.method === "DELETE") {
      peers.delete(req.headers["mcp-session-id"]);
      res.writeHead(200).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    if (request.method === "tools/call") calls.push(request);
    let session = req.headers["mcp-session-id"];
    if (request.method === "initialize") {
      session = randomUUID();
      peers.set(session, peer());
    }
    const handle = peers.get(session) ?? peer();
    if (request.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    handle(request, (message) => {
      res.writeHead(request.method === "server/discover" ? 400 : 200, {
        "content-type": "application/json",
        ...(session ? { "mcp-session-id": session } : {}),
      });
      res.end(JSON.stringify(message));
    });
  });
  const port = await listenSafePort(server);
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const handle = peer();
  createInterface({ input: process.stdin })
    .on("line", (line) =>
      handle(JSON.parse(line), (message) =>
        process.stdout.write(JSON.stringify(message) + "\n")
      )
    )
    .on("close", () => process.exit());
}
