# 15: 完整接入验收与真实 SaaS 验证

**What to build:** 用户可在同一应用中组合使用完整 MCP 能力，工作区和账号边界、执行审批以及中断恢复保持一致；提供可复现的验证记录和真实服务覆盖说明。

**Blocked by:** 06 配置变化与运行中能力切换；08 OAuth 刷新、退出与重启恢复；10 二进制资源附件与模型适配；11 资源模板、参数补全与订阅更新；12 MCP 提示模板选择、预览与发送；14 URL 信息征询与外部流程续接

**Status:** done

## Acceptance criteria

- [x] 对照已确认规格逐项记录验收结果，前序各票先完成自身验证，本票聚焦组合路径与遗留缺口，不替代前序验收。
- [x] 本地可重复服务覆盖新旧协议、stdio/HTTP、JSON/流式响应、静态凭据/OAuth，以及 Tools、Resources、Prompts、form/url 信息征询。
- [x] 组合验证两个工作区、全局同名覆盖、主任务/子代理并发、工具及能力开关、各审批模式、配置变化和账号切换不互相污染。
- [x] 覆盖 OAuth/信息征询等待中停止、刷新与退出竞争、断网结果未知、订阅重连、强制退出和重启；无自动重放、无迟到恢复、无静默上下文替换。
- [x] 启动就绪与队列恢复在需要登录、服务失败或未受信任配置时不无限阻塞，也不绕过信任或发起无人确认的浏览器流程。
- [x] 凭据、OAuth token、表单敏感内容及原始错误的脱敏和持久化边界得到组合验证；自动测试只用假账号和本地授权服务。
- [x] 运行相关完整构建、测试和 Electron E2E，直接记录退出码与覆盖结果；修复失败后再验收，不把未跑项目标为通过。
- [x] 执行真实 SaaS 接入验证，记录服务、日期、协议、认证、能力与成功/失败结果；真实服务缺少某能力不能用本地结果冒充真实覆盖。
- [x] 真实验证如缺少账号或用户授权，明确列出待人工步骤及未完成验收，保持本票未完成；不得自动注册、付费或使用未经授权的个人账号。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 07 → 15 衔接（2026-12-11）

- OAuth 登录的本地协议夹具是 `agent-core/tests/mcp/fixtures/oauth-server.mjs`；`mcp-oauth.test.ts` 验证双协议客户端、PKCE/resource、严格 metadata issuer 与 callback state/iss/精确路由、OIDC issuer 扩展、注册/预注册、403 scope 续接、范围隔离、人等候停钟、任务/子代理停止和晚到回调。desktop 同名测试经公开 service 验证全局共享/工作区同名覆盖隔离、加密独立命名空间、损坏/不可用不覆盖、返回内容脱敏。
- `pnpm test:e2e:mcp-oauth`（先全仓 build）是双协议 Electron 场景：设置登录/DCR/预注册秘密输入、拒绝/取消、本机回调、任务调用、主任务与子代理停止、双工作区并发账户。`MCP_OAUTH_REAL_BROWSER=1` 的本地服务登录已在真实 Windows 系统浏览器完成；常规回归捕获本地授权 URL 后由夹具完成授权，不能把捕获路径声称为真机打开证据。
- CIMD 只接受用户实际配置的已托管 HTTPS 文档 URL（匹配 client_id/client_name/固定回调），没有虚构公共客户端身份；未配置时按预注册 / DCR 支持情况走可用路径或明确提示缺少 Client ID。自动测试不注册真实个人账号，不验证真实 SaaS OAuth、刷新/退出/重启恢复（后者归 08）。
- 07 核对的主规范：[Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)、[Discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery)、[Registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)、[Security](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations)。本地 SDK 仍为 1.32.2，应用承担严格 issuer/iss 检查和 Headers 分流。

### 13 → 15 衔接（2026-12-11）

- 新旧 form 已有真实 stdio 协议夹具 `tests/mcp/fixtures/elicitation-server.mjs` 与 public manager 测试 `mcp-elicitation.test.ts`；覆盖接受/拒绝/取消、owner/并发、未知 schema、安全无 owner decline、迟到答复、停钟保留已用执行时间与 MRTR 最新 state/input key 续接。`mcp-elicitation.mjs` Electron 同时跑现代与旧版，主任务、双子代理并发、停止、强杀重启不重放。
- 声明支持有界扁平 object：string/number/integer/boolean、enum/enumNames/oneOf 单选、items.enum/items.anyOf 多选、required/default、数值/长度/选项数范围、email/uri/date/date-time。未知关键字（含 pattern）、嵌套、非枚举数组、任意 additionalProperties 明确拒绝；不宣称完整 JSON Schema。凭据名称/标题/说明及明显凭据 message 拒绝；UI 提示仅填普通信息。
- 09 的资源工具 op(context) 还需 `elicit: context.requestMcpElicitation` 才可接入任务表单；generation 由 manager 权威覆盖。UI 资源预览没有运行任务 owner 时应拒绝，不能从当前选中任务补归属。本票没有复制资源/认证实现。

