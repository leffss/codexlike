# 02: 远程 HTTP 工具调用与静态 Headers

**What to build:** 用户从设置页添加、编辑、连接 HTTP 服务器，使用静态 Headers 完成旧协议的工具发现和任务调用，无需本地桥接进程。

**Blocked by:** 01 现有 stdio 配置编辑与凭据边界整理

**Status:** ready-for-agent

## Acceptance criteria

- [ ] HTTP 与 stdio 共存；界面提供 URL、Headers 和连接状态，配置持久化后重启可重连。
- [ ] 旧协议 Streamable HTTP 的 JSON 与流式响应均可完成发现、工具启停、执行审批、工具调用和结果回看。
- [ ] 支持匿名及静态 Bearer/API Key Headers；加密保存敏感值，普通界面回传、错误和日志均脱敏。
- [ ] 远端要求 HTTPS，回环地址允许 HTTP；拒绝覆盖协议管理字段，跨域重定向不携带服务器凭据。
- [ ] 不支持的协议或独立 HTTP+SSE 服务显示明确错误，不能假报连接成功。
- [ ] 工具发出后丢失结果显示结果未知，不自动重放；列表等可恢复查询仅有限重试。
- [ ] 以本地服务验证 Header、JSON/流式响应、断线与重启，实跑 HTTP 工具调用 Electron E2E；stdio 保持可用。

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
