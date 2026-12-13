# 远程 MCP 独立审查与修复

审查基准：`b3adb660fb66fc35ba528881ca9ad2cb22d8f856`；原审查 HEAD：`8767adfb38981829a6e2e52d85bc8905254acdec`。Standards 与 Spec 两轴独立保留原 finding、判断和修复证据，不跨轴按严重性重新排序。

产品修复提交：`c91573411a3081e0bc62f021928694d66c7cda0e`、`1f97f75f800bbeddc5cec7de4a8ff78ff37beb2b`。后续提交仅修正新增 Electron 夹具与补充验收文档。

## Standards 轴

原 finding：**possible Duplicated Code（判断性 heuristic，不是硬性标准违反）**。`mcp-service.ts::redactView` 与 `workspace-mcp-store.ts::redact` 各自递归恢复相同的 host identity；新增字段须双改，可能使不同视图的身份恢复不一致。原审查没有据此证明当前凭据泄露，也没有确认 diff 引入硬性文档标准违反。

修复：提取 `desktop/src/mcp/host-view-identity.ts::restoreHostViewIdentity`，由两条脱敏管线共享。显式允许恢复 workspacePath/digest、config.id/name/cwd、server.id/name 及 tool.serverId/serverName/originalName/name，递归仅沿 host view 的 servers/tools/workspace；不恢复任意 peer schema、JSON key、URI、cursor 或凭据。原内容脱敏与不安全 peer identity/schema 隔离保持。

证据：原短凭据、OAuth 与宿主词重合、peer 工具名/schema key、全局/工作区 view 等公开 store/service 回归通过；定向四文件55项 exit0，最终完整 desktop 测试包含这些原断言。原 Standards 审查者只读复核确认重复规则已集中维护，未发现新增明确文档标准违反；没有把本项改称硬性违反。

## Spec 轴

原 finding：**P1，保留既有 stdio 支持的要求未满足**。任务始终提供 elicit 回调，legacy tools/call 因而每次新建 Client/stdio 进程并在 finally 关闭；create_session 返回进程内对象ID后，下一次 use_session(ID) 进入另一进程。原14票记录的额外进程成本并非用户授权丢失会话状态。legacy HTTP 初始化会话也存在同类问题。

修复：每个 scoped manager 的服务器连接代次下，以可信 taskId + subagentId 为稳定执行者键，保留并复用 legacy Client/stdio 进程或 HTTP session。同服务器连接内同一执行者串行调度，独立任务/子代理仍独立并发；每次操作重新绑定当前 owner、回调和预算，空闲及初始化期间反向请求明确 decline。队列等待暂停本操作活动预算，不重置余额。每服务器连接代次最多64个执行者会话、该服务器每执行者最多64个未结算操作；达到上限明确拒绝，不静默逐出已有状态。

主任务使用独立的宿主 MCP session lifetime：正常 sendMessage 完成不关闭会话，跨消息继续可用；显式停止、取消、执行失败和来源退役结束对应寿命。资源工具转发相同宿主 lifetime。停止取消 active/queued/idle 会话，迟到回答不能恢复执行；意外连接关闭移除宿主监听。manager/config/account 退役关闭旧会话，禁止跨来源/账号复用。

来源退役另有首次 dispatch fence：队列、获得通道后及 owned.initialize await 后均检查；尚未发出的旧操作明确 not-sent，已发出操作仍持原 lease、结果与合法协议续接。OAuth 只有已验证“明确401、没有旧 requestState/inputResponses”的同一个 owner 对象引用可获首次 dispatch 例外；相同 operationId 的克隆不获例外。例外绑定单调 server generation，后续普通 settings/logout/config retire 即使当前 entry 已空也撤销旧例外。现有 OAuth epoch 与旧 state/response 不可跨账号继续的边界保留，非全局 ignoreAbort。

### RED → GREEN 与公开边界证据