- 表单 Electron 现还实测 oneOf 空字符串 enum/default 不与占位项混淆，多选默认及追加选项、boolean false/整数默认值，并核对提交后的只读历史真实值；同场景 modern/legacy 均过。新增字段应沿同一真实填写/提交路径扩展，不能只查 DOM 属性。

### 06 → 15 衔接（2026-12-11）

- 新 `mcp-live-switch.mjs` 可用 `MCP_HTTP_ERA=modern` 或默认 legacy 运行；真实 Electron 中保持 main/child HTTP 操作在途，经设置页确认外部 URL/工具表变化，验证同一 main 消息和同一次 child run 下一模型请求更新能力、原结果保留、不重放、稳定服务器继续可用、快速无效→修复及删除通知。已纳入根/desktop scripts 和 desktop `test:e2e:all`。
- `mcp-workspace.mjs` 保留两目录、主子代理、相对 stdio、初始拒绝/信任和重启回归；`mcp-secrets.mjs` 保留真实 DPAPI 更新/删除/重启回归。service/client 单测还覆盖 affected-only 秘密更新、连接代次排空、发现中取消、同名全局调用守卫及未信任覆盖项删除后重启不回退。
- watcher 是目录级 `fs.watch`（兼容原子文件替换），执行/工具发现入口同时同步 inspect 兜住 watcher 事件到达前的调用。工作区信任采用语义 JSON 摘要，保留数组顺序、忽略空白及任意对象键顺序；变化文件中仍匹配已批准 runtime config 的服务器保持可用，拒绝新变化不撤销未变化服务器。
- 已观察名称以本机 `shadows` 持久化：删除声明/文件不会恢复同名全局工具。全文件语法无效时，已知覆盖名被隔离，其余全局服务继续；从未成功解析且无法识别覆盖名的全文件错误保守阻止该工作区全局能力。OAuth 实际登录/刷新与授权方字段归07/08，06只提供 scope-aware invalidation 接缝，不能据此宣称 OAuth 已验收。

- 06×09组合新增 `mcp-live-resources.test.ts`（modern/legacy）：首次只读请求在途，稳定服务器仍可读，修改/信任目标后才释放旧连接传输错误，原操作明确失败且新地址未收到重试，新独立读取成功。资源服务捕获宿主manager/generation并在外层有限重试前复核；不能仅依靠每次manager.request内的lease，否则两次调用之间仍可能迁移地址/账号。

### 11 → 15 衔接（2026-12-11）

- 新增实际 Electron 入口 `pnpm test:e2e:mcp-resource-templates` 与 `pnpm test:e2e:mcp-resource-templates:modern`；两者都先全仓 build，亦纳入 desktop `test:e2e:all`。场景包括首次发送前模板分页／补全竞争、取消读取、不支持订阅来源、内容／列表更新、显式新快照替换、已发送历史只向下次输入附加新版本、重启固定内容与关闭订阅；fixture不会使用个人账号。
- 核心监听接缝验证现代POST SSE／stdio ID分流与旧SDK通知。订阅初始握手有界，之后由 owner scope 信号取消；取消／离开输入区目标／禁用资源或订阅／配置或账号代次失效后回收。断线恢复有界，不能复用工具30秒预算当监听存活时间。
- URI模板和补全值可能回显凭据：模板／URI／分页标识不安全时排除或拒绝，completion候选不重写后拿去读，subscription metadata不透传IPC。新版本提示不读内容、不请求模型，用户点击才使用09 attachResource生成新ref，原快照及历史消息仍固定。

### 10 → 15 接入边界（2026-12-12，最终验收结果见 10 票面）

