import { createServer } from "node:http";

/** Real, deterministic legacy Streamable HTTP peer shared by client and Electron tests. */
export async function startHttpMcpFixture({
  streaming = false,
  token,
  mode = "normal",
  redirectUrl = "/auth",
  era = "legacy",
  tools,
  capabilities,
  structuredContent,
  resources,
  resourceText = "resource fixture",
  resourceMode = "normal",
  resourceDelayMs = 200,
  onCall,
  onResourceRead,
} = {}) {
  const requests = [];
  let calls = 0;
  let resourceReads = 0;
  let resourceStarted;
  const readStarted = new Promise((resolve) => (resourceStarted = resolve));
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
    if (
      message.method === "server/discover" &&
      era === "legacy" &&
      mode === "legacy-json-error"
    ) {
      res.writeHead(400, { "content-type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32602, message: "Must initialize first" },
        })
      );
      return;
    }
    if (
      message.method === "server/discover" &&
      era !== "legacy" &&
      mode.startsWith("error-")
    ) {
      const code = Number(mode.slice(6));
      res.writeHead(400, { "content-type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code,
            message: "modern error",
            data: {
              supported: ["2099-01-01"],
              requested: "2026-07-28",
              requiredCapabilities: { elicitation: { form: {} } },
            },
          },
        })
      );
      return;
    }
    if (era === "modern" && message.method === "initialize") {
      res.writeHead(400, { "content-type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32601,
            message: "Modern server does not initialize",
          },
        })
      );
      return;
    }
    let result;
    if (message.method === "server/discover" && era !== "legacy")
      result = {
        resultType: "complete",
        supportedVersions: mode === "future" ? ["2099-01-01"] : ["2026-07-28"],
        capabilities: capabilities ?? { tools: {}, resources: {}, prompts: {} },
        ttlMs: 0,
        cacheScope: "private",
        _meta: {
          "io.modelcontextprotocol/serverInfo": {
            name: "modern-fixture",
            version: "1",
          },
        },
      };
    else if (message.method === "initialize")
      result = {
        protocolVersion: mode === "unsupported" ? "2099-01-01" : "2025-11-25",
        capabilities: capabilities ?? { tools: {} },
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
        tools: tools ?? [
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
      await onCall?.(message);
      if (mode === "tool-rpc-error") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32000, message: "Peer rejected this operation" },
          })
        );
        return;
      }
      if (mode === "malformed-content") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: { resultType: "complete", content: [123] },
          })
        );
        return;
      }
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
    } else if (message.method === "resources/list") {
      result = message.params?.cursor
        ? { resources: [{ uri: "fixture://two", name: "Second" }] }
        : {
            resources: resources ?? [{ uri: "fixture://one", name: "First" }],
            nextCursor: "second",
          };
    } else if (message.method === "resources/read") {
      const attempt = ++resourceReads;
      resourceStarted();
      await onResourceRead?.(message, attempt);
      if (
        resourceMode === "disconnect" ||
        (resourceMode === "once-disconnect" && attempt === 1)
      ) {
        req.socket.destroy();
        return;
      }
      if (resourceMode === "slow")
        await new Promise((resolve) => setTimeout(resolve, resourceDelayMs));
      result = {
        contents: [
          {
            uri: message.params.uri,
            text:
              typeof resourceText === "function"
                ? resourceText(attempt)
                : resourceText,
          },
        ],
      };
    } else if (message.method === "prompts/get") {
      result = {
        messages: [
          { role: "user", content: { type: "text", text: "prompt fixture" } },
        ],
      };
    } else {
      res.writeHead(400).end();
      return;
    }
    if (
      message.method === "resources/read" &&
      resourceMode === "form" &&
      era !== "legacy"
    ) {
      const answer = message.params.inputResponses?.name;
      result = answer
        ? {
            resultType: "complete",
            ...(answer.action !== "accept" ? { isError: true } : {}),
            contents: [
              {
                uri: message.params.uri,
                text:
                  "resource form " + (answer.content?.name ?? answer.action),
              },
            ],
          }
        : {
            resultType: "input_required",
            requestState: "resource-state",
            inputRequests: {
              name: {
                method: "elicitation/create",
                params: {
                  message: "Ordinary resource name",
                  requestedSchema: {
                    type: "object",
                    properties: { name: { type: "string" } },
                    required: ["name"],
                  },
                },
              },
            },
          };
    }
    if (era !== "legacy" && result.resultType === undefined)
      result.resultType = "complete";
    if (era !== "legacy" && message.method === "tools/call") {
      if (structuredContent !== undefined)
        result = { resultType: "complete", content: [], structuredContent };
      if (mode === "missing-result-type") delete result.resultType;
      if (mode === "unknown-result-type") result.resultType = "other";
      if (mode === "input-required")
        result = { resultType: "input_required", requestState: "opaque" };
    }
    const envelope = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
    if (streaming)
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(`event: message\ndata: ${envelope}\n\n`);
    else
      res.writeHead(200, { "content-type": "application/json" }).end(envelope);
  });
  // Windows listen(0) can allocate a WHATWG fetch-denied port (highest: 10080).
  // Allocate a usable fixture endpoint; a denied port fails before any HTTP request arrives.
  for (;;) {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    if (server.address().port > 10080) break;
    await new Promise((resolve) => server.close(resolve));
  }
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    requests,
    readStarted,
    calls: () => calls,
    listAttempts: () => listAttempts,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
