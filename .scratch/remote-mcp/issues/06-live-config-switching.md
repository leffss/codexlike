# 06: 配置变化与运行中能力切换

**What to build:** 用户修改工作区配置后立即看到变化，受影响服务器停止接受新调用；已发出的操作保留结果，新配置确认后供任务后续请求使用。

**Blocked by:** 04 环境变量引用与工作区私有凭据

**Status:** done

## Acceptance criteria

- [x] 检测配置实质变化，立即标记受影响服务器并阻止其新调用；同一配置的无实质变化不重复索取信任。
- [x] 在途工具操作不被强制重放或丢弃结果；连接失败、配置删除或变为无效不切回全局同名服务。
- [x] 确认变化前不启动新进程、不连接新地址、不登录；确认后建立新能力集，下一次模型请求同步更新。
- [x] 更改地址或授权方不能沿用旧授权；旧连接在在途操作收尾后释放，不关闭其他工作区仍在使用的全局连接。
- [x] 主任务和子代理均执行相同切换边界，其他服务器及任务继续工作；无效配置可修复后重新确认。
- [x] 覆盖编辑、外部文件修改、删除、快速连续变化、拒绝确认及在途调用场景；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 03 → 06 衔接（2026-12-10）

- 工作区来源在 `workspace-mcp-store.inspect` 每次同步读取，service 的 `workspace(path)` 更新每工作区 snapshot，分别持有 manager；信任摘要/开关保存在 `mcp-workspace-state.json`，共享 `.mcp.json` 从不导入全局配置。
- 主任务工具工厂签名变为 `(context: {workspacePath}) => ToolDefinition[]`，manager 建 task 时绑定实际 record，冷估算也传 record；子代理工厂传 `SubagentHostPort`。agent-task/subagent 模型循环仍只在消息/委派开始捕获一次，06 必须覆盖每次请求边界。
- 03 执行包装防止跨工作区和已变化/未信任的工作区旧定义；没有 watcher，也没有 manager 在途调用排空。当前 trust/reject 会 close 工作区 manager，06 需替换为 generation/停止新调用/保留在途语义，并补全旧全局定义被新增工作区覆盖时的执行守卫。
- malformed 文件暂保守阻止全局能力，避免失效时静默 fallback；06 可保留已知声明名精确隔离受影响服务器，其他服务器应继续。不要将03关闭策略视为06验收已完成。
- `mcp-workspace.mjs` 已覆盖真实两个目录、全局同名覆盖、首消息前信任、主任务/子代理、相对 stdio cwd、拒绝、失效和四次重启；扩展运行中切换场景。

### 04 → 06 衔接（2026-12-10）

- `createWorkspaceMcpStore({dir,safeStorage})` 现在持有 owner-scoped 私有凭据。`prepare(path?)` 是可等待的解密加载屏障，`inspect(path)` / `taskTools` 仍同步：未加载或损坏的引用关闭接入，不能异步偷跑加载后以旧值或全局值继续。
- `WorkspaceMcpDeclaration.config` 是仅主进程使用的解析后运行配置；`displayConfig` 保留 command/args/url 声明并遮蔽 env/headers。service 的普通 overview/reconnect 返回声明配置，不能直接 spread 运行配置到 IPC。digest 继续绑定原文件与解析后配置，凭据/环境值改变会使原信任失效。
- `setSecret/removeSecret(name, ..., workspacePath?)` 仅作用所属范围；04 修改后先关闭对应工作区 manager（全局改动关闭全局 manager）。06 应将这处收口为受影响服务器失效、保留在途结果的统一机制，04 不宣称已经实现文件 watcher 或在途调用保护。不得因秘密更新关闭不相关服务器。
- `redact(value,path?,preserveIdentity?)` 保留历史解析值以遮蔽迟到响应；视图使用 `preserveIdentity=true` 保留 host id/digest/path，模型内容与执行结果使用完整遮蔽。不要把短凭据的字符串替换应用到信任挑战或服务器 ID。
- 新 `mcp-secrets.mjs` 通过真实 Electron UI 覆盖首次消息前缺项、A/B 同名不同秘密、更新/删除、禁止全局回退、stdio/HTTP 调用及 DPAPI 重启；`mcp-workspace.mjs` 的主任务/子代理范围回归仍保留。