- `McpResourceAttachment.binaries` 独立保存 MIME、原始 base64、实际字节数及已验证 PNG 的图片上下文配额；`content` 继续只表示文本。普通附件仅安全 PNG 进入静态 `img data:` 预览及明确支持图片的模型，其余 MIME 包括 HTML/SVG/PDF 只展示元信息与不支持/未读取限制，绝不执行服务器代码或自动打开外部内容。
- 模型能力由 provider/model 的显式 `ModelEntry.imageInput` 保存；设置模型项的 `provider-model-image-input-<id>` 勾选确认，未声明默认不支持。能力和预算在实际 `sendMessage` 及已存历史重建时重新计算，不能将 picker 时的选择或历史 `modelInput` 作为当前模型已读证明。历史消息的 `modelInput` 记录的是该条最初发送采用的模型与投影状态，当前请求另行重算。
- 每资源至多 1 MiB，二进制超量不截断伪造；最多 8 个 contents/单消息 8 个快照。文本和二进制元信息继续共用 8 KiB 投影；图片编码载荷另共享 2 MiB 上限；模型输入共享当前实际模型上下文窗口四分之一、至多 256K token 的保守图像预留，依据验证后 PNG 尺寸估计并进入原有图片上下文用量估计。这不是跨 provider 的精确 token 计数，也不把 base64 当作文本 token。PNG 解码被限制在 400 万像素，检查签名、块边界、CRC、IHDR 与解压扫描行长度/过滤类型。
- 复用 09 的实际工作区来源、私有凭据遮蔽、固定 snapshot refs、Worktree 草稿转移及 06 generation。二进制快照重启仅回看本地固定 bytes；`read_tool_result` 的文本页仅回元信息，不把 base64 伪装文本或宣称已读取二进制。agent `read_mcp_resource` 同样明确仅返回二进制附件元信息，引导用户显式附加后使用受支持图片。
- 组合验收需保留 11 的资源模板/更新提示/显式替换与本票 `McpResourceContent` 共存；已发送图片历史不自动更新，替换仅影响后续用户输入。picker 视口定位修复用于覆盖附件/历史提示展开后仍能操作关闭和选择的实际流程。

- 10 最终证据：合入 `3f6da0d` 后，功能提交 `f843ced` 正常全钩子退出码 0，core 1109/desktop 903/UI 1010 通过，另 2 既有 skipped；binary、templates、text resources 各 legacy/modern 六条实际 Electron 场景均退出码 0。细节和既有并发断言的严格 ID/归属修正见 10 票面最终记录；不修改产品调度或放宽测试。应用支持仍为安全 PNG，其他格式仅元信息。

### 08 → 15 衔接（2026-12-12；已完成）

- OAuth 生命周期仍由 core `createMcpOAuth` 与 desktop 独立加密 vault 负责。`authorization/httpFetch` 静默验证/刷新，按 scope/server/精确 URL/issuer 保存；同一旧 access token 的刷新单飞、refresh token 轮换（未返回新值则保留旧值）。共享刷新独立有界，每个任务等待者仍可按自己的 signal/budget 停止，不能因为首个任务停止而取消其他合法等待者。
- 选择记录的 `authorized` 完成标记及 SHA-256 `configurationHash` 共同控制重启恢复。hash 只含实际认证材料（URL、authMode、排序后的 runtime Headers），忽略显示名/能力偏好；同 URL 租户 Header 或命名秘密解析值改变后不能重启发送旧 token。秘密不写入 hash 明文或普通视图。登录先记未授权 issuer 索引、后写身份秘密、最后完成选择，中断不会产生 logout 不知道的孤立 issuer 记录。
- `logout` 先同步 `replaceIdentity` 退役 OAuth/manager 代次，再持久化无秘密 loggedOut intent 和清理索引，逐个原子覆写当前 scope/server/URL 全部已记 issuer 的 token/client/clientConfig 秘密，最后收口 tombstone。清理中断后重启不恢复，重试可继续清除；保存失败必须报错，不显示退出成功。异步加解密完成后的原子写前仍检查同一代次，旧 refresh/回调不能复活账号。退出同时清除预注册客户端秘密，之后需重新配置时由登录缺项提示引导。
- 同授权 refresh 不换代次；交互登录可能切账号，经 `onIdentityReplaced` 退役旧 manager。明确认证拒绝且没有旧 requestState/inputResponses 的未执行请求可以仅让其合法 owner 采用新 OAuth 代次，新账号此次生成的 state 可正常续接。已有旧 state 只能同授权 refresh，不能交互换账号；legacy reverse response 也不能因 401 换账号。其他 owner、09 外层普通只读重试、11 旧订阅与迟到补全不能跟随新账号。
- `onAuthorizationReady` 在完整持久化并通过 owner/generation guard 后，仅让对应范围宿主做有限非交互发现以恢复新工具库存，不重放旧调用/订阅。core/desktop OAuth 测试现分别 36/12 条通过，含双协议实际 OAuth 账号替换 × resource retry/watch/completion；旧 metadata 迟到不失效新账号、token exchange/logout 和 vault 异步加密/logout 均有公开边界覆盖。仅该 owner 的私有 OAuth 代次更新，逻辑操作应保持同一个 owner 对象；不要把其他旧 owner 或 manager 监听迁移过来。最终验证详见 08 票面。
- `mcp-oauth.mjs` 保留新旧 HTTP 设置/任务/子代理/双工作区流程，新增静默轮换、真实进程强杀后凭据恢复且不重放在途调用、UI 退出和重连只报需要登录。设置 testid 新增 `mcp-oauth-logout`，`mcp-oauth-login` 文案为“登录 / 重新授权”；取消一场换账号登录已退役旧库存，下一独立场景需显式设置登录，不能把取消过的原操作恢复。最新 material 指纹和 integration `3645242` 上的双协议 Electron 最终重跑已完整退出 0。自动场景只用本地假账号，不代表真实 SaaS OAuth/订阅覆盖。