- 真实 legacy stdio/HTTP stateful peer：公开 manager tools.execute 的 main create→use 均先返回 `unknown session`，修复后两次真实调用保留同一对象；child 同样保留，main/child 互用对方ID明确失败。
- 公开 AgentTask 跨两条 sendMessage 再次复现 RED：把正常消息 finally 的 abort 当作执行者结束会丢失状态；分离宿主 session lifetime 后 GREEN，保留跨消息真实 use_session 断言。
- 同执行者队列：独立 waiter 取消不伤 active/后续操作，当前操作的 operationId 与答案各自正确；peer wire 精确计数证明取消与 stop 后 queued 零发送。预先 aborted 的独立 executorSignal 曾仍 create_session；排队后独立 lifetime abort 曾仍等待，均先 RED 后 GREEN。
- 配置退役 barrier：旧 peer 先观察首 call 在途，第二同执行者排队；原实现最终观察旧 peer 两次 call（RED），修复后旧在途结果保留、queued not-sent、旧 peer 仅一次、新独立操作仅访问新 source。owned.initialize 被真实 HTTP barrier 挡住时退役，释放后首次 tools/call 为零。
- 真实 legacy initialize 401：原 owner 回调尚未传递可信 owner、以及尚未接入 adapter dispatch fence 时出现实际 RED；最终 original/lookalike/revoked 三变体证明，仅同引用原 owner 完成 account-2 的首次 tool call；克隆 owner 或授予后再次普通 retire 均 not-sent，peer 零 tool call。原合法401/MRTR、旧 state/response 拒绝测试不改。
- 真实 OAuth service logout/relogin barrier：已发送首 call 返回 account-1，旧 queued not-sent，新操作返回 account-2；peer 总计只两次 application call。静态/命名凭据与现代共享路径回归保持。
- HTTP 认证 fetch 在保留会话中每次解析当前 operation/budget，不携带旧 owner/signal/预算；停止释放容量、manager retire 清除状态，64会话满后原状态仍可用。

原 Spec 审查者只读复核确认 P1 已解决；最后对 dispatch fence 的补充只读复核确认 queue/acquired/initialize 三段检查、已发送续接不重查、同引用 owner + generation 例外及 empty-entry 普通 retire 撤销，未发现新增有效缺陷。两次复核均未冒称执行测试。

## 原失败与复验

- 最初 stateful 夹具存在导入路径、缺少标准化 env 和 HTTP fallback 响应状态准备错误，退出1；这些准备失败不计业务 RED。准备修正后才记录两传输 `unknown session` 的真实行为 RED。
- 首个新增 Electron 场景在主任务/双子调用后，provider 将子代理报告当作未知工具结果而退出1；修正报告分派。随后一次入口因 desktop 定向测试刚重建 core、bundle 已旧而被 freshness 检查拒绝，未执行场景，不计通过。
- 产品最终 build 后，新增场景跨消息步骤仍假定前一轮原始 tool 消息在后续模型 prompt 中，读取 undefined 而退出1。夹具改为把真实服务器返回的ID写入首条 assistant 结果独立段落，再从真实 assistant 历史提取原ID；保留实际 use_session、主任务跨消息及双子代理全部严格断言，不改产品、timeout 或 skip。原失败日志独立保存在外部验证目录。
- 首产品提交正常完整 hook40749 exit0（core1175/desktop927/UI1010，另两个既有skip）。补 executor fence 的 hook14124 实际 exit1：core1177、desktop927 通过，UI 仅既有 `workspace-opener-ui.test.tsx`「Escape 收起下拉」失败（菜单未收起）。原文件原样单次复验6/6 exit0；随后最终产品 hook41165 UI1010全过。未修改相关UI、断言或超时，也未据复验声称定位该偶发根因。
- 最终产品 hook41165 实际 exit0：core1182 +1既有skip、desktop928 +1既有skip、UI1010；ADR/locator/scripts/lint（0 errors、10既有warnings）/format/typecheck 与 desktop/UI bundles 均过。之后字面全仓 `pnpm build`3842 exit0，先于最终 Electron/SaaS 实跑。没有 hook bypass、skip 新增、timeout 修改或放宽旧断言。

## 协议与产品限制

Legacy 反向请求没有可靠的父 application request ID。稳定执行者专属通道与单一未完成 call 保证任务/子代理隔离；空闲请求拒绝，stop 销毁通道。无法从协议中区分不合规服务在某次已完成 call 后、下一次 call 活跃期间才发送的无关联反向请求，因此不宣称具有不存在的父ID关联保证。会话状态按执行者隔离，不跨任务/子代理共享；失败、显式停止、断开或配置/账号退役后不承诺恢复旧进程内对象。容量上限明确拒绝新执行者，不以逐出旧状态掩盖资源上限。

