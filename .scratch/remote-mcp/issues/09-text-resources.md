# 09: MCP 资源浏览、附加与 agent 读取

**What to build:** 用户从任务输入区选择文本资源附加，agent 也可按权限发现和读取资源；任务保留读取当时的内容供模型使用及用户回看。

**Blocked by:** 03 工作区 MCP 配置发现、信任与隔离；05 2026-07-28 协议接入与自动识别

**Status:** done

## Acceptance criteria

- [x] 新旧协议按服务器能力提供分页资源列表，显示服务器及配置来源；用户能选择并附加资源到当前任务。
- [x] agent 可按需发现与读取资源，不自动把所有资源注入上下文；主任务和子代理仅访问所属范围内可用服务器。
- [x] agent 读取沿用读取类操作权限，MCP 工具仍遵守执行审批；设置页提供相应能力开关，禁用后不可绕过。
- [x] 附加及读取内容遵循上下文预算、截取及原次内容回看机制，返回错误保留明确原因；查看快照不重新读取远端。
- [x] 同 URI 在不同服务器/工作区不混淆；已附加内容固定当时版本，重启后回看不悄悄拉取新版本。
- [x] 分页和读取可有限重试；取消或停止后不将迟到内容注入已停止任务。
- [x] 以新旧协议服务验证用户附加、agent 读取、权限、隔离、长内容及重启回看，实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 05 → 09 衔接（2026-12-10）

- `McpManager.request(serverId, method, params, McpOperationOptions)` 是共同调用边界；已连接的现代/旧版 HTTP 以及 stdio 都走 `mcp/connection.ts`，业务入口不要创建 SDK Client 或自行添加 `_meta`/协议 Header。`states().protocol` 提供 era、实际协议版本和原始服务端 capabilities。无 tools 能力的资源/提示服务也可成功连接，不会发送 tools/list。
- 该方法原样保留 complete/input_required 的 resultType；旧版缺省被正规化为 complete，现代缺省或未知值拒绝。09 负责资源领域的结果校验/预算/快照与读取类审批；不能把 input_required 当作资源成功，13 将在适配器中接入 MRTR。
- 通用 request 不重试任何操作。现有连接发现 tools/list 只对传输故障最多重试一次；09 可为只读资源查询增加明确有界恢复，不能扩大为工具重放。HTTP 请求默认精确 endpoint + manual redirect；8 MiB 响应上限，取消以 AbortSignal 传播。
- `mcp-dual-era.test.ts` 使用真实本地服务检验资源/提示的共同调用形状及现代 Mcp-Name UTF-8 Header 编码；没有实现09 的资源产品入口。

### 03 → 09 衔接（2026-12-10）

- 能力归属必须使用实际 `record.workspacePath` / 子代理 `port.workspacePath`；bootstrap 的任务工具工厂现传上下文，`mcp-service.taskTools(builtin,path)` 解析全局与该目录的有效覆盖。不要从渲染器当前选择或 workspaceOriginPath 推断资源 owner。
- service 持有全局 manager + 规范路径的工作区 manager；新增资源 API 应复用同一有效来源/信任门禁，不创建绕过信任的连接。工作区 config.id 是路径+声明名摘要，全局 ID 是独立 UUID；资源 URI 单独不足以标识来源。
- 设置 `overview(path)` 返回 source/overridden 与遮蔽 workspace snapshot；无效/未信任覆盖不回退全局。实际调用/附加必须再次以宿主 owner 验证，不信任 renderer 回传的 source。

### 13 → 09 衔接（2026-12-11）

- 资源工具 `op(context)` 请转发 `elicit: context.requestMcpElicitation`；taskId/executorId/toolCallId 均取运行 context，manager.request 覆盖权威 generation（不沿用占位0）。没有运行 task/operation 的 UI 预览不弹表单并 decline，不能从当前查看任务推断来源。完整逻辑请求持有同一连接，MRTR续接在 adapter 内完成。
- manager 新增 `redact(text)` 宿主注入点；service 已把04当前/历史范围凭据 redactor 传给全局和工作区 managers。表单 message/title/description 遮蔽，敏感字段标识/enum/default 拒绝；host ID保持原样。不要将私有凭据列表传到 renderer。

### 09 完成记录（2026-12-11）