- 08 最终证据：功能提交 `54be86c` 正常全钩子退出 0，core 1124/desktop 910/UI 1010 通过，另 2 既有 skipped；targeted core 111/desktop 41、全仓 build 及现代/旧版 OAuth Electron 均退出 0。原 legacy live-resource 5s 波动的失败、原断言复验与低端口分配 setup 计时事实保留在 08 票面；本票没有放宽超时/断言或修改原安全端口策略，公共夹具优化由 14 统一收口。

### 12 → 15 提示模板接入（2026-12-12，最终 normal hook 待补）

- 用户专有 `McpService.listPrompts/previewPrompt/setPromptsEnabled` 与 IPC `prompts/previewPrompt`；不提供 agent prompt 工具。`completeArgument(ref/prompt)` 独立校验 prompts preference 及 prompts/completions 声明，禁用资源不会禁用提示，禁用提示不能借资源开关绕过。
- 宿主快照新增 `kind: prompt`/`promptName`，通过原 `mcpResourceRefs` 共享草稿、队列、任务持久化、Worktree 显式 draftRequestId 转移、8 KiB 模型投影和 read_tool_result 原次补页。子代理无用户快照补页权限。binary 投影共存；提示快照排除 resource read/subscribe/watch。
- `McpPromptPicker` 首条消息前/已有任务入口相同，来源列表与分页不取正文；用户选取和参数补全后主动预览，确认只附加固定 ref，空草稿预填可见可编辑短指令，手动 Send 才启动任务/模型，既有文字不覆盖。取消不改草稿、不启动模型。
- 文本和嵌入文本资源含 URI/MIME 呈现，角色在用户输入正文中保留，拒绝 system/未知角色，不能修改真正任务/system 指令。超过 1 MiB、图像/音频/二进制/未知块明确拒绝完整发送，不静默丢弃；原次内容重启不重新获取。
- 目前在 integration3645242（含10+11）之上：desktop prompts/resources/live33 tests、core dual-era/snapshot37 tests、UI typecheck、changed-file eslint exit0；全仓 build99822 exit0 后 legacy59776/modern44477 Electron 提示模板场景 exit0。最终08共存merge和正常hook结果待12完成记录补齐。

### 12 完成证据（2026-12-12）

- 12 feature `03018cf` 已基于 integration3437809 吸收08/10/11并完成。最终build56661后提示双era与binary/templates现代 Electron均 exit0；正常hook37346完整 exit0（core1125/1skip、desktop917/1skip、UI1010、typecheck/lint/build全过）。12所有AC已勾选，原次ref、独立prompt偏好及用户显式动作边界见12票面与上方handoff。
- 15应使用最终应用路径另行记录真实服务协议/认证/声明能力及实际请求结果；上述本地协议与Electron证据不替代真实SaaS验证。14后续修改客户端能力元数据时保留prompts/completions，并与elicitation form/url声明并存；不要把prompt kind加入resource watch/subscribe。

### 14 → 15 URL 信息征询接入与证据（2026-12-12）