匿名真实 SaaS 仅覆盖现代协议发现和只读文档 search，不验证真实 OAuth、旧协议、Resources/Prompts 操作、订阅、二进制或 form/url。原15的既有 Git 关闭期 finalized 诊断仍保留，不把 MCP 业务通过写成已修复该无关退出问题。

## 最终应用实跑（2026-12-13）

产品基线 `1f97f75f800bbeddc5cec7de4a8ff78ff37beb2b`；全仓 build3842 exit0 后，串行 runner12006 实际 exit0，9个 Electron 进程全部 exit0。原始每进程日志、UTC开始/结束时间及实际退出码位于 `C:/Users/leffss/.codex/remote-mcp-review-fixes-e2e/results.json` 与同目录日志；stateful 初始失败另存 `stateful-initial-failure.log` / `results-initial-failure.json`。

| 命令（仓库根）                                        | era / 场景                           | exit |
| ----------------------------------------------------- | ------------------------------------ | ---- |
| `node packages/desktop/e2e/mcp-stateful.mjs`          | stateful                             | 0    |
| `node packages/desktop/e2e/mcp.mjs`                   | stdio-legacy                         | 0    |
| `node packages/desktop/e2e/mcp-modern-stdio.mjs`      | stdio-modern                         | 0    |
| `node packages/desktop/e2e/mcp-elicitation.mjs`       | form-both                            | 0    |
| `node packages/desktop/e2e/mcp-url-elicitation.mjs`   | url-both                             | 0    |
| `node packages/desktop/e2e/mcp-oauth.mjs`             | oauth-both                           | 0    |
| `node packages/desktop/e2e/mcp-mixed-elicitation.mjs` | mixed-modern                         | 0    |
| `node packages/desktop/e2e/mcp-live-switch.mjs`       | live-legacy                          | 0    |
| `node packages/desktop/e2e/mcp-live-switch.mjs`       | live-modern（`MCP_HTTP_ERA=modern`） | 0    |

form/url/OAuth 每个入口在同一进程内验证 legacy + modern；stateful 真实主任务跨消息和两个子代理保留服务器对象，legacy/modern stdio 分别运行；mixed 为现代 OAuth→form+URL MRTR，live-switch 显式两 era。没有将 modern MRTR 冒称 legacy 同一协议机制。

最终 `MCP_REAL_SERVICE=1 node .scratch/remote-mcp/verify-real-services.mjs`50429 exit0，2026-12-13 07:40:13 Asia/Shanghai：实际生产 Electron 应用重新发现 Cloudflare Documentation / Microsoft Learn schemas，并各执行一次匿名只读 search。两者均 modern 2026-07-28；结果5187/5651 bytes，均含文档URL。bundle SHA-256：`35a05d0443bf9446e266355da5ed68e48d66a587d6a1c04a35dd6bcad09323a2`。完整当场 schemas/请求/结果摘要保存在外部 `real-service-final.json`；追加记录见 [真实服务验收](./real-service-acceptance.md)，原15历史证据保留。

最终 mixed 业务 exit0 后再次观察既有 `git:status` / `statement has been finalized` / `ERR_INVALID_STATE` 关闭期诊断，原始 stack 保留在 `mixed-modern.log`；沿用15已记录的基线祖先证据与范围限制，不宣称已修复。

## 最后提交核验

仅新增E2E夹具修正与6份Markdown的提交 `14ca5c77431349fcab51ae837477ae60b53b1b04` 经正常完整 hook63697 **exit0**：core1182 +1既有skip、desktop928 +1既有skip、UI1010，ADR/locator/scripts/lint/format/typecheck 与 bundles 全过。该次 rebuild 后 `main.cjs` SHA-256 仍为 `35a05d0443bf9446e266355da5ed68e48d66a587d6a1c04a35dd6bcad09323a2`，与最终9个Electron及两匿名服务实际使用的bundle完全相同；没有以未验证的新产品产物替代验收对象。随后合并最新 `codex/remote-mcp-integration` 显示 Already up to date，工作树干净；本段与容量作用域澄清为纯文档补记。
