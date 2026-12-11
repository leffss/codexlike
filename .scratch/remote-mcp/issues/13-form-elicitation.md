# 13: 表单信息征询与任务归属

**What to build:** 服务器在任务操作中请求普通补充信息时，用户在任务中填写表单并接受、拒绝或取消，操作按相应协议继续。

**Blocked by:** 03 工作区 MCP 配置发现、信任与隔离；05 2026-07-28 协议接入与自动识别

**Status:** done

## Acceptance criteria

- [x] 新旧协议均可处理表单信息征询；字段渲染和校验覆盖所声明支持的 schema，不支持的 schema 明确返回错误而非假接受。
- [x] 显示来源服务器及主任务/子代理身份，按发起操作关联交互；无法可靠归属的请求不弹交互并明确拒绝。
- [x] 并发请求逐项呈现并独立回答，不能把某个任务/子代理的答案交给另一操作。
- [x] 模型及任务自动批准不能代答；表单仅用于普通信息，敏感凭据不经表单或模型上下文收集。
- [x] 接受/拒绝/取消均映射到对应协议语义；新协议输入续接和旧协议反向请求分别处理，不能作为普通断线重试。
- [x] 等待用户时暂停对应操作执行超时，任务或子代理停止后关闭交互，迟到回答不恢复执行。
- [x] 重启保留交互记录但不自动续跑调用，用户继续时重新发起必要交互。
- [x] 以新旧协议服务覆盖各答复、校验、并发、无归属、停止和重启；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 05 → 13 衔接（2026-12-10）

- 双版本判断与线协议集中于 `mcp/connection.ts::openMcpConnection`；现代使用独立 wire，旧版保留 SDK1.32.2 Client。`McpManager.request` 提供共同方法边界，`McpOperationOptions.owner` 已传入 taskId/subagentId/operationId/config generation；serverId 与范围由宿主 scoped manager 确定。请在适配器内增加交互协调，而非让任务/设置入口分支旧 Client/现代 wire。
- 目前两种协议均只声明空 clientCapabilities；没有表单协调器，绝不提前宣告 elicitation。现代 input_required 保留原字段返回，工具适配器明确报告尚未启用并停止，没有自动续接。13 需在此接管校验 inputRequests、回显/清除 opaque requestState、inputResponses 及有界续接，完成后才宣告支持。
- 旧 Client 在适配器内部创建；13 在内部安装 SDK handler，无法证明发起操作归属时明确拒绝，不能用入站 requestId 猜发起 toolCallId。stdio 探测使用负数 ID，旧 SDK 从非负数分配 ID；已实测迟到探测响应不碰撞旧 tools/list。不得取消这条隔离。
- 当前 wire 时钟仅覆盖实际远端请求；13 需应用层 active-time 管理并在等待用户时停钟。SDK 没有公开 pause/resume timeout；取消要关闭交互并阻止迟到回答，重启不可自动重放。
- 网络故障工具结果未知与协议续接分开；03 的工作区/服务器稳定身份与 task/executor/toolCallId 仍须由宿主传入，不能从模型参数或现代 requestState 推导。

### 03 → 13 衔接（2026-12-10）

- 实际执行 owner 已沿任务工具工厂贯通：主任务用 record.workspacePath，子代理用 port.workspacePath；执行 context 原有 taskId/executorId/toolCallId 必须继续传给协议操作，不以当前设置预览目录归属交互。
- 工作区 manager 与全局 manager 独立；config.id 绑定规范路径+声明名，工作区覆盖不继承全局连接/账号。新增 Elicitation 宿主 API 应携带服务器 owner + 操作 owner，未信任来源不能触发连接/登录/交互。
- 03 没有通用协议 request/operation owner 接口；05 将提供 request(serverId,method,params,McpOperationOptions)，按其交接接入，不将 UI 选择当作请求来源证明。

### 实现与验收记录（2026-12-11）