- host-only McpElicitationInput 新增 mode=url，交互 kind=mcp-url；McpElicitationResponse 的 inspect 仅用于宿主检查，绝不作为协议回答。主任务/子代理仍复用13 owner、lease、budget、controller。UI testid：mcp-elicitation-url、mcp-elicitation-target、mcp-url-inspect/accept/decline/cancel；原source/count/stop不变。URL原始目标仅在当前操作内存，记录只含origin/脱敏说明/状态；检查native dialog只展示完整目标，最终独立确认才导航。
- modern MRTR 使用原方法/参数与精确opaque requestState、仅当前inputResponses，最多16次；相同URL后续人工继续不会重新开页。legacy单操作通道按elicitationId接complete，未知/重复ID忽略；只有 -32042 所明确未完成的协议请求，在已同意的外部流程完成通知或人工继续后才能原请求续接。普通断线/结果未知不重放；停止、重启或迟到答复不能复活owner。最终server result决定成功/失败，native launch不是成功证明。
- secret-bearing path/query/fragment、原target及nonce的说明/结果/错误/JSON业务键回显均遮蔽；MCP结构键和枚举保留，wire身份与opaque state不改。browser opener没有MCP Headers/应用凭据；普通form仍不收密码/令牌。core协议与desktop service用例覆盖双era、拒绝/取消、并发/无owner、等待停钟、失败、stop/late回答以及工作区覆盖，详见14票面。
- 真实系统浏览器证据：MCP_URL_REAL_BROWSER=1 node packages/desktop/e2e/mcp-url-elicitation.mjs（57689）两era都exit0；local adapter关闭、生产shell.openExternal打开本地fixture，只有实际browser UA才完成。标准场景99926在最新integration51b96b6上双eraexit0，覆盖main/child/两任务、强杀恢复不重放/不重开、模型与持久文件无private nonce。native用例不依赖真实账号；不能将其写成真实SaaS OAuth或URL能力覆盖。
- 新增现代组合入口：node packages/desktop/e2e/mcp-mixed-elicitation.mjs。在最新08+12集成上exit0：401人工确认重授权 → 普通form + 私有URL → 原state/两inputResponses → 最终结果，并检查外部页面无MCP bearer/X-Private、历史与模型无nonce。client组合另测首次合法新账号owner、旧state禁止交互换账号、同授权refresh可续接；逻辑轮次始终保留同一个owner对象。旧版URL与OAuth各自双era真实服务/Electron场景已过，不把这个现代MRTR组合冒称旧版MRTR覆盖。
- 测试夹具端口边界已统一到 tests/safe-listener.mjs（.d.mts声明），browser旧路径转发同一完整WHATWG bad-port set；HTTP/OAuth/URL与PKCE内联服务复用。7777一次listen、10080重分配的OS spy先红后绿，已有10080 public-client recovery保留。替代广泛 >10080 排除，解决08计时观察到的有效低端口反复丢弃；没有改生产逻辑/超时/宽松断言。
- **待15明确判断的退出日志**：fresh pnpm build15603后执行 node packages/desktop/e2e/mcp-mixed-elicitation.mjs（首轮工具chunk1c6e48，exit0），打印现代混合业务通过后，在finally调用closeApp时主进程记录 Error occurred in handler for 'git:status': Error: 读取 git 状态失败：statement has been finalized；cause code=ERR_INVALID_STATE。原stack位于desktop/dist/main.cjs的 Object.listTasks(43091)、Object.list(48776)、git refresh(81856)、handler(81670)；这只是当次bundle偏移，实际入口应从git:status处理器及TaskPersistence关闭次序追踪。此场景会在重授权ready后有限发现、完成同一逻辑操作，随即关闭应用。未确定为既有问题，也未因业务exit0将其排除；15需判断是否本次改动引入/暴露退出资源清理竞争并处理。原profile与fixture均为临时目录/本地假账号，日志中无private target。

- 14合流后追加验证：mcp-oauth-url.test.ts 的现代HTTP外部服务在owner停止后仍可完成页面，迟到页面完成/accept不增加tools/call；mcp-url-elicitation.test.ts 双era公开request验证structuredContent业务键中的原target与nonce不泄露。两文件3821共30例exit0。最终相关Electron URL99926、form72908、OAuth50750、prompts37211均双eraexit0，现代mixed入口exit0。功能提交 `718cb5ac787b3b25acd60dadee3636d61d50439c` 正常完整pre-commit96771已exit0：core1166/1skip、desktop919/1skip、UI1010，ADR/locator/scripts/lint（0errors/10既有warnings）/typecheck及最终desktop/UI build全部通过。14所有AC已勾选并置done，基线包含最新integration51b96b6；没有hook bypass。

### 15 最终组合验收（2026-12-13）