### 13 → 06 衔接（2026-12-11）

- `McpConnection.request` 是**完整逻辑操作**边界：现代 MRTR 循环与人等候均在同一次调用内，保留同一连接；旧版独立初始化的 operation-owned channel 也直到同次调用结束才关闭。租约必须包住整个 manager.request / tool.execute，而非单个 wire POST，不能把旧 requestState 带到新连接。
- `McpManager.request` 为 owner 覆盖当前 entry.generation；资源票09的 generation:0 占位不作权威来源。工具旧定义仍用捕获 generation 防止新操作使用失效定义。06 的退休连接须等完整逻辑操作收尾，再 close；直接 close 会中止该连接所有表单。

### 09 → 06 衔接（2026-12-11）

- `mcp-service.resourceSource` 是新增资源的有效来源门禁；`mcp-resources.request` 在每次 manager.request 前再调用 available，读取已发出后不复查/丢弃完成内容，attach 在发出前固定来源元数据（真实在途配置失效测试覆盖）。06 合并时请将选择声明的信任判定适配 declaration.approved，并将 snapshot.shadowedNames 纳入全局屏蔽，保留未变化声明的资源可用性。输入区 picker 的工作区来源可用性也需采用选中声明的批准状态，不以整个 workspace.trusted 误撤下未变化资源。
- 同一逻辑资源操作持有 McpOperationBudget，包含一次允许的只读传输恢复、form等待与续接；manager 覆盖权威 generation。已附加内容与实时能力独立，配置变化不得改写历史快照。

- 外层只读传输恢复会再次调用 manager.request，而单次 manager lease 只跨一次 request/MRTR。06 新的 retire/drain 生命周期下须为整个资源逻辑操作固定来源/配置/账号世代 token；重试前若声明、地址、账号或世代已改变，明确拒绝恢复，不可切换到新确认来源后仍标为旧来源。09 当前集成公开 state 尚无稳定世代 token，现阶段替换会关闭/中止旧 budget；06 合入时应在新增 token/lease 边界实现并测试此项。

### 实现与阶段验证（2026-12-11）

- 已确认 MCP store/service、真实协议 peer 与 Electron seams，逐段 RED→GREEN 覆盖语义信任（空白、对象键及服务器键顺序）、旧全局定义被新工作区覆盖、受影响服务器隔离、拒绝变化后稳定服务器及开关继续可用、删除未信任覆盖项后重启仍不回退，以及全局秘密写入后异步解密 reload 期间旧调用不得发出。
- `McpManager.retire` 为代次退休/排空边界；新操作同步失效，旧逻辑操作持有 lease 到完整 request 返回。替代 Entry 可独立建立；旧结果不丢失、不重放。全局配置编辑、秘密更新/删除及工作区变化共用 affected-only 退休，未变化服务器不关闭。
- 工作区根目录 fs.watch 检测外部/原子文件修改；service.subscribe → IPC → 设置页通知刷新。同步 inspect 与 execute 守卫覆盖事件派发前的调用；持久 shadows 隔离删除项。trust digest 使用稳定 JSON，逐服务器 approved 绑定解析后配置；变化中的其他已批准声明保持可用。
- 主任务及子代理在每次模型请求重新解析工具表，并同步更新 schema overhead。主任务同一消息和子代理同一次运行均有公开模型输入/持久结果断言。
- 合并13后新增真实 stdio modern/legacy 组合验证：旧操作等待表单时换代，替代操作独立拒绝、旧操作接受后完整返回；代次为[0,1]而不采信调用方999，旧 requestState 只留原 wire。MCP/elicitation 61项、主/子运行循环81项、desktop MCP38项针对性测试通过，core/desktop typecheck通过。
- 初次06实现已先全仓 pnpm build，再实跑 `mcp-live-switch.mjs`（legacy、modern）、`mcp-workspace.mjs`（legacy、modern HTTP+modern stdio）及 `mcp-secrets.mjs`（legacy、modern HTTP）。覆盖在途 main/child URL切换、同消息/同child下一请求能力刷新、原结果保留、不重放、稳定服务器继续、外部变化前不连接、快速无效→修复、删除、原有拒绝/初始态、两工作区隔离与真实 DPAPI重启。
- OAuth 实际账号/授权方发现属于07/08；06以 scope+config 连接隔离与 onConfigurationInvalidated 接缝阻断旧身份复用，07新增授权方字段须进入 runtime config身份，不能把本记录当作OAuth登录验收。下游07/13/15 Comments已落盘。最终组合分支正常hook及合并后Electron结果待收尾追加，不将阶段记录代替最终验收。

