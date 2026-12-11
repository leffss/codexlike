# 10: 二进制资源附件与模型适配

**What to build:** 用户可以把二进制 MCP 资源作为任务附件查看和使用；应用或当前模型不支持时，仍能了解附件信息和实际限制。

**Blocked by:** 09 MCP 资源浏览、附加与 agent 读取

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 根据内容类型及应用/当前模型支持情况传递二进制内容，不把任意二进制当文本塞入模型上下文。
- [ ] 任务中显示附件来源、类型和可用信息；不支持预览或模型输入的格式有明确状态，不能假装模型已读取。
- [ ] 附件遵守内容大小及上下文预算，损坏或不合法内容明确失败，不破坏任务原有附件。
- [ ] 附件固定读取当时版本，与文本资源共享工作区隔离和读取权限；重启回看不重读远端。
- [ ] 普通附件不执行服务器提供的自定义应用代码或自动启动外部内容。
- [ ] 覆盖模型支持、模型不支持、损坏内容、大附件及重启回看；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 09 → 10 衔接（2026-12-11）

- 资源产品边界集中在 `desktop/src/mcp/mcp-resources.ts`；`McpService` 提供 `listResources/readResource/attachResource`，实际来源通过 service 的 `resourceSource(id, actualWorkspacePath)` 选择，复用信任、同名整体覆盖及私有凭据准备，不得另建客户端或从渲染器来源字段选择连接。
- 09 仅接收文本 contents，混合/非文本内容明确拒绝为“此资源包含当前不支持的二进制内容”；10 应扩展结果/附件类型及模型适配，不可把 blob/base64 伪装为 text。`McpResourceAttachment` 是浏览器安全共享类型；URI、serverId、source、实际工作区及读取时间独立保存。
- `resource-snapshots.ts` 保存宿主持有的不可变预发送快照；正文上限 1 MiB，单消息最多 8 项。`StoredMessage.mcpResources` 与 SQLite `mcp_resources` 保存已接受输入，原文另接既有 `tool_result_snapshots`，模型共用 8 KiB 输入投影预算，并以 `taskId:ref` 调用 `read_tool_result` 分页补读；UI 展开本地内容不重新请求远端。二进制必须设计对应预算/模型支持声明，不能沿用文本“已读取”状态。
- `MessageComposer` 和 `NewTaskStart` 都有 resourcePicker slot；`McpResourcePicker` 只捕获选择，手动发送才使用 refs。两类队列及 workbench 保存 refs。Worktree 初次发送仅允许宿主以实际 `workspaceOriginPath` 和该 `draftRequestId` 转移明确选中的固定内容，保留 originWorkspacePath；不转移信任、登录或能力。
- 合并 04 后远端列表名称/正文在返回 IPC 与写快照前即遮蔽已知秘密；含秘密的远端 URI/游标拒绝或排除，不能重写 URI 冒充原身份。10 的 blob/元数据路径同样要遵守此边界。