- 产品提交`440e59e3c4b112b1a55dd95d4f061a71a86de782`已完成正常完整hook（84909）exit0；core1166/desktop927/UI1010通过，另两个既有skip。定向7文件74项exit0；fresh全仓build67258 exit0后，13个相关Electron进程串行全部exit0（runner20314），其中URL/form/OAuth各包含双era，其余prompts/binary/templates/live显式legacy+modern。
- 逐规格通过/限制、实际命令/退出码、原始red与修复green、静态/命名/OAuth JSON key与宿主身份脱敏、A/B主子并发和账号/偏好边界、实际启动屏障与两类持久队列组合见[完整验收记录](../acceptance.md)。不会以service.execute的mode字段冒称实际审批决策；任务审批仍由已有core task和实际Electron覆盖。
- 新组合发现并修复：OAuth秘密误伤宿主路径/前缀；工具schema JSON键（含static Header）泄露；持久队列固定快照被当前来源门禁阻断。队列例外只在宿主已接受的source=queue内部按实际workspace读本地内容，IPC新send、异workspace任意ref和未信任read继续拒绝，不授予trust/账号/工具权。
- 最终应用UI真实匿名Cloudflare Documentation和Microsoft Learn（78946）在2026-12-13 06:41:17 Asia/Shanghai，均协商modern2026-07-28，分别发现当前schemas并实际任务各一次只读search成功。产物SHA256、声明能力、请求/结果及未验证项见[真实服务验收](../real-service-acceptance.md)。无个人账户/token/注册/付费；自动测试只使用本地假账号。
- AC9为条件项：选定匿名公共只读范围无需额外账户或授权，阻塞条件没有触发，无待人工步骤。真实SaaS OAuth、旧协议、Resources/Prompts操作、subscription、binary、form/url均未验证，明确保留覆盖限制；不将本地fixture冒充真实能力。
- mixed关闭期Git finalized诊断已证实对应既有基线路径，并在最终业务通过后再次观察；保留日志与祖先证据，按编排范围决定不在本票扩展无关Git生命周期重构。独立Standards/Spec最终审查由后续fresh审查者完成，本票不代作该审查。

### 独立审查修复补充验收（2026-12-13）

原审查 HEAD `8767adfb38981829a6e2e52d85bc8905254acdec`，最终产品修复 `1f97f75f800bbeddc5cec7de4a8ff78ff37beb2b`（前置产品提交 `c91573411a3081e0bc62f021928694d66c7cda0e`）。Standards 原判断性 Duplicated Code 与 Spec 原P1、各自修复、原审查者只读复核、全部原失败/复验及协议限制分别保存在 [review.md](../review.md)，不以实施者测试替代独立审查。

- legacy stdio 与 HTTP 的真实 stateful create→use 保留同执行者对象；main/child 不共享对象。公开 AgentTask 与真实 Electron 均覆盖主任务跨消息继续，双子代理真实调用保持独立。
- 独立 executor lifetime 的 pre-abort / queue-abort、stop 与 queued 零发送、同执行者当前 owner/预算、容量不驱逐、manager/config/account retirement 的 first-dispatch fence 均覆盖。已发出旧操作保留结果；尚在队列或 initialize 的旧操作明确 not-sent；合法首次401仅同 owner 引用可继续，克隆与后续普通空-entry retire 均拒绝，旧 state/response 不跨账号继续。
- 共享 host identity 恢复函数替代两套递归，原静态/命名/OAuth 凭据、schema/key/URI/cursor 及 workspace/host identity 边界断言保留。
- 正常完整产品 hook41165 exit0：core1182 +1既有skip、desktop928 +1既有skip、UI1010，ADR/locator/scripts/lint（10既有warning、0error）/format/typecheck/bundles 均过；字面全仓 build3842 exit0 先于9个最终 Electron 进程，runner12006全部exit0，详见 review 命令表。中间hook14124曾仅因既有UI Escape单例exit1；原文件单次6/6、最终全量1010原样复验均exit0，无timeout/skip/断言弱化。
- 最终应用50429 exit0，在07:40:13 Asia/Shanghai各匿名服务一次 schemas发现+只读search；bundle SHA-256 `35a05d0443bf9446e266355da5ed68e48d66a587d6a1c04a35dd6bcad09323a2`。真实服务覆盖限制与原15相同，原报告保留并追加本轮证据。
- 保留legacy无父request ID的固有限制、64执行者/64未结算操作的显式容量拒绝，以及既有Git关闭期finalized诊断；不会把本地fixture或业务exit0冒称额外SaaS能力或无退出诊断。
