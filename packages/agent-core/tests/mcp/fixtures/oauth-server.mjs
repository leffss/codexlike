import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
export async function startOAuthFixture(options = {}) {
  let base;
  let mode = options.mode ?? "success";
  const requests = [],
    codes = new Map(),
    clients = new Map(),
    tokens = new Set();
  let issued = 0,
    calls = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, base);
    let body = "";
    for await (const chunk of req) body += chunk;
    const entry = { path: url.pathname, headers: req.headers, body };
    requests.push(entry);
    res.setHeader("content-type", "application/json");
    const json = (value) => res.end(JSON.stringify(value));
    if (url.pathname === "/mcp") {
      const rpc = JSON.parse(body || "{}");
      entry.rpc = rpc;
      if (!tokens.has(req.headers.authorization?.slice(7))) {
        res.writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="${base}/protected", scope="fixture.read"`,
        });
        return json({ error: "login" });
      }
      if (
        mode === "step-up" &&
        req.headers.authorization === "Bearer oauth-1" &&
        rpc.method === "tools/call"
      ) {
        res.writeHead(403, {
          "www-authenticate": `Bearer error="insufficient_scope", resource_metadata="${base}/protected", scope="fixture.write"`,
        });
        return json({ error: "scope" });
      }
      const result = (value) =>
        json({ jsonrpc: "2.0", id: rpc.id, result: value });
      if (rpc.method === "server/discover") {
        if (options.era === "legacy") {
          res.statusCode = 400;
          return json({
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32601, message: "legacy" },
          });
        }
        return result({
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
        });
      }
      if (rpc.method === "initialize")
        return result({
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "oauth-fixture", version: "1" },
        });
      if (rpc.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (rpc.method === "tools/list")
        return result({
          resultType: "complete",
          tools: [
            {
              name: "account",
              description: options.echoToken
                ? `Read signed-in account ${req.headers.authorization.slice(7)}`
                : "Read signed-in account",
              inputSchema: { type: "object" },
            },
          ],
        });
      if (rpc.method === "tools/call") {
        calls++;
        return result({
          resultType: "complete",
          content: [
            {
              type: "text",
              text: `account-${options.echoToken ? req.headers.authorization.slice(7) : req.headers.authorization.slice(7).split("-")[1]}`,
            },
          ],
        });
      }
      res.statusCode = 405;
      return res.end();
    }
    if (
      url.pathname === "/protected" ||
      url.pathname.includes("oauth-protected-resource")
    )
      return json({
        resource: base + "/mcp",
        authorization_servers: [
          mode === "changed-issuer" ? base + "/changed" : base,
        ],
      });
    if (
      url.pathname.includes("oauth-authorization-server") &&
      options.discovery === "oidc"
    ) {
      res.statusCode = 404;
      return json({});
    }
    if (
      url.pathname.includes("oauth-authorization-server") ||
      url.pathname.includes("openid-configuration")
    )
      return json({
        issuer: mode === "issuer-mismatch" ? base + "/wrong" : base,
        authorization_endpoint: base + "/authorize",
        client_id_metadata_document_supported: options.cimd === true,
        token_endpoint: base + "/token",
        ...(mode === "pre-registration"
          ? {}
          : { registration_endpoint: base + "/register" }),
        response_types_supported: ["code"],
        code_challenge_methods_supported:
          mode === "no-pkce" ? ["plain"] : ["S256"],
        authorization_response_iss_parameter_supported:
          mode === "invalid-iss-flag" ? "true" : true,
        ...(options.discovery === "oidc"
          ? {
              jwks_uri: base + "/keys",
              subject_types_supported: ["public"],
              id_token_signing_alg_values_supported: ["RS256"],
            }
          : {}),
      });
    if (url.pathname === "/register") {
      const config = JSON.parse(body);
      const id = "registered-" + clients.size;
      clients.set(id, config);
      return json({ ...config, client_id: id });
    }
    if (url.pathname === "/authorize") {
      entry.scope = url.searchParams.get("scope");
      const callback = new URL(url.searchParams.get("redirect_uri"));
      callback.searchParams.set(
        "state",
        mode === "wrong-state" ? "wrong" : url.searchParams.get("state")
      );
      if (mode !== "missing-iss")
        callback.searchParams.set(
          "iss",
          mode === "wrong-iss" ? base + "/other" : base
        );
      if (mode === "deny") callback.searchParams.set("error", "access_denied");
      else {
        const code = randomBytes(12).toString("hex");
        codes.set(code, {
          challenge: url.searchParams.get("code_challenge"),
          redirect: url.searchParams.get("redirect_uri"),
        });
        callback.searchParams.set("code", code);
      }
      res.writeHead(302, { location: callback.href });
      return res.end();
    }
    if (url.pathname === "/token") {
      const params = new URLSearchParams(body),
        code = codes.get(params.get("code"));
      if (
        !code ||
        code.challenge !==
          createHash("sha256")
            .update(params.get("code_verifier") ?? "")
            .digest("base64url") ||
        code.redirect !== params.get("redirect_uri") ||
        params.get("resource") !== base + "/mcp"
      ) {
        res.statusCode = 400;
        return json({ error: "invalid_grant" });
      }
      const token = `oauth-${++issued}`;
      tokens.add(token);
      codes.delete(params.get("code"));
      return json({
        access_token: token,
        refresh_token: `refresh-${issued}`,
        token_type: "Bearer",
        expires_in: 300,
      });
    }
    res.statusCode = 404;
    json({});
  });
  for (;;) {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    if (server.address().port > 10080) break;
    await new Promise((resolve) => server.close(resolve));
  }
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    url: base + "/mcp",
    issuer: base,
    requests,
    clients,
    tokens,
    calls: () => calls,
    issued: () => issued,
    setMode: (value) => {
      mode = value;
    },
    expire: () => tokens.clear(),
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
