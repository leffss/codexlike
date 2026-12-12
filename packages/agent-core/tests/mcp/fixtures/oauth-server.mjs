import { listenSafePort } from "../../safe-listener.mjs";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
export async function startOAuthFixture(options = {}) {
  let base;
  const externalNonce = `private-once-${randomBytes(12).toString("hex")}`;
  let externalDone = false;
  const externalInput = () => ({
    mode: "url",
    message: "Complete the external account flow",
    url: `${base}/external/${externalNonce}?once=${externalNonce}#${externalNonce}`,
  });
  let issuerSuffix = "";
  let mode = options.mode ?? "success";
  const requests = [],
    codes = new Map(),
    clients = new Map(),
    tokens = new Set(),
    refreshTokens = new Set();
  const listeners = new Set();
  const capabilities = {
    tools: {},
    ...(options.resources || options.subscribe
      ? {
          resources: options.subscribe
            ? { subscribe: true, listChanged: true }
            : {},
        }
      : {}),
    ...(options.completion ? { completions: {} } : {}),
  };
  let callGate;
  let issued = 0,
    resourceReads = 0,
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
      if (
        options.rejectAll ||
        !tokens.has(req.headers.authorization?.slice(7))
      ) {
        res.writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="${base}/protected", scope="fixture.read"`,
        });
        return json({ error: "login" });
      }
      if (
        options.subscribe &&
        (req.method === "GET" || rpc.method === "subscriptions/listen")
      ) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        const listener = {
          res,
          ...(rpc.method === "subscriptions/listen"
            ? { id: rpc.id, filter: rpc.params.notifications }
            : {}),
        };
        listeners.add(listener);
        res.on("close", () => listeners.delete(listener));
        if (listener.id !== undefined)
          res.write(
            `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { _meta: { "io.modelcontextprotocol/subscriptionId": listener.id }, notifications: listener.filter } })}\n\n`
          );
        return;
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
      const result = (value) => {
        if (options.era === "legacy") {
          const { resultType: _resultType, ...legacy } = value;
          value = legacy;
        }
        json({ jsonrpc: "2.0", id: rpc.id, result: value });
      };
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
          capabilities,
        });
      }
      if (rpc.method === "initialize")
        return result({
          protocolVersion: "2025-11-25",
          capabilities,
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
            ...(options.extraTools ?? []),
          ],
        });
      if (["resources/subscribe", "resources/unsubscribe"].includes(rpc.method))
        return result({ resultType: "complete" });
      if (rpc.method === "completion/complete")
        return result({
          resultType: "complete",
          completion: await options.completion(req.headers.authorization),
        });
      if (rpc.method === "resources/list")
        return result({
          resultType: "complete",
          resources: [
            {
              uri: "fixture://account",
              name: "Account resource",
              mimeType: "text/plain",
            },
          ],
        });
      if (rpc.method === "resources/read") {
        resourceReads++;
        await options.onResourceRead?.(resourceReads);
        if (options.failFirstRead && resourceReads === 1) {
          req.socket.destroy();
          return;
        }
        return result({
          resultType: "complete",
          contents: [
            {
              uri: rpc.params.uri,
              mimeType: "text/plain",
              text: `resource-account-${req.headers.authorization.slice(7).split("-")[1]}`,
            },
          ],
        });
      }
      if (rpc.method === "tools/call") {
        calls++;
        await callGate;
        if (options.inputAfterAuth && rpc.params?.requestState === undefined)
          return result({
            resultType: "input_required",
            requestState: "account-bound-state",
            inputRequests: {
              ...(["form", "mixed"].includes(options.inputAfterAuth)
                ? {
                    choice: {
                      method: "elicitation/create",
                      params: {
                        message: "Choose an ordinary account value",
                        requestedSchema: {
                          type: "object",
                          properties: { value: { type: "string" } },
                          required: ["value"],
                        },
                      },
                    },
                  }
                : {}),
              ...(options.inputAfterAuth === "mixed"
                ? {
                    external: {
                      method: "elicitation/create",
                      params: externalInput(),
                    },
                  }
                : {}),
            },
          });
        if (options.inputAfterAuth === "mixed" && !externalDone)
          return result({
            resultType: "input_required",
            requestState: "account-bound-state",
            inputRequests: {
              external: {
                method: "elicitation/create",
                params: externalInput(),
              },
            },
          });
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
    if (url.pathname === `/external/${externalNonce}`) {
      externalDone = true;
      res.setHeader("content-type", "text/html");
      res.end(
        "<!doctype html><title>Mixed MCP external flow completed</title><p>Return to the application.</p>"
      );
      return;
    }
    if (
      url.pathname === "/protected" ||
      url.pathname.includes("oauth-protected-resource")
    ) {
      const document = {
        resource: base + "/mcp",
        authorization_servers: [
          mode === "changed-issuer" ? base + "/changed" : base + issuerSuffix,
        ],
      };
      await options.beforeResourceMetadata?.();
      return json(document);
    }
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
        issuer:
          mode === "issuer-mismatch" ? base + "/wrong" : base + issuerSuffix,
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
          mode === "wrong-iss" ? base + "/other" : base + issuerSuffix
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
      const params = new URLSearchParams(body);
      if (options.refresh && params.get("grant_type") === "refresh_token") {
        await options.beforeRefresh?.();
        if (
          mode === "revoked" ||
          !refreshTokens.has(params.get("refresh_token"))
        ) {
          res.statusCode = 400;
          return json({ error: "invalid_grant" });
        }
        refreshTokens.delete(params.get("refresh_token"));
        const token = `oauth-${++issued}`;
        refreshTokens.add(`refresh-${issued}`);
        tokens.add(token);
        return json({
          access_token: token,
          refresh_token: `refresh-${issued}`,
          token_type: "Bearer",
          expires_in: options.expiresIn ?? 300,
        });
      }
      await options.beforeExchange?.();
      const code = codes.get(params.get("code"));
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
      refreshTokens.add(`refresh-${issued}`);
      tokens.add(token);
      codes.delete(params.get("code"));
      return json({
        access_token: token,
        ...(options.refresh ? { refresh_token: `refresh-${issued}` } : {}),
        token_type: "Bearer",
        expires_in: options.expiresIn ?? 300,
      });
    }
    res.statusCode = 404;
    json({});
  });
  const port = await listenSafePort(server);
  base = `http://127.0.0.1:${port}`;
  return {
    url: base + "/mcp",
    get issuer() {
      return base + issuerSuffix;
    },
    setIssuer: (suffix) => {
      issuerSuffix = suffix;
    },
    requests,
    clients,
    tokens,
    calls: () => calls,
    resourceReads: () => resourceReads,
    listeners: () => listeners.size,
    updated: (uri) => {
      for (const listener of listeners) {
        if (
          listener.filter &&
          !listener.filter.resourceSubscriptions?.includes(uri)
        )
          continue;
        listener.res.write(
          `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri, ...(listener.id !== undefined ? { _meta: { "io.modelcontextprotocol/subscriptionId": listener.id } } : {}) } })}\n\n`
        );
      }
    },
    issued: () => issued,
    setMode: (value) => {
      mode = value;
    },
    holdCalls: () => {
      let release;
      callGate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        release();
        callGate = undefined;
      };
    },
    enableRefresh: () => {
      options.refresh = true;
    },
    expire: () => tokens.clear(),
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