- 按已确认 public seams 做逐段 RED→GREEN：现代回调未触发、旧反向请求未接管、嵌套 schema 假接受、现代停止后等待未结束、凭据回显/枚举泄露均先复现，再通过对应实现。协议事实复核 [2026-07-28 Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)、[MRTR](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) 与 [2025-11-25 Elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)。
- modern 在单次 McpConnection.request 内按原方法/参数续接，新的 wire ID、仅当前 inputResponses、opaque requestState 精确回显并在新结果缺省时清除；最多16次续接。legacy 用单操作初始化通道证明归属，共享发现通道及无 host owner 回调者 decline。
- 扁平 schema 支持 string/number/integer/boolean、enum/enumNames/oneOf 单选、items.enum/items.anyOf 多选、required/default、数值/长度/选项数范围与 email/uri/date/date-time。未知关键字（含 pattern）、嵌套与非枚举数组、任意 additionalProperties 明确拒绝。凭据字段/提示拒绝；已知凭据在显示文字遮蔽，含凭据的字段标识/枚举/default 不改协议值而拒绝。宿主注入04的范围及历史凭据 redactor，不改 host ID。
- 通用 mcp-form 经原 controller 持久化、校验与取消；自动批准只处理 approval，form 不变成问答/模型用户消息。主任务两个执行分支与子代理都提供 host-only requestMcpElicitation；任务/连接停止取消等待，迟到答复不继续，重启仅恢复历史。
- McpOperationBudget 为同一逻辑操作累计 active time，等待人暂停不重置；现代有 budget 的 wire 不再另起固定计时器，独立发现/连接仍有界。06/07/14/15 已写下游 Comments；09资源接入只需转发 elicit，不复制资源功能。
- 最新集成基线已包含04（dd670a3），冻结锁安装已完成且合并未改变依赖。针对 MCP public-client 测试101通过；workspace typecheck / lint通过。一次全 core 在并发负载下出现9个既有 Git5s超时，原失败的2文件以 --maxWorkers=1 原样重跑40/40通过，未修改超时。

- 实跑完整 `pnpm build` 后 `node packages/desktop/e2e/mcp-elicitation.mjs`：modern、legacy 两轮均通过。覆盖主任务接受/拒绝/取消、提交校验、task auto-approval不代答、独立任务A/B切换与并发归属、双子代理逐项回答与双等待停止、主任务停止、强杀重启记录保留且网络/模型调用不重放；同场景校验配置凭据回显不进入表单显示。最后 public elicitation27项通过，包含外部提供 budget 在成功后仍由调用方控制的回归。

- 收尾呈现边界再走 Electron RED→GREEN：空字符串 enum/default 曾误用下拉占位值；改为本地 option index 与原协议字符串映射，提交保留显式空字符串。fresh pnpm build 后 modern/legacy 全场景再次通过，实测 oneOf 空值选择、多选默认/追加选择、boolean false 与整数默认值，并在已提交交互历史核对实际发送值。正常提交钩子首次全过：core1067+1skip、desktop864+1skip、UI1010，typecheck/lint/ADR/E2E脚本定位器检查与bundles均通过。

### 09 → 13 衔接（2026-12-11）

- `desktop/src/mcp/mcp-resources.ts` 的 op(context) 已转发 taskId、executorId→subagentId、宿主 toolCallId→operationId、signal；generation 目前占位 0，应由 manager 按活动连接世代覆盖。agent 读取为 readonly，工具结果进入既有原次快照链。13 的 context.requestMcpElicitation 可在此 op builder 转发为 elicit；不要把 input_required 当作读取完成。
- UI 的 mcp-ipc.ts 资源请求以 target.taskId 解析实际任务工作区；初始 draft 没有伪造任务 owner，不能弹无归属信息征询。请求取消以独立 AbortController 传递，关闭选择器/离开目标会取消，迟到响应不写入待发送输入。
- 列表/读取最多一次传输恢复；交互续接不应计入普通恢复或更换 operationId。宿主执行设置的 MCP 调用超时 resolver 已传给资源 helper，请合并活动时间协调器时保留实际动态设置。

### 09 集成结果（2026-12-11）

- 资源工具已转发 elicit 与真实 operation owner，逻辑资源操作/有界恢复复用同一 caller-owned McpOperationBudget。现代 adapter 普通传输错误不再中止外层持有的预算，使只读恢复可以使用剩余活动时间；无效输入/续接仍 abort 以清理并发等待。真实资源 input_required（子代理归属、暂停超时、无归属拒绝）与现有27项信息征询回归通过。

### 06 → 13 衔接（2026-12-11）

- `manager.retire` 会把旧 Entry 从活动映射移出并递增服务器代次；旧 Entry 只等 active lease 排空后关闭，新 Entry 可独立连接。`manager.request` 与工具 `execute` 的 lease 必须包住整个逻辑操作（包含所有 MRTR/inputResponses、人工等待与预算），不能按单个 wire request 获取/释放。
- 逻辑操作续接使用 lease 固定的 `held.connection`，不能重新 ensureConnection 或重新从活动 entries 取连接；owner.generation 取 lease 对应 Entry 的权威代次，不采信调用方提供值。旧操作的结果仍保留，配置更新不重放、不迁移 requestState。
- 主任务及子代理现在每次模型请求重新解析工具工厂，同时刷新 schema overhead；不要恢复为每消息或每委派一次快照。历史响应脱敏仍由 scope+历史秘密保护。
