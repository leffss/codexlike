import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import {
  discoverOAuthProtectedResourceMetadata,
  discoverAuthorizationServerMetadata,
  extractWWWAuthenticateParams,
  startAuthorization,
  exchangeAuthorization,
  registerClient,
  refreshAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  OAuthTokensSchema,
  OAuthClientInformationSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { McpServerConfig } from "./types";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { McpRequestNotSentError, type McpOperationOptions } from "./connection";
class OAuthLoginError extends McpRequestNotSentError {}
// WHATWG fetch / Chromium restricted ports. Native browser callbacks must be reachable.
const BROWSER_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  10080,
]);

export interface McpOAuthClient {
  issuer: string;
  clientId?: string;
  clientSecret?: string;
  /** An actually hosted HTTPS client metadata document, never an invented app identity. */
  metadataUrl?: string;
  /** Optional fixed native redirect URI for pre-registration / hosted metadata documents. */
  redirectUri?: string;
}
interface Identity {
  issuer: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  clientConfig?: McpOAuthClient;
  resourceMetadataUrl?: string;
  grantedScope?: string;
  obtainedAt?: number;
  loggedOut?: boolean;
  authorized?: boolean;
  configurationHash?: string;
  issuers?: string[];
}
export interface McpOAuthStorage {
  read(key: string): Promise<unknown>;
  /** Recheck ownership immediately before atomic replacement, after async encryption. */
  write(key: string, value: unknown, assertCurrent?: () => void): Promise<void>;
}
/** Host-side OAuth coordinator. No returned view contains client secrets or tokens. */
export function createMcpOAuth(options: {
  storage: McpOAuthStorage;
  openBrowser(url: string): Promise<void>;
  /** Explicit local fixture policy. Production OAuth endpoints always require HTTPS. */
  allowLoopbackHttp?: boolean;
}) {
  const generations = new Map<string, number>();
  const operationGenerations = new WeakMap<object, Map<string, number>>();
  const pending = new Map<string, Set<AbortController>>();
  const blocked = new Set<string>();
  const refreshing = new Map<
    string,
    { token: string; result: Promise<string | undefined> }
  >();
  const secrets = new Set<string>();
  const authorizationListeners = new Set<
    (scope: string, config: McpServerConfig) => void
  >();
  const identityListeners = new Set<
    (
      scope: string,
      config: McpServerConfig,
      continuationOwner?: McpOperationOptions["owner"]
    ) => void
  >();
  function remember(identity: Identity) {
    for (const value of [
      identity.client?.client_secret,
      identity.clientConfig?.clientSecret,
      identity.tokens?.access_token,
      identity.tokens?.refresh_token,
    ])
      if (value) secrets.add(value);
  }
  function redact<T>(value: T): T {
    if (typeof value === "string") {
      let result: string = value;
      for (const secret of [...secrets].sort((a, b) => b.length - a.length))
        result = result.split(secret).join("[已隐藏]");
      return result as T;
    }
    if (Array.isArray(value)) return value.map((item) => redact(item)) as T;
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, redact(item)])
      ) as T;
    return value;
  }
  const keyFor = (scope: string, config: McpServerConfig, issuer?: string) =>
    createHash("sha256")
      .update(JSON.stringify([scope, config.id, config.url, issuer ?? null]))
      .digest("hex");
  // Bind restore to authentication material, never presentation or capability preferences.
  function configurationHash(config: McpServerConfig) {
    const headers = Object.entries(config.headers ?? {})
      .map(([name, value]): [string, string] => [name.toLowerCase(), value])
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return createHash("sha256")
      .update(JSON.stringify([config.url, config.authMode, headers]))
      .digest("hex");
  }
  function endpoint(value: string | URL): URL {
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      url.hash ||
      (url.protocol !== "https:" &&
        !(
          options.allowLoopbackHttp &&
          url.protocol === "http:" &&
          ["127.0.0.1", "[::1]"].includes(url.hostname)
        ))
    )
      throw new OAuthLoginError(
        "OAuth 端点必须使用 HTTPS，不能包含用户信息或片段"
      );
    return url;
  }
  async function read(key: string): Promise<Identity | undefined> {
    let value: unknown;
    try {
      value = await options.storage.read(key);
    } catch {
      throw new OAuthLoginError("OAuth 加密凭据存储不可用或损坏；原凭据已保留");
    }
    if (value === undefined) return undefined;
    if (
      !value ||
      typeof value !== "object" ||
      typeof (value as Identity).issuer !== "string"
    )
      throw new OAuthLoginError("OAuth 凭据存储损坏");
    const identity = value as Identity;
    if (
      identity.issuers !== undefined &&
      (!Array.isArray(identity.issuers) ||
        identity.issuers.some((issuer) => typeof issuer !== "string"))
    )
      throw new OAuthLoginError("OAuth 凭据存储损坏");
    if (
      (identity.tokens &&
        (!OAuthTokensSchema.safeParse(identity.tokens).success ||
          identity.tokens.issuer !== identity.issuer)) ||
      (identity.client &&
        (!OAuthClientInformationSchema.safeParse(identity.client).success ||
          identity.client.issuer !== identity.issuer)) ||
      (identity.clientConfig &&
        identity.clientConfig.issuer !== identity.issuer)
    )
      throw new OAuthLoginError("OAuth 凭据身份不匹配或数据损坏");
    remember(value as Identity);
    return value as Identity;
  }
  async function persist(
    key: string,
    value: unknown,
    assertCurrent?: () => void
  ) {
    try {
      assertCurrent?.();
      await options.storage.write(key, value, assertCurrent);
    } catch {
      assertCurrent?.();
      throw new OAuthLoginError("OAuth 加密凭据保存失败；原凭据已保留");
    }
  }
  function invalidate(scope: string, config: McpServerConfig) {
    const key = keyFor(scope, config);
    generations.set(key, (generations.get(key) ?? 0) + 1);
    for (const controller of pending.get(key) ?? [])
      controller.abort(new OAuthLoginError("OAuth 登录已取消或配置已变化"));
    refreshing.delete(key);
    blocked.add(key);
  }
  /** Explicit account replacement propagates to manager leases/listeners; config invalidation stays one-way. */
  function replaceIdentity(
    scope: string,
    config: McpServerConfig,
    continuationOwner?: McpOperationOptions["owner"]
  ) {
    invalidate(scope, config);
    for (const listener of identityListeners)
      listener(scope, config, continuationOwner);
  }
  async function waitFor<T>(
    result: Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!signal) return result;
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void result
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }
  async function authorization(
    scope: string,
    config: McpServerConfig,
    signal?: AbortSignal,
    challengedToken?: string
  ) {
    const key = keyFor(scope, config);
    if (blocked.has(key)) return undefined;
    const generation = generations.get(key) ?? 0;
    const selection = await read(key);
    if (
      selection?.authorized !== true ||
      selection.loggedOut ||
      selection.configurationHash !== configurationHash(config)
    )
      return undefined;
    const identity = await read(keyFor(scope, config, selection.issuer));
    if (!identity?.tokens?.access_token) return undefined;
    const guard = () => {
      signal?.throwIfAborted();
      if ((generations.get(key) ?? 0) !== generation || blocked.has(key))
        throw new OAuthLoginError("OAuth 账号已变化，请重新发起操作");
    };
    const discoveryFetch: typeof fetch = async (input, init) => {
      const url = endpoint(
        input instanceof Request ? input.url : String(input)
      );
      const response = await fetch(url, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.any([
          ...(signal ? [signal] : []),
          AbortSignal.timeout(15000),
        ]),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new OAuthLoginError("OAuth 端点重定向已拒绝");
      }
      return response;
    };
    try {
      const resource = await discoverOAuthProtectedResourceMetadata(
        config.url!,
        { resourceMetadataUrl: identity.resourceMetadataUrl },
        discoveryFetch
      );
      guard();
      if (
        !checkResourceAllowed({
          requestedResource: config.url!,
          configuredResource: endpoint(resource.resource),
        }) ||
        !resource.authorization_servers?.includes(identity.issuer)
      ) {
        invalidate(scope, config);
        return undefined;
      }
      const metadata = await discoverAuthorizationServerMetadata(
        identity.issuer,
        { fetchFn: discoveryFetch }
      );
      guard();
      if (!metadata || metadata.issuer !== identity.issuer) {
        invalidate(scope, config);
        return undefined;
      }
      guard();
      const token = `Bearer ${identity.tokens.access_token}`;
      const expired =
        identity.tokens.expires_in !== undefined &&
        (!identity.obtainedAt ||
          Date.now() >=
            identity.obtainedAt + identity.tokens.expires_in * 1000 - 30000);
      if (!expired && (!challengedToken || challengedToken !== token))
        return token;
      if (!identity.tokens.refresh_token || !identity.client) return undefined;
      const existing = refreshing.get(key);
      if (existing?.token === token)
        return await waitFor(existing.result, signal);
      const refreshController = new AbortController();
      const active = pending.get(key) ?? new Set<AbortController>();
      active.add(refreshController);
      pending.set(key, active);
      const refreshGuard = () => {
        refreshController.signal.throwIfAborted();
        if ((generations.get(key) ?? 0) !== generation || blocked.has(key))
          throw new OAuthLoginError("OAuth 账号已变化，请重新发起操作");
      };
      const refresh = (async () => {
        try {
          const tokens = await refreshAuthorization(identity.issuer, {
            metadata,
            clientInformation: identity.client!,
            refreshToken: identity.tokens!.refresh_token!,
            resource: resource.resource,
            fetchFn: async (input, init) => {
              refreshGuard();
              const response = await fetch(
                endpoint(input instanceof Request ? input.url : String(input)),
                {
                  ...init,
                  redirect: "manual",
                  signal: AbortSignal.any([
                    refreshController.signal,
                    AbortSignal.timeout(15000),
                  ]),
                }
              );
              if (response.status >= 300 && response.status < 400) {
                await response.body?.cancel();
                throw new OAuthLoginError("OAuth 端点重定向已拒绝");
              }
              return response;
            },
          });
          if (tokens.token_type.toLowerCase() !== "bearer")
            throw new Error("token type");
          const next = {
            ...identity,
            tokens: {
              ...tokens,
              issuer: identity.issuer,
              refresh_token:
                tokens.refresh_token ?? identity.tokens!.refresh_token,
            },
            obtainedAt: Date.now(),
            grantedScope: tokens.scope ?? identity.grantedScope,
          };
          remember(next);
          refreshGuard();
          await persist(
            keyFor(scope, config, identity.issuer),
            next,
            refreshGuard
          );
          refreshGuard();
          return `Bearer ${tokens.access_token}`;
        } catch {
          refreshGuard();
          // A failed refresh is never an invitation to open a browser during startup.
          blocked.add(key);
          throw new OAuthLoginError(
            "OAuth 需要登录；刷新失败或授权已撤销，请重新授权"
          );
        } finally {
          active.delete(refreshController);
          if (!active.size) pending.delete(key);
        }
      })();
      refreshing.set(key, { token, result: refresh });
      return await waitFor(refresh, signal);
    } catch {
      signal?.throwIfAborted();
      if (challengedToken)
        throw new OAuthLoginError("OAuth 需要登录；请重新授权");
      return undefined;
    }
  }
  async function login(
    scope: string,
    config: McpServerConfig,
    operation: Partial<McpOperationOptions> = {},
    challenge?: Response
  ): Promise<void> {
    if (config.type !== "http" || config.authMode !== "oauth" || !config.url)
      throw new OAuthLoginError("此服务器未启用 OAuth");
    if (
      Object.keys(config.headers ?? {}).some(
        (key) => key.toLowerCase() === "authorization"
      )
    )
      throw new OAuthLoginError("静态 Authorization 与 OAuth 模式互斥");
    const key = keyFor(scope, config);
    // One pending browser flow per identity; unrelated scope/server operations remain independent.
    if (pending.get(key)?.size)
      throw new OAuthLoginError(
        "OAuth 登录已在等待中；请完成或取消原登录后重试"
      );
    if (!operation.owner) replaceIdentity(scope, config);
    const generation = generations.get(key) ?? 0;
    const controller = new AbortController();
    const abort = () => controller.abort(operation.signal?.reason);
    operation.signal?.addEventListener("abort", abort, { once: true });
    if (operation.signal?.aborted) abort();
    const active = pending.get(key) ?? new Set<AbortController>();
    pending.set(key, active);
    active.add(controller);
    const guard = () => {
      controller.signal.throwIfAborted();
      if ((generations.get(key) ?? 0) !== generation)
        throw new OAuthLoginError("OAuth 配置已变化，请重新登录");
    };
    // SDK helpers receive an independent fetch: no MCP static headers, even on the same origin.
    const authFetch: typeof fetch = async (input, init) => {
      guard();
      const url = endpoint(
        input instanceof Request ? input.url : String(input)
      );
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(15000),
        ]),
        redirect: "manual",
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new OAuthLoginError("OAuth 端点重定向已拒绝");
      }
      guard();
      return response;
    };
    let closeCallback: (() => void) | undefined;
    let resume: (() => void) | undefined;
    try {
      guard();
      if (!challenge) {
        const headers = new Headers(config.headers);
        headers.set("content-type", "application/json");
        headers.set("accept", "application/json, text/event-stream");
        headers.set("MCP-Protocol-Version", "2026-07-28");
        headers.set("Mcp-Method", "server/discover");
        const probe = await fetch(config.url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: -1,
            method: "server/discover",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }),
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15000),
          ]),
          redirect: "manual",
        });
        await probe.body?.cancel();
        if (probe.status >= 300 && probe.status < 400)
          throw new OAuthLoginError("OAuth MCP 端点重定向已拒绝");
        if (probe.status === 401 || probe.status === 403) challenge = probe;
      }
      const challengeInfo = challenge
        ? extractWWWAuthenticateParams(challenge)
        : {};
      if (challengeInfo.resourceMetadataUrl)
        endpoint(challengeInfo.resourceMetadataUrl);
      const resource = await discoverOAuthProtectedResourceMetadata(
        config.url,
        { resourceMetadataUrl: challengeInfo.resourceMetadataUrl },
        authFetch
      );
      if (!resource.authorization_servers?.length)
        throw new OAuthLoginError("OAuth 资源元数据缺少 authorization_servers");
      // A resource indicator must identify this configured resource, never another host/path.
      if (
        !checkResourceAllowed({
          requestedResource: config.url,
          configuredResource: endpoint(resource.resource),
        })
      )
        throw new OAuthLoginError("OAuth 资源地址与 MCP 服务器不匹配");
      const selection = await read(key);
      if (
        selection?.clientConfig &&
        !resource.authorization_servers.includes(selection.clientConfig.issuer)
      )
        throw new OAuthLoginError(
          "OAuth 预注册 issuer 与服务器声明不匹配，请重新配置客户端"
        );
      const issuer = resource.authorization_servers.includes(
        selection?.clientConfig?.issuer ?? selection?.issuer ?? ""
      )
        ? (selection!.clientConfig?.issuer ?? selection!.issuer)
        : resource.authorization_servers[0]!;
      endpoint(issuer);
      if (new URL(issuer).search)
        throw new OAuthLoginError("OAuth issuer 不能包含查询参数");
      const stored = await read(keyFor(scope, config, issuer));
      const clientIdentity = (client?: McpOAuthClient) =>
        JSON.stringify([
          client?.issuer,
          client?.clientId,
          client?.clientSecret,
          client?.metadataUrl,
          client?.redirectUri,
        ]);
      const sameClient =
        clientIdentity(stored?.clientConfig) ===
        clientIdentity(selection?.clientConfig);
      const prior = {
        ...(sameClient ? stored : { issuer }),
        ...(selection?.issuer === issuer ? selection : {}),
      };
      const requestedScope =
        [
          ...new Set(
            [
              ...(prior.issuer === issuer
                ? (prior.grantedScope ?? prior.tokens?.scope ?? "").split(/\s+/)
                : []),
              ...(
                challengeInfo.scope ??
                resource.scopes_supported?.join(" ") ??
                ""
              ).split(/\s+/),
            ].filter(Boolean)
          ),
        ].join(" ") || undefined;
      let responseIssuerRequired = false;
      const metadata = await discoverAuthorizationServerMetadata(issuer, {
        fetchFn: async (input, init) => {
          const response = await authFetch(input, init);
          if (response.ok) {
            // OIDC's SDK schema strips unknown extensions; enforce issuer and retain RFC 9207
            // directly from the actual discovery document before either schema can discard it.
            const document = (await response.clone().json()) as Record<
              string,
              unknown
            >;
            if (document.issuer !== issuer)
              throw new OAuthLoginError(
                "OAuth 授权方 issuer 与发现地址不完全匹配"
              );
            if (
              document.authorization_response_iss_parameter_supported !==
                undefined &&
              typeof document.authorization_response_iss_parameter_supported !==
                "boolean"
            )
              throw new OAuthLoginError("OAuth issuer 响应能力声明无效");
            responseIssuerRequired =
              document.authorization_response_iss_parameter_supported === true;
          }
          return response;
        },
      });
      if (!metadata || metadata.issuer !== issuer)
        throw new OAuthLoginError("OAuth 授权方 issuer 与发现地址不完全匹配");
      if (!metadata.code_challenge_methods_supported?.includes("S256"))
        throw new OAuthLoginError("OAuth 授权方必须声明 PKCE S256 支持");
      if (!metadata.authorization_endpoint || !metadata.token_endpoint)
        throw new OAuthLoginError(
          "OAuth 元数据缺少 authorization_endpoint 或 token_endpoint"
        );
      endpoint(metadata.authorization_endpoint);
      endpoint(metadata.token_endpoint);
      if (metadata.registration_endpoint)
        endpoint(metadata.registration_endpoint);
      const state = randomBytes(32).toString("base64url");
      const configuredRedirect =
        prior?.clientConfig?.issuer === issuer && prior.clientConfig.redirectUri
          ? new URL(prior.clientConfig.redirectUri)
          : undefined;
      if (
        configuredRedirect &&
        (configuredRedirect.protocol !== "http:" ||
          configuredRedirect.hostname !== "127.0.0.1" ||
          configuredRedirect.username ||
          configuredRedirect.password ||
          configuredRedirect.search ||
          configuredRedirect.hash)
      )
        throw new OAuthLoginError(
          "OAuth 回调必须是无查询参数的本机 127.0.0.1 HTTP 地址"
        );
      const callbackPath = configuredRedirect?.pathname ?? "/oauth/callback";
      let finish: (value: URL) => void = () => {};
      let fail: (error: Error) => void = () => {};
      const callback = new Promise<URL>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      // Attach immediately: cancellation while registration/browser is pending must not create an unhandled rejection.
      void callback.catch(() => {});
      let callbackOrigin = "http://127.0.0.1";
      const server = createServer((req, res) => {
        if (req.method !== "GET" || req.url?.split("?")[0] !== callbackPath) {
          res.writeHead(404).end();
          return;
        }
        const received = new URL(req.url ?? "/", callbackOrigin);
        if (
          received.origin !== callbackOrigin ||
          req.headers.host !== new URL(callbackOrigin).host
        ) {
          res.writeHead(400).end("Invalid callback host");
          return;
        }
        const params = received.searchParams;
        const unique = ["state", "iss", "code", "error"].every(
          (name) => params.getAll(name).length <= 1
        );
        const validIssuer = params.has("iss")
          ? params.get("iss") === issuer
          : !responseIssuerRequired;
        if (!unique || params.get("state") !== state || !validIssuer) {
          res.writeHead(400).end("Invalid OAuth callback");
          return;
        }
        try {
          guard();
        } catch {
          res.writeHead(410).end();
          return;
        }
        res
          .writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
          })
          .end("You can return to CodexLike.");
        finish(received);
      });
      if (
        configuredRedirect &&
        BROWSER_BLOCKED_PORTS.has(Number(configuredRedirect.port || 80))
      )
        throw new OAuthLoginError(
          "OAuth 本机回调端口被系统浏览器禁止，请选择其他端口"
        );
      for (let attempt = 0; ; attempt++) {
        await new Promise<void>((resolve, reject) => {
          const error = (failure: Error) => reject(failure);
          server.once("error", error);
          server.listen(
            configuredRedirect ? Number(configuredRedirect.port || 80) : 0,
            "127.0.0.1",
            () => {
              server.removeListener("error", error);
              resolve();
            }
          );
        });
        if (
          !BROWSER_BLOCKED_PORTS.has(
            (server.address() as { port: number }).port
          )
        )
          break;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (attempt >= 15)
          throw new OAuthLoginError("OAuth 无法分配浏览器可用的本机回调端口");
        guard();
      }
      const redirectUri = `http://127.0.0.1:${(server.address() as { port: number }).port}${callbackPath}`;
      callbackOrigin = new URL(redirectUri).origin;
      const canceled = () => fail(new OAuthLoginError("OAuth 登录已取消"));
      controller.signal.addEventListener("abort", canceled, { once: true });
      closeCallback = () => {
        controller.signal.removeEventListener("abort", canceled);
        server.close();
        server.closeAllConnections();
      };
      guard();
      let client: OAuthClientInformationMixed | undefined =
        prior?.issuer === issuer ? prior.client : undefined;
      const configured =
        prior?.clientConfig?.issuer === issuer ? prior.clientConfig : undefined;
      if (configured?.clientId)
        client = {
          client_id: configured.clientId,
          ...(configured.clientSecret
            ? { client_secret: configured.clientSecret }
            : {}),
          token_endpoint_auth_method: configured.clientSecret
            ? "client_secret_post"
            : "none",
        };
      else if (
        configured?.metadataUrl &&
        metadata.client_id_metadata_document_supported
      ) {
        const hosted = endpoint(configured.metadataUrl);
        if (
          hosted.protocol !== "https:" ||
          hosted.pathname === "/" ||
          hosted.search
        )
          throw new OAuthLoginError(
            "客户端元数据文档需要带路径的已托管 HTTPS URL"
          );
        const document = (await (await authFetch(hosted)).json()) as Record<
          string,
          unknown
        >;
        if (
          document.client_id !== configured.metadataUrl ||
          typeof document.client_name !== "string" ||
          !Array.isArray(document.redirect_uris) ||
          !document.redirect_uris.includes(redirectUri)
        )
          throw new OAuthLoginError("客户端元数据文档身份或回调配置不匹配");
        client = {
          client_id: configured.metadataUrl,
          token_endpoint_auth_method: "none",
        };
      }
      if (!client) {
        if (!metadata.registration_endpoint)
          throw new OAuthLoginError(
            "授权方不支持自动注册；请在设置中填写 issuer 和预注册 Client ID（如需要则填写 Client Secret）"
          );
        const clientMetadata = {
          client_name: "CodexLike",
          application_type: "native",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        };
        client = await registerClient(issuer, {
          metadata,
          clientMetadata,
          scope: requestedScope,
          fetchFn: authFetch,
        });
      }
      const { authorizationUrl, codeVerifier } = await startAuthorization(
        issuer,
        {
          metadata,
          clientInformation: client,
          redirectUrl: redirectUri,
          state,
          scope: requestedScope,
          resource: resource.resource,
        }
      );
      if (client.client_secret) secrets.add(client.client_secret);
      secrets.add(codeVerifier);
      guard();
      resume = operation.budget?.pause();
      if (operation.owner && operation.elicit) {
        const response = await operation.elicit(
          {
            serverId: config.id,
            serverName:
              operation.redact?.(redact(config.name)) ?? redact(config.name),
            operationId: operation.owner.operationId,
            generation: operation.owner.generation,
            message: (operation.redact ?? redact)(
              redact(
                `「${config.name}」需要在系统浏览器中登录。授权方：${issuer}。账号范围：${scope}。继续后请在浏览器完成授权；可停止此操作取消等待。`
              )
            ),
            schema: {
              type: "object",
              properties: {
                allow: { type: "boolean", title: "允许打开系统浏览器登录" },
              },
              required: ["allow"],
              additionalProperties: false,
            },
          },
          controller.signal
        );
        guard();
        if (response.action !== "accept" || response.content?.allow !== true)
          throw new OAuthLoginError("OAuth 登录已取消");
      }
      // Browser launch itself may outlive an owner stop; callback cancellation wins immediately.
      await Promise.race([
        options.openBrowser(authorizationUrl.href),
        callback.then(() => undefined),
      ]);
      const result = await callback;
      guard();
      resume?.();
      resume = undefined;
      if (result.searchParams.has("error"))
        throw new OAuthLoginError("OAuth 授权被拒绝或取消");
      const code = result.searchParams.get("code");
      if (!code) throw new OAuthLoginError("OAuth 回调缺少授权码");
      secrets.add(code);
      const tokens = await exchangeAuthorization(issuer, {
        metadata,
        clientInformation: client,
        authorizationCode: code,
        codeVerifier,
        redirectUri,
        resource: resource.resource,
        fetchFn: authFetch,
      });
      if (tokens.token_type.toLowerCase() !== "bearer")
        throw new OAuthLoginError("OAuth 授权方返回了不支持的令牌类型");
      remember({ issuer, client, tokens });
      guard();
      const accountSelection: Identity = {
        issuer,
        configurationHash: configurationHash(config),
        issuers: [
          ...new Set([
            ...(selection?.issuers ?? []),
            ...(selection ? [selection.issuer] : []),
            issuer,
          ]),
        ],
        ...(configured ? { clientConfig: configured } : {}),
      };
      // Record the issuer before its secrets: an interrupted multi-record commit must
      // remain discoverable by logout, but cannot restore a partially saved account.
      await persist(key, accountSelection, guard);
      guard();
      await persist(
        keyFor(scope, config, issuer),
        {
          issuer,
          client: { ...client, issuer },
          tokens: { ...tokens, issuer },
          grantedScope: tokens.scope ?? requestedScope,
          obtainedAt: Date.now(),
          ...(challengeInfo.resourceMetadataUrl
            ? { resourceMetadataUrl: challengeInfo.resourceMetadataUrl.href }
            : {}),
          ...(configured ? { clientConfig: configured } : {}),
        },
        guard
      );
      guard();
      await persist(
        key,
        {
          ...accountSelection,
          authorized: true,
        },
        guard
      );
      guard();
      blocked.delete(key);
      for (const listener of authorizationListeners) listener(scope, config);
    } catch (error) {
      // Never forward SDK error bodies: authorization servers can echo secrets/codes.
      const message =
        error instanceof OAuthLoginError
          ? error.message
          : "OAuth 登录失败；请检查授权服务和客户端配置";
      throw new OAuthLoginError(message);
    } finally {
      resume?.();
      closeCallback?.();
      active.delete(controller);
      if (!active.size) pending.delete(key);
      operation.signal?.removeEventListener("abort", abort);
    }
  }
  return {
    login,
    async logout(scope: string, config: McpServerConfig) {
      replaceIdentity(scope, config);
      const key = keyFor(scope, config);
      const generation = generations.get(key) ?? 0;
      const guard = () => {
        if ((generations.get(key) ?? 0) !== generation)
          throw new OAuthLoginError("OAuth 账号已变化");
      };
      const selection = await read(key);
      guard();
      if (selection) {
        await persist(
          key,
          {
            issuer: selection.issuer,
            issuers: selection.issuers ?? [selection.issuer],
            loggedOut: true,
          },
          guard
        );
        for (const issuer of new Set([
          ...(selection.issuers ?? []),
          selection.issuer,
        ])) {
          await persist(
            keyFor(scope, config, issuer),
            { issuer, loggedOut: true },
            guard
          );
        }
        await persist(
          key,
          { issuer: selection.issuer, loggedOut: true },
          guard
        );
      }
    },
    invalidate,
    replaceIdentity: (scope: string, config: McpServerConfig) =>
      replaceIdentity(scope, config),
    onAuthorizationReady(
      listener: (scope: string, config: McpServerConfig) => void
    ) {
      authorizationListeners.add(listener);
      return () => {
        authorizationListeners.delete(listener);
      };
    },
    onIdentityReplaced(
      listener: (
        scope: string,
        config: McpServerConfig,
        continuationOwner?: McpOperationOptions["owner"]
      ) => void
    ) {
      identityListeners.add(listener);
      return () => {
        identityListeners.delete(listener);
      };
    },
    redact,
    cancel: invalidate,
    async configure(
      scope: string,
      config: McpServerConfig,
      client: McpOAuthClient
    ) {
      endpoint(client.issuer);
      if (new URL(client.issuer).search)
        throw new OAuthLoginError("OAuth issuer 不能包含查询参数");
      if (!client.clientId && !client.metadataUrl)
        throw new OAuthLoginError(
          "OAuth 客户端配置缺少 Client ID 或已托管元数据 URL"
        );
      if (client.metadataUrl) {
        const document = endpoint(client.metadataUrl);
        if (
          document.protocol !== "https:" ||
          document.pathname === "/" ||
          document.search
        )
          throw new OAuthLoginError(
            "OAuth 客户端元数据文档需要带路径的已托管 HTTPS URL"
          );
      }
      if (client.redirectUri) {
        const redirect = new URL(client.redirectUri);
        if (BROWSER_BLOCKED_PORTS.has(Number(redirect.port || 80)))
          throw new OAuthLoginError(
            "OAuth 本机回调端口被系统浏览器禁止，请选择其他端口"
          );
        if (
          redirect.protocol !== "http:" ||
          redirect.hostname !== "127.0.0.1" ||
          redirect.username ||
          redirect.password ||
          redirect.search ||
          redirect.hash
        )
          throw new OAuthLoginError(
            "OAuth 回调必须是无查询参数的本机 127.0.0.1 HTTP 地址"
          );
      }
      if (client.clientSecret) secrets.add(client.clientSecret);
      replaceIdentity(scope, config);
      const key = keyFor(scope, config),
        generation = generations.get(key) ?? 0;
      const assertCurrent = () => {
        if ((generations.get(key) ?? 0) !== generation)
          throw new OAuthLoginError("OAuth 客户端配置已变化，请重试");
      };
      const priorSelection = await read(key);
      assertCurrent();
      await persist(
        keyFor(scope, config),
        {
          issuer: client.issuer,
          issuers: [
            ...new Set([
              ...(priorSelection?.issuers ?? []),
              ...(priorSelection ? [priorSelection.issuer] : []),
              client.issuer,
            ]),
          ],
          clientConfig: client,
        },
        assertCurrent
      );
    },
    authorization,
    httpFetch(
      scope: string,
      config: McpServerConfig,
      operation: McpOperationOptions
    ): typeof fetch {
      const identityKey = keyFor(scope, config);
      let generation = generations.get(identityKey) ?? 0;
      if (operation.owner) {
        const owned =
          operationGenerations.get(operation.owner) ??
          new Map<string, number>();
        if (!owned.has(identityKey)) owned.set(identityKey, generation);
        generation = owned.get(identityKey)!;
        operationGenerations.set(operation.owner, owned);
      }
      let ownerGeneration = generation;
      return async (input, init) => {
        let sendingGeneration = ownerGeneration;
        const assertOperation = () => {
          (operation.budget?.signal ?? operation.signal)?.throwIfAborted();
          if ((generations.get(identityKey) ?? 0) !== sendingGeneration)
            throw new OAuthLoginError("OAuth 配置已变化，请重新发起操作");
        };
        assertOperation();
        if (
          new URL(input instanceof Request ? input.url : String(input)).href !==
          new URL(config.url!).href
        )
          throw new OAuthLoginError("OAuth 凭据只允许发送给精确 MCP 端点");
        const headers = new Headers(init?.headers);
        const token = await authorization(
          scope,
          config,
          operation.budget?.signal ?? operation.signal
        );
        if (token) headers.set("Authorization", token);
        const send = () => {
          assertOperation();
          return fetch(input, { ...init, headers, redirect: "manual" });
        };
        const response = await send();
        const info = extractWWWAuthenticateParams(response);
        if (
          response.status !== 401 &&
          !(
            response.status === 403 &&
            info.error === "insufficient_scope" &&
            info.scope
          )
        )
          return response;
        await response.body?.cancel();
        assertOperation();
        const budget = operation.budget;
        if (response.status === 401 && token) {
          const refreshed = await authorization(
            scope,
            config,
            budget?.signal ?? operation.signal,
            token
          );
          if (refreshed) {
            headers.set("Authorization", refreshed);
            const completed = await send();
            if (completed.status === 401 || completed.status === 403) {
              await completed.body?.cancel();
              blocked.add(identityKey);
              throw new OAuthLoginError(
                "OAuth 需要登录；刷新后仍无权访问，请重新授权"
              );
            }
            return completed;
          }
        }
        if (!operation.owner)
          throw new OAuthLoginError("OAuth 需要登录；请在 MCP 设置中点击登录");
        // Reauthorization may choose another account. Retire every old lease/watch/retry.
        // Only an explicitly rejected request with no executed state can adopt this
        // new account; pre-existing state and reverse responses cannot follow it.
        let rpc: {
          method?: string;
          params?: { requestState?: unknown; inputResponses?: unknown };
        };
        try {
          rpc = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
        } catch {
          throw new OAuthLoginError("OAuth 需要登录；请求无法安全续接");
        }
        if (!rpc || typeof rpc.method !== "string")
          throw new OAuthLoginError("OAuth 需要登录；请求无法安全续接");
        if (
          rpc.params?.requestState !== undefined ||
          rpc.params?.inputResponses !== undefined
        )
          throw new OAuthLoginError(
            "OAuth 需要重新授权；未完成远端操作不会跨账号续跑"
          );
        const priorSelection = await read(identityKey);
        const priorIdentity = priorSelection
          ? await read(keyFor(scope, config, priorSelection.issuer))
          : undefined;
        assertOperation();
        if (pending.get(identityKey)?.size)
          throw new OAuthLoginError("OAuth 登录已在等待中，请完成原登录");
        if (priorIdentity?.tokens) {
          replaceIdentity(scope, config, operation.owner);
          sendingGeneration = generations.get(identityKey) ?? 0;
          // This owner has no executed state. It may accept state created only by
          // this authenticated retry; every other owner remains pinned to its epoch.
          ownerGeneration = sendingGeneration;
          operationGenerations
            .get(operation.owner)
            ?.set(identityKey, sendingGeneration);
        }
        await login(
          scope,
          config,
          { ...operation, signal: budget?.signal ?? operation.signal },
          response
        );
        (budget?.signal ?? operation.signal)?.throwIfAborted();
        const selection = await read(keyFor(scope, config));
        const current = selection
          ? await read(keyFor(scope, config, selection.issuer))
          : undefined;
        if (!current?.tokens?.access_token)
          throw new OAuthLoginError("OAuth 登录未完成");
        headers.set("Authorization", `Bearer ${current.tokens.access_token}`);
        // Only explicit authentication challenges are continued; transport failures propagate.
        const completed = await send();
        if (completed.status === 401) {
          await completed.body?.cancel();
          throw new OAuthLoginError(
            "OAuth 登录后仍无权访问服务器，请检查授权范围"
          );
        }
        return completed;
      };
    },
    pending(scope: string, config: McpServerConfig) {
      return !!pending.get(keyFor(scope, config))?.size;
    },
  };
}
export type McpOAuth = ReturnType<typeof createMcpOAuth>;
