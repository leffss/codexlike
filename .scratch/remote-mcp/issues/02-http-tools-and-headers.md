# 02: 远程 HTTP 工具调用与静态 Headers

**What to build:** 用户从设置页添加、编辑、连接 HTTP 服务器，使用静态 Headers 完成旧协议的工具发现和任务调用，无需本地桥接进程。

**Blocked by:** 01 现有 stdio 配置编辑与凭据边界整理

**Status:** done

## Acceptance criteria

- [x] HTTP 与 stdio 共存；界面提供 URL、Headers 和连接状态，配置持久化后重启可重连。
- [x] 旧协议 Streamable HTTP 的 JSON 与流式响应均可完成发现、工具启停、执行审批、工具调用和结果回看。
- [x] 支持匿名及静态 Bearer/API Key Headers；加密保存敏感值，普通界面回传、错误和日志均脱敏。
- [x] 远端要求 HTTPS，回环地址允许 HTTP；拒绝覆盖协议管理字段，跨域重定向不携带服务器凭据。
- [x] 不支持的协议或独立 HTTP+SSE 服务显示明确错误，不能假报连接成功。
- [x] 工具发出后丢失结果显示结果未知，不自动重放；列表等可恢复查询仅有限重试。
- [x] 以本地服务验证 Header、JSON/流式响应、断线与重启，实跑 HTTP 工具调用 Electron E2E；stdio 保持可用。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 01 → 02 衔接（2026-12-09）

- stdio 编辑的接入点为 `McpServerUpdateInput`、store/service `updateServer`、`IPC.mcp.updateServer` 与 `McpSettingsSection` 的 `editingId` / `envEdits`。`env` 的 null=保留、字符串=替换、空串=清空、缺键=删除，扩展 Headers 时复用显式意图，勿将状态视图空串当真实凭据写回。
- 所有 service 返回的 `config.env` 仅保留键名、值为空字符串；主进程 store `snapshot()` 仍是解密运行时配置。HTTP 扩展应继续划清该边界，而非把 Header 明文并入 `McpServerView`。store 加密及写入错误已收敛为受控错误；manager 的 `redactCredentials` 当前仅处理 stdio env，HTTP 须扩展脱敏来源与重定向保护。
- 改名时 service 将发现过的完整工具名传给 store，原子迁移这些工具的禁用记录；不能简单按服务器名字前缀替换，会误改相似前缀的其他服务器。未发现过的旧开关记录保持原名，后续工具身份/工作区归属设计应继续覆盖此场景。
- UI testid：`mcp-edit`、`mcp-env-action-<KEY>`、`mcp-env-value-<KEY>`；保存仍用 `mcp-form-submit`。`mcp.mjs`、`subagents.mjs` 现在均覆盖编辑后真实 MCP 调用；凭据耐久性 fixture 的 `credential-proof` 模式通过哈希证明收到原值，不能恢复依赖明文 overview 的旧断言。

### 02 验收记录（2026-12-10）

- 按已确认边界逐次 red → green：store 加密/重启/保留编辑、HTTP URL/Header 拒绝、真实 JSON Bearer 工具、断线结果未知、SSE 列表有限重试、service 遮蔽与重启、Electron HTTP 设置入口。补充 Header 标准化值泄露回归亦先红后绿。
- `pnpm install --frozen-lockfile` 完成；`pnpm typecheck`、`pnpm lint`（仅既有 Fast Refresh warnings）、`pnpm check:e2e-locators`、`pnpm check:e2e-scripts` 通过。
- `pnpm --filter @codexlike/desktop test tests/mcp/mcp-store.test.ts`：25 项通过；service 针对性测试 15 项通过（同一服务同时连接并调用 HTTP/stdio）；`pnpm --filter @codexlike/agent-core test tests/mcp/mcp-http.test.ts`：13 项通过。真实本地服务覆盖 JSON/SSE、匿名/Bearer/API-key、同源/跨源重定向拒绝、保留 Header 和 HTTPS 校验、未知协议/独立 SSE 拒绝、工具单次发出后丢结果、列表最多两次请求，以及凭据诊断脱敏（含 HTTP 自动去空白后的值）。
- 全仓 `pnpm build` 后实跑 `pnpm --filter @codexlike/desktop run test:e2e:mcp-http` 及设置 `MCP_HTTP_SSE=1` 的同一场景均通过：添加/编辑、Header 保留/替换/清空/删除的远端实收、工具启停、ask 审批前零次执行、结果回看、重启自动重连和再次调用；重启回看不重放工具或模型。
- 同次构建后 `pnpm --filter @codexlike/desktop run test:e2e:mcp` 通过，覆盖既有 stdio 编辑、启停、工具真实往返、原次长结果回看、重启恢复。
- 范围限定：本票只交付 SDK 1.32.2 的旧协议 HTTP 工具路径。现代协商为 05，工作区隔离为 03，OAuth 为 07/08；未将本地夹具表述为真实 SaaS 验收。所有 HTTP 重定向（含同源）均明确拒绝，提示改填最终 MCP URL。

- 最后补充“保留 Authorization + 新增 authorization”组合编辑回归，先红后绿；完整配置重新校验后才提交，原文件在拒绝时保持不变。正常提交钩子的 ADR/lint/格式/typecheck/全量 test/build 全部通过（首次全量：Agent Core 1009、Desktop 846、UI 1010 项，另 2 项既有 skip）。

- 远端以 `isError: true` 返回的工具错误文本同样在进入任务结果快照前脱敏；真实 HTTP 工具错误回归先红后绿，保留明确失败原因且只执行一次。