- 合并09首个已提交实现后，modern/legacy gated资源回归先复现「变化文件使稳定服务器资源也被整体阻止」，再复现「旧读取断网后以新地址重试」。`resourceSource` 改为逐声明 approved+持久shadow屏障；`McpManager.generation(id)` 作为仅宿主的配置代次，资源恢复固定原 manager+generation，代次变化明确失败而不向替代账号读取。稳定资源可在新配置等待信任期间继续；新的独立读取可使用新地址。相关资源测试11项、desktop typecheck通过；09对共享budget的传输错误保留与仅有限readonly重试继续保留。

- 正常hook首次检出浏览器开发桩未补 mcp.onChanged/IPC别名，现已补齐，契约24项通过。后续hook命中本机随机HTTP端口抖动；诊断缩为31ms public-client反例，OS分配10080时 Node fetch报bad port、服务端请求数0。HTTP MCP测试夹具仅在本地分配阶段跳过fetch禁用端口范围，同一复现变绿、dual-era33项通过；未改变产品请求重试、任何超时/断言/跳过，throwaway probe已清理。

### 最终组合验收（2026-12-11）

- 最终合入09/13集成基线 `7c11d4c`，源实现以正常提交 `24dc2ca` 保存；正常hook全部通过：Agent Core 1077通过+1原有skip（77文件），desktop 882通过+1原有skip（98文件），UI 1010通过（85文件）；ADR、E2E脚本/定位器、lint、格式、全仓typecheck及桌面/UI bundles均通过。仅保留已有React refresh、Zod注解和bundle大小警告。没有新增skip、调整超时或跳过提交检查。
- 源提交后再执行全仓 `pnpm build`，随后实跑 `node packages/desktop/e2e/mcp-live-switch.mjs` 与 `MCP_HTTP_ERA=modern` 变体，两者均exit0；main/child在途期间外部改URL、确认后同一运行的下一模型请求更新、旧结果保留且不重放、稳定服务器继续、快速无效→修复与删除均通过。
- 同一最新构建下实跑 `node packages/desktop/e2e/mcp-resources.mjs legacy` 与 `modern`，两者均exit0，资源选择/附加/分页/取消/启停、范围拒绝和重启恢复断言通过。拒绝/取消/禁用分支输出预期诊断；modern关闭期另有既有git:status statement-finalized日志，未影响资源断言或退出码，未在06扩展修复该退出链路。
- 先前记录的workspace与secret legacy/modern Electron结果仍保留；组合资源generation回归、完整逻辑操作表单等待代次回归及每模型请求main/child刷新均包含在最终全量通过集内。07/13/15接缝说明已写Comments；OAuth真实登录/刷新与真实SaaS覆盖继续由07/08/15验收。
- 两个本会话autostash（63847443、b596b923）按完整SHA核对后清理，07/09的其他stash不动；临时诊断probe已删除。最终验收满足本票六项条件，状态置done。
