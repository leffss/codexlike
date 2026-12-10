import { createServer } from "node:http";

/** Real, deterministic legacy Streamable HTTP peer shared by client and Electron tests. */
export async function startHttpMcpFixture({
  streaming = false,
  token,
  mode = "normal",
  redirectUrl = "/auth",
} = {}) {
  const requests = [];
  let calls = 0;
  let listAttempts = 0;
  const server = createServer(async (req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
    });
    if (mode === "redirect") {
      res.writeHead(307, { location: redirectUrl }).end();
      return;
    }
    if (mode === "reject") {
      res
        .writeHead(403)
        .end(
          `rejected ${req.headers.authorization ?? ""} ${req.headers["x-api-key"] ?? ""}`
        );
      return;
    }
    if (mode === "standalone-sse") {
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end("event: endpoint\ndata: /messages\n\n");
      return;
    }
    if (token && req.headers.authorization !== token) {
      res.writeHead(401).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    requests.at(-1).rpc = message;
    if (message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (message.method === "initialize")
      result = {
        protocolVersion: mode === "unsupported" ? "2099-01-01" : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "http-fixture", version: "1" },
      };
    else if (message.method === "tools/list") {
      listAttempts++;
      if (
        mode === "list-disconnect" ||
        (mode === "list-once" && listAttempts === 1)
      ) {
        req.socket.destroy();
        return;
      }
      result = {
        tools: [
          {
            name: "echo",
            description: "HTTP fixture echo",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
      };
    } else if (message.method === "tools/call") {
      calls++;
      if (mode === "disconnect") {
        req.socket.destroy();
        return;
      }
      if (mode === "tool-error")
        result = {
          isError: true,
          content: [
            { type: "text", text: `denied ${req.headers.authorization}` },
          ],
        };
      else
        result = {
          content: [
            {
              type: "text",
              text: `http echo: ${message.params.arguments.text}`,
            },
          ],
        };
    } else {
      res.writeHead(400).end();
      return;
    }
    const envelope = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
    if (streaming)
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(`event: message\ndata: ${envelope}\n\n`);
    else
      res.writeHead(200, { "content-type": "application/json" }).end(envelope);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    requests,
    calls: () => calls,
    listAttempts: () => listAttempts,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
