# 12: MCP 提示模板选择、预览与发送

**What to build:** 用户从任务输入区浏览 MCP 提示模板，填写参数、获得补全并预览，确认后作为任务输入发送。

**Blocked by:** 03 工作区 MCP 配置发现、信任与隔离；05 2026-07-28 协议接入与自动识别

**Status:** done

## Acceptance criteria

- [x] 新旧协议按服务器能力提供分页模板列表、参数填写和模板读取，显示来源；设置页提供能力开关。
- [x] 仅用户主动选择模板后获取并预览内容，服务端模板不能直接改写系统指令、已有任务指令或自动开始执行。
- [x] 支持服务端参数补全，取消/快速切换时忽略迟到结果；缺项和服务端错误清晰可见。
- [x] 预览能呈现模板返回的内容及必要的嵌入资源信息，内容受预算约束；不支持的内容不能静默丢弃或伪装可用。
- [x] 确认发送后保存当时内容供重启回看，回看不重新获取模板；取消不发送消息，不开始模型调用。
- [x] 工作区隔离、主任务归属及服务禁用规则生效；子代理不能借模板接口绕过用户主动调用。
- [x] 用新旧协议服务验证分页、补全、预览、确认/取消、长内容、来源隔离和重启回看，实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 05 → 12 衔接（2026-12-10）

- 用 `McpManager.request(serverId, 'prompts/list'|'prompts/get'|'completion/complete', params, {timeout,signal,owner})` 扩展服务入口；adapter 处理新旧协议，设置/任务入口不应猜线协议。服务能力在 `McpServerState.protocol.capabilities`，现代/旧版 HTTP 资源/提示共同边界已由真实服务覆盖。
- 现代请求每次带版本/客户端能力/身份 _meta；prompts/get 的 Mcp-Name 按规范编码，参数与续接字段不在业务中手写线协议。现代 input_required 会完整返回供13 的适配器协调器处理，当前仅工具入口给出明确未启用信息征询错误。
- 未在05 实现提示选择、分页、预览、补全或 MRTR；12 仍须自身验收这些产品行为。不要用现代请求适配器的单响应 SSE 读取路径冒充订阅。

### 03 → 12 衔接（2026-12-10）

- `WorkspacePage.onWorkspaceChanged` 将实际任务目录或新建任务预览目录传给 App/SettingsPage/McpSettingsSection；冷启动恢复到设置页时也从初始工作台目标解析目录。新建 worktree 仍只是源目录预览，不能把预览的信任当成未来实际 checkout 的授权。
- MCP IPC `overview(path)`、`trustWorkspace(path,digest,accepted)` 和 `reconnect(id,path)` 已带显式工作区；service 以规范目录和内容摘要建立信任、工作区声明整体覆盖全局。提示模板入口应复用有效来源门禁，不能只按展示名查服务器，也不能在预览前隐式登录/连接未信任来源。
- `mcp-workspace-preview/accept/reject` 为设置 testid；server 卡新增 `data-source=global|workspace`，同名卡 E2E 要以来源容器限定定位。首消息前能力需独立验收，避免只覆盖已有任务。

### 09 → 12 衔接（2026-12-11）

- 资源选择已在 `MessageComposer.resourcePicker` / `NewTaskStart.resourcePicker` 接入；两种初始态都要保留。选择组件只捕获不可变宿主快照，用户 send 才注入，勿把选择回调接到模型发送。
- workbench 与两个持久队列已有可选 mcpResourceRefs；`TaskApi.send` 的末尾新增 refs 参数，`StartTaskInput.mcpResourceRefs` 对应首次发送。需要并存提示模板输入时请扩展明确的宿主快照元数据，不把远端 URI 当 mentionPaths。`StoredMessage.mcpResources` 的原次内容通过既有结果快照分页补读。
- Worktree 源草稿快照转移仅限 start 内宿主实际来源+draftRequestId，保留 originWorkspacePath；通用跨工作区 ref 使用拒绝，不随快照转移信任、账号或可调用能力。

### 11 → 12 衔接（2026-12-11）

- `McpService.completeArgument(serverId, ref, {name,value}, contextArguments, actualWorkspacePath?, McpOperationOptions?)` 复用 era-aware manager.request；结果 `{values,total?,hasMore?}` 经过100项／长度检查与已知凭据候选排除，远端 ref 不重写。`ref/prompt` wire 形状已保留，但12需要将 prompt 能力偏好接入该来源门禁，不能让禁用 prompts 后仍通过 resources 偏好发补全。
- `McpResourcePicker` 的补全按目标／服务器／模板／参数及输入代次隔离，debounce150ms，effect清理调用 `cancelResource(requestId)` 并丢弃迟到结果；可复用公共 completion IPC，不复用资源表单的输入状态。
- `listenResources` 是资源产品接缝；通用协议监听归 `McpManager.listen` / `McpConnection.listen`，现代必须有 acknowledged 和 subscriptionId，不以旧版 GET 或 resources/subscribe 冒充。若12要增加 promptsListChanged，应扩展此 normalized filter/notification seam，并为 prompt 偏好及生命周期补测试。

