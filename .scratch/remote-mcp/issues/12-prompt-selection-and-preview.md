# 12: MCP 提示模板选择、预览与发送

**What to build:** 用户从任务输入区浏览 MCP 提示模板，填写参数、获得补全并预览，确认后作为任务输入发送。

**Blocked by:** 03 工作区 MCP 配置发现、信任与隔离；05 2026-07-28 协议接入与自动识别

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 新旧协议按服务器能力提供分页模板列表、参数填写和模板读取，显示来源；设置页提供能力开关。
- [ ] 仅用户主动选择模板后获取并预览内容，服务端模板不能直接改写系统指令、已有任务指令或自动开始执行。
- [ ] 支持服务端参数补全，取消/快速切换时忽略迟到结果；缺项和服务端错误清晰可见。
- [ ] 预览能呈现模板返回的内容及必要的嵌入资源信息，内容受预算约束；不支持的内容不能静默丢弃或伪装可用。
- [ ] 确认发送后保存当时内容供重启回看，回看不重新获取模板；取消不发送消息，不开始模型调用。
- [ ] 工作区隔离、主任务归属及服务禁用规则生效；子代理不能借模板接口绕过用户主动调用。
- [ ] 用新旧协议服务验证分页、补全、预览、确认/取消、长内容、来源隔离和重启回看，实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 03 → 12 衔接（2026-12-10）

- `WorkspacePage.onWorkspaceChanged` 将实际任务目录或新建任务预览目录传给 App/SettingsPage/McpSettingsSection；冷启动恢复到设置页时也从初始工作台目标解析目录。新建 worktree 仍只是源目录预览，不能把预览的信任当成未来实际 checkout 的授权。
- MCP IPC `overview(path)`、`trustWorkspace(path,digest,accepted)` 和 `reconnect(id,path)` 已带显式工作区；service 以规范目录和内容摘要建立信任、工作区声明整体覆盖全局。提示模板入口应复用有效来源门禁，不能只按展示名查服务器，也不能在预览前隐式登录/连接未信任来源。
- `mcp-workspace-preview/accept/reject` 为设置 testid；server 卡新增 `data-source=global|workspace`，同名卡 E2E 要以来源容器限定定位。首消息前能力需独立验收，避免只覆盖已有任务。
