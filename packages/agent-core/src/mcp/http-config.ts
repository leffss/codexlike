/** Shared validation for persisted and runtime HTTP configuration. Never includes values in errors. */
export function validateMcpHttpConfig(
  rawUrl: unknown,
  headers: Record<string, string> = {}
): URL {
  let url: URL;
  try {
    if (typeof rawUrl !== "string") throw new Error();
    url = new URL(rawUrl);
  } catch {
    throw new Error("MCP HTTP URL 不合法");
  }
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error(
      "MCP HTTP URL 要求 HTTPS（回环地址允许 HTTP），不能包含用户信息或片段"
    );
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(key) ||
      seen.has(lower) ||
      /^(mcp-|last-event-id$|accept$|content-type$|content-length$|host$|connection$|transfer-encoding$|upgrade$|origin$|proxy-)/.test(
        lower
      )
    )
      throw new Error("Header 名称无效、重复或属于协议管理字段");
    if (
      typeof value !== "string" ||
      [...value].some((char) => {
        const code = char.charCodeAt(0);
        return (code < 32 && code !== 9) || code === 127 || code > 255;
      })
    )
      throw new Error("Header 值包含非法字符");
    seen.add(lower);
  }
  return url;
}
