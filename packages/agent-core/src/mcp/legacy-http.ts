import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { validateMcpHttpConfig } from "./http-config";
import type { McpServerConfig } from "./types";

/** Static server headers belong to this exact endpoint, never to redirects or OAuth traffic.
 * OAuth adapters must use a separate authorization fetch, not requestInit.headers.
 */
export function createLegacyHttpTransport(
  config: McpServerConfig,
  httpFetch: typeof fetch = fetch
): StreamableHTTPClientTransport {
  const endpoint = validateMcpHttpConfig(config.url, config.headers);
  return new StreamableHTTPClientTransport(endpoint, {
    fetch: async (input, init) => {
      const requested = new URL(
        input instanceof Request ? input.url : String(input)
      );
      if (requested.href !== endpoint.href)
        throw new Error("已阻止向其他端点发送 MCP 服务器凭据");
      const headers = new Headers(init?.headers);
      for (const [key, value] of Object.entries(config.headers ?? {}))
        headers.set(key, value);
      const response = await httpFetch(input, {
        ...init,
        headers,
        redirect: "manual",
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new Error("MCP HTTP 重定向已拒绝，请使用服务器的最终 MCP URL");
      }
      return response;
    },
  });
}
