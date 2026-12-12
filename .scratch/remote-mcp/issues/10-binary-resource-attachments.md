# 10: 二进制资源附件与模型适配

**What to build:** 用户可以把二进制 MCP 资源作为任务附件查看和使用；应用或当前模型不支持时，仍能了解附件信息和实际限制。

**Blocked by:** 09 MCP 资源浏览、附加与 agent 读取

**Status:** done

## Acceptance criteria

- [x] 根据内容类型及应用/当前模型支持情况传递二进制内容，不把任意二进制当文本塞入模型上下文。
- [x] 任务中显示附件来源、类型和可用信息；不支持预览或模型输入的格式有明确状态，不能假装模型已读取。
- [x] 附件遵守内容大小及上下文预算，损坏或不合法内容明确失败，不破坏任务原有附件。
- [x] 附件固定读取当时版本，与文本资源共享工作区隔离和读取权限；重启回看不重读远端。
- [x] 普通附件不执行服务器提供的自定义应用代码或自动启动外部内容。
- [x] 覆盖模型支持、模型不支持、损坏内容、大附件及重启回看；实跑相关 Electron E2E。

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

### 实施中的 TDD 证据（2026-12-12）

- 已确认三类测试边界沿用全部工单约定：store/service 公开接口；client 对真实本地协议 fixture；Electron 实际用户路径。真实新旧协议 binary service 先观察“当前不支持的二进制内容”的失败，再实现独立 bytes 快照，针对性用例通过；完整原资源 service 11 项、主任务/固定输入 8 项与 profile store/IPC 25 项曾通过。
- 主任务公开 API 的模型边界先观察未携带图片的失败，再按实际选中 `ModelEntry.imageInput`、本次请求共享预算构造 SDK `file image/png`；重建历史切到 text 模型不携带图片，超预算明确未读取。图片编码载荷和图像 token 预留分别计量；宿主验证 PNG 尺寸后给出保守 tile 配额，避免高压缩 PNG 绕过上下文限制，也避免把 base64 字节当作文本 token 阻挡正常支持图片。这不是跨 provider 的精确 token 计数。
- 全仓构建曾通过。新 Electron 场景首次实跑暴露附件展开将绝对定位 picker 顶出 viewport，已改为有视口高度上限的固定浮层。后续未保留明确退出码的场景不计通过，等待最终新构建实跑。
- 复跑准备中进一步以真实双协议补红绿：1 MiB + 1 字节的 PNG 在 base64 padding 边界上应先明确超限，而不是被图片解码器误报损坏；修正后针对性两项通过。

- 后续公开 task 补验使用有效 PNG（内置 zlib/CRC32 生成）：约 300 KB 的支持图片可输入；较大模型窗口下多图合并受 2 MiB 编码载荷限制；高压缩 400 万像素 PNG 受当前模型四分之一窗口的保守图像预留限制；重建历史切换 text 模型仍不发送图片。均先观察失败，再完成最小修正，针对性通过。
- 二进制元信息回归先观察 8 KiB 区域膨胀到 19916 bytes 的失败，再省略过长明细并保留全部 8 个精确 host refs/明确未读取状态；SQLite/read_tool_result 公开边界两项通过，文本页不含 base64。真实双协议额外覆盖过长 MIME、大小写规范化前的凭据隔离、blob 内凭据回显，以及 CRC/扫描行正确但缺失必需调色板的损坏 PNG，针对性三项通过。

### 完成与界面验收（2026-12-12）

- 已合入集成分支 `3f6da0d`（含 07/11），重新 frozen install 并解决 11 的接口交叠；保留全部模板、补全、订阅、历史新版本及空 composer watch 门禁。二进制沿同一个 attach/read/source/generation/固定快照流程，PNG 才进入预览/显式支持的模型，其他格式仅元信息且明确未读取。
- profile 的模型项以 `imageInput` 显式确认 MCP 图片能力，未知默认不支持；实际请求和重启历史重建按当前模型重新选择图像输入。`modelInput` 只记录最初请求采用的模型及投影，文案不把附加或安排输入等同模型已经读取/理解。
- 真实服务及存储针对性：`mcp-resources`、`mcp-live-resources`、`profile-store`、`profile-ipc` 共 51 项通过；主任务和 MCP 输入持久化共 9 项通过。包括有效约 300 KB PNG、共享编码载荷与保守图像配额、模型切换、损坏/非法/超大内容、秘密回显、异工作区、不可变重启及二进制原次文本页不含 base64。
- 最新全仓 `pnpm build` 退出码 0 后，实际串行运行 `node packages/desktop/e2e/mcp-binary-resources.mjs`、同脚本 `modern`、`mcp-resource-templates.mjs` 及 `modern`、`mcp-resources.mjs` 及 `modern`，六条全部退出码 0。二进制场景覆盖新建任务实际模型能力配置、静态 PNG 解码预览、HTML 不执行、不合法和超大附件不破坏已有附件、草稿/已发送重启固定原次内容、切到 text 模型不发送历史图片。文本及模板回归同时证明视口定位修复与 11 显式替换/订阅共存。
- 场景中的取消、范围拒绝、禁用、损坏 PNG 及超过 1 MiB IPC 诊断均为断言预期；未放宽断言或超时。首次 picker 溢出失败及中断后缺少退出码的旧运行不记为通过，以上为合并后的明确结果。正常提交钩子全仓结果随后追加。

### 全仓检查发现的既有并发断言修正（2026-12-12）

- 第一次正常提交钩子完整退出码 1：ADR、定位器、脚本对齐、lint、格式与 typecheck 已过，core 1108 通过、1 失败、1 skipped；唯一失败是 `subagents.test.ts:3622`。同两个 host UUID 在数据库开始时间顺序与并发完成事件中正好相反，原断言错误地要求两种顺序相等。此文件此前未被本票修改，11 的检查也已观察同一反例；原 case 单独复跑为 1/1 通过，证实不能靠偶发相同顺序验收。
- 经明确授权只修此测试的顺序假设：比较同批精确 host call IDs，并逐项配对 call-start、result、SQLite 三个公开输出，核对主任务/子代理归属、read_file 参数、成功状态、真实文件正文及时间；保留全部骨架/轮次、两 owner、工具完整性和最终报告断言。不改产品调度、超时或放宽归属条件。修正后的完整原文件 50 项通过，随后重新运行正常钩子。

### 最终正常提交验证（2026-12-12）

- 功能提交 `f843ced` 经第二次完整正常钩子退出码 0；`VITEST_MAX_WORKERS=1` 仅控制本命令并发，不改断言或超时，也未绕过 hook。ADR、E2E 定位器/脚本对齐、全仓 lint、格式、typecheck 全部通过；core 1109 通过/1 skipped、desktop 903 通过/1 skipped、UI 1010 通过；末尾 desktop 与 UI 新鲜构建通过。lint 仅原有 10 条 refresh warning，构建仅既有依赖注释/chunk 体积提示。
- 合并后的六条真实 Electron 场景均已有明确退出码 0（binary、templates、text resources 各 legacy/modern）。随后仅增加明确授权的并发测试语义修正与验收文档，未修改产品行为；第二正常钩子成功后工作区干净、无本 worktree 的 node/Electron 残留进程。
- 本票状态 done、六项 AC 已全勾；15 下游边界及 README 自票索引已更新。普通二进制仍只把安全 PNG 提供静态预览/显式支持模型输入；其他格式明确未读。图像预留为保守预算，不能宣称跨 provider 精确 token 计数。未推送、未清理实现 worktree。
