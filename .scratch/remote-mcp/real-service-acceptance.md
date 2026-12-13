# 最终应用匿名真实服务验收

2026-12-13 06:41:17 Asia/Shanghai（UTC记录见下），进程78946实际exit0。产品基线`440e59e3c4b112b1a55dd95d4f061a71a86de782`，全仓build67258 exit0后生产Electron运行；下方记录main.cjs SHA-256。设置UI添加两真实公开HTTPS MCP endpoint，自动协商/发现当前schemas，再在实际任务工具执行路径各做一次只读文档search。只有模型回复由本地脚本化provider产生；MCP连接、发现、工具执行与结果进入任务的路径均为实际产品，无独立wire实现或Node模块解析shim。

当天已重新核对一手资料：[Cloudflare服务目录](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/)列出Documentation端点及2026-07-28支持；[Microsoft开发参考](https://learn.microsoft.com/en-us/training/support/mcp-developer-reference)列出Streamable HTTP endpoint并要求重新发现schemas；[Microsoft FAQ](https://learn.microsoft.com/en-us/training/support/mcp-faq)说明public/free及限流。未使用Cloudflare账户API endpoint。

| 服务                     | 实际协商 / 认证                             | 实际执行                                                                  | 结果                                 | 能力限制                                                                                                                   |
| ------------------------ | ------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare Documentation | modern 2026-07-28；匿名，无Header/登录/注册 | search_cloudflare_documentation，query=`Cloudflare Workers fetch handler` | 成功，约5.2KB任务工具结果，含文档URL | 声明tools/listChanged、prompts/listChanged；未声明resources/subscriptions/completions/elicitation。提示操作/变更通知未验证 |
| Microsoft Learn          | modern 2026-07-28；匿名，无Header/登录/注册 | microsoft_docs_search，query=`Azure Functions HTTP trigger`               | 成功，约5.7KB任务工具结果，含文档URL | 声明tools/resources/prompts；实际只执行search，资源/提示操作未验证，未声明subscriptions/completions/elicitation            |

两服务均ttlMs=0/cacheScope=private。本次没有真实SaaS OAuth、旧协议、二进制、订阅、form/url覆盖；这些仅由本地真实协议/OAuth fixture与Electron场景覆盖。当前匿名范围没有缺失账号或用户授权，15-AC9的阻塞条件未触发，不存在待人工注册/付费/登录步骤。

复现：先全仓`pnpm build`，再在PowerShell设置`$env:MCP_REAL_SERVICE='1'`并执行`node .scratch/remote-mcp/verify-real-services.mjs`。脚本读取当场schemas，运行后生成本地JSON报告；本次捕获数据归档如下，不把12日preflight当最终证据。临时应用profile仅含本地假模型key并已清理，没有个人token。

```json
{
  "date": "2026-12-12T22:41:17.395Z",
  "localDate": "2026-12-13 06:41:17",
  "baseline": "440e59e3c4b112b1a55dd95d4f061a71a86de782",
  "bundleSha256": "17011b32c15f013277cf47ed5469e0997c0589686085c17f965699f5c0f6b836",
  "records": [
    {
      "name": "cloudflare",
      "endpoint": "https://docs.mcp.cloudflare.com/mcp",
      "auth": "anonymous; no headers, OAuth, account or registration",
      "protocol": {
        "era": "modern",
        "protocolVersion": "2026-07-28",
        "capabilities": {
          "tools": {
            "listChanged": true
          },
          "prompts": {
            "listChanged": true
          }
        },
        "serverInfo": {
          "name": "docs-ai-search",
          "version": "0.5.0"
        },
        "ttlMs": 0,
        "cacheScope": "private"
      },
      "tools": [
        {
          "name": "search_cloudflare_documentation",
          "parameters": {
            "type": "object",
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "properties": {
              "query": {
                "type": "string"
              }
            },
            "required": ["query"]
          }
        },
        {
          "name": "migrate_pages_to_workers_guide",
          "parameters": {
            "type": "object",
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "properties": {}
          }
        }
      ],
      "request": {
        "name": "search_cloudflare_documentation",
        "arguments": {
          "query": "Cloudflare Workers fetch handler"
        }
      }
    },
    {
      "name": "microsoft",
      "endpoint": "https://learn.microsoft.com/api/mcp",
      "auth": "anonymous; no headers, OAuth, account or registration",
      "protocol": {
        "era": "modern",
        "protocolVersion": "2026-07-28",
        "capabilities": {
          "prompts": {},
          "resources": {},
          "tools": {}
        },
        "serverInfo": {
          "name": "Microsoft Learn MCP Server",
          "version": "1.0.0"
        },
        "ttlMs": 0,
        "cacheScope": "private"
      },
      "tools": [
        {
          "name": "microsoft_docs_search",
          "parameters": {
            "type": "object",
            "properties": {
              "query": {
                "description": "a query or topic about Microsoft/Azure products, services, platforms, developer tools, frameworks, or APIs",
                "type": ["string", "null"],
                "default": null
              }
            }
          }
        },
        {
          "name": "microsoft_docs_fetch",
          "parameters": {
            "type": "object",
            "properties": {
              "url": {
                "description": "URL of the Microsoft documentation page to read",
                "type": "string"
              }
            },
            "required": ["url"]
          }
        },
        {
          "name": "microsoft_code_sample_search",
          "parameters": {
            "type": "object",
            "properties": {
              "query": {
                "description": "a descriptive query, SDK name, method name or code snippet related to Microsoft/Azure products, services, platforms, developer tools, frameworks, APIs or SDKs",
                "type": "string"
              },
              "language": {
                "description": "Optional parameter specifying the programming language of code snippets to retrieve. Can significantly improve search quality if provided. Eligible values: csharp javascript typescript python powershell azurecli al sql java kusto cpp go rust ruby php",
                "type": ["string", "null"],
                "default": null
              }
            },
            "required": ["query"]
          }
        }
      ],
      "request": {
        "name": "microsoft_docs_search",
        "arguments": {
          "query": "Azure Functions HTTP trigger"
        }
      }
    }
  ],
  "observations": [
    {
      "service": "cloudflare",
      "bytes": 5187,
      "hasDocumentationUrl": true,
      "outputHash": "29331ae650e8d137946e019a105232febf6cf395e3b2a4411b7b7b7a5dd8a19e",
      "excerpt": "{\"role\":\"tool\",\"tool_call_id\":\"search-cloudflare\",\"content\":\"[工具 mcp_cloudflare_search_cloudflare_documentation · 返回成功：Cloudflare Workers fetch handler]\\n<result>\\n<url>https://dev"
    },
    {
      "service": "microsoft",
      "bytes": 5651,
      "hasDocumentationUrl": true,
      "outputHash": "3b072e55715c8fa5e74ec91c55b18cd5764c5e525819e5afc578c15316ccc22f",
      "excerpt": "{\"role\":\"tool\",\"tool_call_id\":\"search-microsoft\",\"content\":\"[工具 mcp_microsoft_microsoft_docs_search · 返回成功：Azure Functions HTTP trigger]\\n{\\\"results\\\":[{\\\"title\\\":\\\"Azure Functions"
    }
  ],
  "limitations": "Only anonymous modern HTTP tool discovery and one read-only search per service. Real OAuth, legacy, resources/prompts operations, subscriptions, binary and form/url elicitation are unverified; local fixtures cover them separately."
}
```

## 独立审查修复后的最终应用复验

原06:41:17验收与原JSON保留。2026-12-13 **07:40:13 Asia/Shanghai**（`2026-12-12T23:40:13.590Z`），产品修复基线 `1f97f75f800bbeddc5cec7de4a8ff78ff37beb2b`，正常完整hook41165与字面全仓build3842均exit0。用同一现有脚本在最终生产Electron bundle再执行一次，两服务各重新发现当场schemas并各做一次只读search；进程50429实际exit0。后续仅E2E夹具/文档提交，不改变被验收的产品源码。

最终 `main.cjs` SHA-256：`35a05d0443bf9446e266355da5ed68e48d66a587d6a1c04a35dd6bcad09323a2`。

| 服务                     | 实际协议/认证                                      | 一次只读工具请求                                                      | 模型收到的结果              | 结果SHA-256                                                        |
| ------------------------ | -------------------------------------------------- | --------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------ |
| Cloudflare Documentation | modern 2026-07-28；匿名，无Headers/账号/注册/OAuth | `search_cloudflare_documentation`，`Cloudflare Workers fetch handler` | 5187 bytes，成功，含文档URL | `c457322ba67dc577b01f41d186ab2a1ea8932a177be39771e1ce83ddbac672ab` |
| Microsoft Learn          | modern 2026-07-28；匿名，无Headers/账号/注册/OAuth | `microsoft_docs_search`，`Azure Functions HTTP trigger`               | 5651 bytes，成功，含文档URL | `3b9a6c39750b862d96e23fe1822cc525473ccb10357c4d862af2cdfc59f84d5e` |

当场声明能力：Cloudflare tools/listChanged 与 prompts/listChanged；Microsoft tools/resources/prompts。两者 ttlMs=0、cacheScope=private。只有工具发现与上述search实际执行，声明能力不等于操作覆盖。完整当前 schemas/请求/结果摘要及哈希捕获文件：`C:/Users/leffss/.codex/remote-mcp-review-fixes-e2e/real-service-final.json`。

**限制继续保留**：没有真实SaaS OAuth、legacy、Resources/Prompts操作、subscription、binary、form/url验收；它们由真实本地协议/OAuth fixture及Electron分别覆盖。未使用个人账号/token，不注册、不付费；模型provider仍是本地脚本化fixture，MCP端点、发现、工具调用与结果进入实际任务路径均为产品代码。