- Prompt 预览必须保存独立不可变内容／ref，并由明确发送动作消费当次预览；重新补全、通知或后续预览不得改写之前的预览或已排队内容。completion 的 prompt preference 门禁应独立于 resources preference，不能以资源开关替代提示能力授权。

### 12 实施接缝（验证进行中，2026-12-12）

- `McpService.listPrompts/previewPrompt/setPromptsEnabled` 为用户入口，沿用 era-aware manager request，独立 `mcp-prompts:<serverId>` 范围偏好。`completeArgument(ref/prompt)` 同时要求 prompts/completions 声明及 prompts preference，不依赖 resources preference。
- 预览保存宿主持有不可变 `McpResourceAttachment`，新增 `kind: prompt`/`promptName`，共享现有 refs、队列、Worktree 显式草稿转移及原次结果分页链。该 kind 不进入 resource watch/subscribe。提示消息 role 只序列化为用户输入中的文本，不升级为真正 assistant/system 或任务指令。
- `McpPromptPicker` 位于共享输入区插槽，首条消息前及既有任务均可用。列表不获取正文，显式预览才 prompts/get；确认只附加固定 ref，手动 composer send 才发送。取消、参数改动、快速切换及 targetKey 变化隔离迟到结果。
- 预览支持文本及嵌入文本资源（含 URI/MIME 信息）；图像、音频、二进制或其他未知块明确拒绝，不静默丢弃。完整预览上限 1 MiB，超限拒绝，发送后共享上下文预算与原次补页链。
- 当前开发证据：真实 legacy/modern public service 4 项测试通过；desktop/UI typecheck 与一次全仓 build exit0。新增 `e2e/mcp-prompts.mjs legacy|modern` 尚待执行；最终合并、共存回归及 normal hook 结果待补，本记录不表示完成。

### 开发验收补记（2026-12-12，合并后最终检查待补）

- 已吸收 integration3645242 的二进制预算/渲染/投影，保留kind prompt与独立偏好、resource watch排除；冲突按两能力并存解决。
- 真实本地新旧协议 public service 覆盖列表分页、独立偏好、固定快照、跨工作区ref拒绝、嵌入资源、未知块/超预算拒绝、重启原次回看、预先取消零请求、来源替换拒绝迟到预览、恶意description无效形状拒绝（red后green）。
- 纯模板发送 Electron red（空draft没有默认说明）已真实复现；用户明确确认时仅为空草稿预填可编辑短指令后，新旧协议 Electron均green（59776/44477 exit0）。两era均覆盖首条前未信任源零调用、取消保留原draft/零模型、分页/缺项/补全竞态、预览与明确发送、restart零refetch及不调用resources/read/subscribe。完整normal hook及08merge待补，不据此提前关票。

### 快速切换与持久队列补验（2026-12-12）

- 确定性真实服务 barrier 保持预览在途，用户改参数后新预览按钮锁住的 Electron red 已复现；`invalidate` 复位 busy 并切换来源时清除旧列表后，full build54347 exit0，扩展新旧协议 Electron（modern 最终重跑、legacy50187）exit0。新增断言包含既有任务确认不覆盖草稿、无模型调用，以及设置页禁用提示后来源不可选。测试 locator 需先展开 details 再点击移除；原生 option 不等待 visible，改为等待具体来源 option detached。
- public service 用真实 SQLite input/task 两种队列保存选中 ref，关闭再重开后均解析为原次提示内容，远端后续变化不能改写固定版本。targeted92533 两era该 case 及其余6项过，首个legacy偏好/分页 case 出现一次5秒超时（6.074秒）；原封不动单条复验 exit0（file3.92秒）。未增 timeout、未放宽断言；共享 fixture bad-port 收敛由14处理，待合并后完整检查。

### 完成与最终验证（2026-12-12）

- feature `03018cf59ca07f463eca5ec0c93aad73f8f48c90` 基于最新 integration `3437809`（含08/10/11）交付全部验收条件。README 已描述提示入口、显式预览/发送与当前内容限制；本票不声明真实 SaaS 验收，最终外部服务覆盖仍归15。
- 最终 public service 组合：prompts/resources/live/OAuth 四文件45项 exit0；包含提示的两种持久队列重启固定输入、取消/来源代次、独立能力偏好。UI typecheck 与变更文件 eslint exit0。
- 全仓 `pnpm build`（56661）exit0 后，`mcp-prompts.mjs legacy`（21418）、`mcp-prompts.mjs modern`、`mcp-binary-resources.mjs modern`、`mcp-resource-templates.mjs modern` 均实跑 Electron exit0。双协议提示场景覆盖全部初始态、明确动作及竞态；二进制与资源模板回归确认共存。
- 唯一正常 commit hook（37346，`VITEST_MAX_WORKERS=1`）完整 exit0：ADR、E2E locator/scripts、lint/lint-staged、全仓 typecheck；core78文件1125 passed/1 skipped、desktop100文件917 passed/1 skipped、UI85文件1010 passed；最后 desktop/UI builds 通过。未绕过hook、未改timeout/断言兜底；此前独立legacy慢样本与复验如上，最终全测无失败。
