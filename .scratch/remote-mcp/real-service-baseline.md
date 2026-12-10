# 匿名真实服务发现基线

日期：2026-12-10（Asia/Shanghai）。此记录为独立 HTTP 只读探测，不是应用接入验收，不能据此关闭工单 15。没有注册、登录、使用个人凭据或执行工具。

| 服务                     | 端点                                  | HTTP / 响应类型         | 实际发现结果                                                                 |
| ------------------------ | ------------------------------------- | ----------------------- | ---------------------------------------------------------------------------- |
| Cloudflare Documentation | `https://docs.mcp.cloudflare.com/mcp` | 200 / application/json  | 2026-07-28；docs-ai-search 0.5.0；声明 tools、prompts，均有 listChanged      |
| Microsoft Learn          | `https://learn.microsoft.com/api/mcp` | 200 / text/event-stream | 2026-07-28；Microsoft Learn MCP Server 1.0.0；声明 tools、resources、prompts |

两者 `server/discover` 均返回 `resultType: complete`、`ttlMs: 0`、`cacheScope: private`。请求携带协议版本和方法 Header，以及 `_meta` 协议版本与空客户端能力。未携带服务器 Headers 或认证信息，禁止重定向。临时探测脚本在仓库外 `C:/Users/leffss/.codex/remote-mcp-endpoint-probe.mjs`。

后续工单 15 应使用最终应用的连接／调用链重新验收：记录实际工具列表、按返回 schema 发出只读文档查询、审批及结果回看，并明确未覆盖的 OAuth、信息征询等能力。当前仅确认端点可以匿名发现，不把声明的能力等同于已经验证其操作。

官方资料：[Cloudflare 服务目录](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/)、[Microsoft Learn MCP 概览](https://learn.microsoft.com/en-us/training/support/mcp)。
