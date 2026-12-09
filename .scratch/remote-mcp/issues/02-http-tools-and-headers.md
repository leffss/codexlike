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