- 新旧协议通过同一 `McpManager.request` 资源入口实现显式分页与文本读取；用户在首条消息前及已有任务输入区选择资源并保存宿主不可变快照，选择/取消/恢复草稿不调用模型，只有手动发送才接受固定输入。显示服务器、URI 与全局/工作区来源。
- agent 按需使用 `list_mcp_resources/read_mcp_resource`，均为 readonly；不预先注入所有资源。实际 task/executor 工作区重新验证来源，拒绝未信任、失效、同名覆盖及异范围来源。资源能力按 serverId 与 canonical 范围禁用，旧定义及直接 IPC 不能绕过；原 MCP 工具 command 审批保持原路径。
- 文本捕获最多 1 MiB，超量明确 source-limited；单条输入最多 8 项，模型共用 8 KiB JSON 投影预算。消息独立保存 mcpResources；用户输入同时写入原次结果快照，以 taskId:ref 供主任务 read_tool_result 分页，其他任务/执行者拒绝；agent 读取沿用原有工具结果快照链。UI 原次展开与重启回看仅读本地固定内容。
- `.mcp.json`/全局来源与远端 URI 分开保存。同 URI 的全局/工作区服务器互不混淆；Worktree 首次发送仅允许宿主按实际 workspaceOriginPath 与该 draftRequestId 转移用户选择的固定数据，保留 originWorkspacePath，不转移信任、凭据或实时能力。通用跨范围引用拒绝。
- 只读传输错误最多恢复一次，拒绝/无效结果/取消不重试；signal 与宿主 operation owner 转发，关闭选择器或停止执行后迟到结果不能注入。资源调用采用执行设置的 MCP 调用超时；13 的活动时间/信息征询协调接缝已在其下游 Comments 标注，不自行实现表单。
- 已合并 04 集成 `dd670a3` 并重新 frozen install。远端名称/正文在 IPC 返回和快照写入前遮蔽已知凭据，含凭据的 URI/游标隔离而不重写；公开 service 回归覆盖恶意假凭据回显。
- 公开 service/SQLite/workbench 接缝覆盖双协议分页、版本固定、重启、同 URI 来源、主任务/子代理隔离、禁用、有限重试、在途配置变化保留原来源、在途取消、超长 Unicode、固定输入上下文预算及原次页权限。合并后相关 desktop 102 项通过，core 输入快照测试通过。
- 全仓 pnpm build 后实际 Electron mcp-resources.mjs 的旧/现代协议均通过：初始草稿信任门禁、列表分页、显式附加与取消、异工作区拒绝、未发送草稿重启零模型调用、手动发送、主任务/子代理读取与原次补页、能力开关 IPC/模型拒绝、已发送内容重启回看不重读远端。场景注册到独立脚本和 test:e2e:all。
- 二进制、资源模板/补全/订阅及提示模板分别保留给 10/11/12，已在下游票 Comments 记录公开接缝及边界；普通快照不自动更新。最终 normal hooks 的结果见提交与实现报告。

### 13 集成补验（2026-12-11）

- 已合并 13 最终集成 `12b4257`，并重新 frozen install。资源 op(context) 已转发 requestMcpElicitation；同一列表/读取及唯一传输恢复共用一个 McpOperationBudget，仅释放 helper 自建预算。每次发出新请求前再次同步验证实际工作区与有效来源，不因 watcher 通知窗口而绕过门禁，已发出结果保持原来源。
- 真实现代 HTTP 资源 input_required 先复现未转发表单的失败，再验证子代理 owner 对应的宿主回调、350ms 用户等待暂停250ms活动执行预算、接受后固定结果；无 owner 的预览不会调用交互回调，返回拒绝。复用预算同时暴露并修复现代连接在普通传输失败时错误中止 caller-owned budget 的整合问题；无效 schema/续接仍中止同操作的其他等待，adapter 不重放工具。资源公开边界9项、既有信息征询27项通过。

### 多输入预算补验（2026-12-11）

- 8 个长资源（含超长 Unicode URI）在 SQLite 重启后进入模型时，原实现只能显示首项，已先观察失败再修正：按剩余输入公平保留预算，过长元数据明确省略而不改写 URI，全部精确宿主引用始终可见；包含说明文字在内的附加区总量不超过8 KiB。已保存的正文及来源元数据不变，仍可原次分页补读。

### 最终验证（2026-12-11）

- 普通提交 `45dd6d1` 与后续预算修正 `02f0c9f` 均经完整 normal hooks；最终修正用 `VITEST_MAX_WORKERS=1` 执行所有检查，未跳过钩子或修改测试超时/断言：core 1068 通过、desktop 874 通过、UI 1010 通过，另有2个既有 skipped；ADR、E2E 定位/脚本对齐、lint、格式、全仓 typecheck 及 desktop/UI 构建通过。
- 最终新鲜构建的 `node packages/desktop/e2e/mcp-resources.mjs` 与 `node packages/desktop/e2e/mcp-resources.mjs modern` 均以退出码0通过，覆盖真实工作区信任、分页、初始选择及取消、草稿重启、显式发送、主任务/子代理读取与原次页、范围拒绝、能力禁用与固定内容重启回看。服务拒绝/取消路径的 IPC 诊断为场景预期。
- 默认并发检查曾遇到既有临时端口/5秒超时波动，原失败文件原样单独重跑分别7/7、3/3、30/30通过；随后完整低并发钩子通过。保留 `45dd6d1` 的普通后续提交历史，无 amend/reset/force。
- 06 后续合并需保留其逐声明 approved/shadowedNames，并按已在其 Comments 记录的逻辑来源/账号世代 token 约束跨请求恢复；10/11/12 的后续范围未混入本票。
