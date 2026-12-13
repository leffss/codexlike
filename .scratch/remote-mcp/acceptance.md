# 工单15组合验收记录

本记录以各前序票已完成的本票验证为基础；最终组合执行与真实服务记录在下方追加。探索文件、历史构建及12日匿名preflight不作为本次最终应用验证。

## 组合发现与修复

- OAuth client secret=`workspace` 的公开service回归先失败：overview工作区真实路径变成`[已隐藏]`，宿主前缀生成的安全工具被误排除。修复仅保留host authored身份字段；peer originalName仍须凭据安全校验。
- 真实peer在工具schema property key回显OAuth凭据，原taskTools/overview泄露，先红后绿。包含私密键的schema整体隔离，不改写wire工具名、schema、URI、cursor或opaque continuation。追加static/named/OAuth组合时，又复现静态字面量Header未纳入service身份/schema检查；已用既有redactCredentials覆盖当前全局运行配置内容。
- 三类假凭据经公开service验证schema/工具身份隔离、模型工具库存、结构化结果JSON键、resource/prompt文字中的JSON键，以及持久快照重开后遮蔽；普通安全peer工具保持可用。
- 实际Electron同时持久化input queue和首次发送task queue，各带固定resource+prompt快照，退出后加入未信任同名覆盖，再重启（另有需登录OAuth及失败peer）。原应用ready但两队列都不消费：固定快照解析再次要求旧来源可调用。先观测真实失败，再只为宿主`source=queue`按原实际workspace读本地快照；新IPC send依旧验证当前来源和能力，没有暴露绕过参数。
- 修复后的组合验证固定原内容、两条pending消息各执行一次、旧运行消息不重放、shadow零连接、全局被覆盖工具不在模型库存、零无人浏览器/authorize/token交换；新IPC发送、异工作区任意ref、未信任读取继续拒绝。
- 公开service真实OAuth组合在ask/assist/full-access三种context下，让A主任务+A子代理+B子代理+稳定全局工具四个请求同时在途，只更换A URL/账号并切换tools/resources/prompts/subscriptions；旧结果保持原账号且不重放，B及全局账号与偏好不变。此处证明owner隔离，不声称service.execute本身执行审批；实际审批决策由既有core task/Electron场景证明。

## 逐规格证据映射

| 规格验收项                                | 本地证据与组合范围                                                                                 | 真实服务范围 / 限制                                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 双协议、stdio回归                         | 05双era protocol/client；01/05 Electron stdio；最终自动测试包含对应回归                            | 匿名服务实际协议另记，不冒称旧版真实覆盖；独立HTTP+SSE不支持                          |
| HTTP JSON/SSE、Headers、HTTPS与脱敏       | 02/05真实peer及既有Electron；15新增static/named/OAuth键与host身份组合                              | 最终两服务均不携Headers或账号                                                         |
| OAuth登录/取消/注册/刷新/退出/恢复        | 07/08真实本地OAuth客户端及双eraElectron；15启动零浏览器与A/B账号组合                               | 真实匿名服务不验证OAuth；本地Windows系统浏览器证据见07/14                             |
| 信任/覆盖/工作区与主子隔离                | 03/04/06及公开service A/B主子并发；15持久队列未信任shadow                                          | 快照是内容，不转移trust、账号或实时能力                                               |
| 配置变化与下一次模型请求                  | 06 live-switch双era、09旧read不可迁移、08旧账号read/watch/completion；15四在途owner精确账号        | 已发出的配置旧操作保留结果，不自动重放                                                |
| Resources/模板/分页/订阅/二进制/预算/原次 | 09/10/11各自双era公开边界及Electron；15resource与prompt快照混合队列恢复                            | 只有安全PNG可交给明确支持图像的模型；其他二进制只显示附件限制；真实服务资源操作未验证 |
| Prompts选择/填写/补全/预览/发送           | 12双era完整Electron、独立能力偏好；15固定prompt+resource组合                                       | 服务端角色不能成为真正system；不支持块明确拒绝；真实服务prompt操作未验证              |
| form/url归属/并发/等待/停止/迟到/重启     | 13/14双era真实peer及Electron；14现代OAuth→form+url MRTR组合                                        | MRTR组合是现代协议；真实SaaS form/url未验证                                           |
| 结果未知与有限恢复                        | 02/05只发一次工具；06/09只读retry不迁移；08刷新与账号fence；11订阅有界恢复；14外部完成并非最终成功 | 认证续接、交互续接、普通传输恢复分开验证                                              |
| 重启保留配置/秘密/历史，不恢复旧调用      | 04/08 DPAPI/秘密/账号；13/14交互强杀；15两类真实持久队列恢复仅执行新pending消息                    | 本地假账号，无个人token                                                               |
| 自动测试无个人账号与独立真实服务          | fixture自动测试独立于公网；真实服务通过最终Electron应用设置与任务路径单独运行                      | 详情见[真实服务验收](./real-service-acceptance.md)，缺失能力明确保留未验证            |
| build在Electron前与实际exit               | 正常hook完整检查/build及下表串行Electron进程结果                                                   | 不将探索或中途退出计为通过                                                            |

## 本轮检查

- 最终产品提交`440e59e3c4b112b1a55dd95d4f061a71a86de782`正常完整pre-commit（84909）exit0：ADR、locator、scripts、lint（0 errors/10既有warnings）、格式、全仓typecheck/test及最终desktop/UI build全过；core1166通过/1既有skip、desktop927通过/1既有skip、UI1010通过。没有hook bypass、timeout变更或弱化断言。
- 定向公开service/queue共7文件74项（46368）exit0，覆盖新增凭据/owner组合与既有resources/prompts/live retry/SQLite恢复。
- 正常hook后再次全仓`pnpm build`（67258）exit0，先于下列全部Electron；构建只有既有zod注释及chunk体积告警。13个实际进程全部exit0，外部逐进程原始日志与精确时间存于`C:/Users/leffss/.codex/remote-mcp-15-e2e/`，同目录results.json记录开始/结束与实际退出码。

| 实际命令（均在仓库根）                                        | era / 组合                         | exit |
| ------------------------------------------------------------- | ---------------------------------- | ---- |
| `node packages/desktop/e2e/mcp-startup-queues.mjs`            | startup-queues                     | 0    |
| `node packages/desktop/e2e/mcp-mixed-elicitation.mjs`         | mixed                              | 0    |
| `node packages/desktop/e2e/mcp-url-elicitation.mjs`           | url-both                           | 0    |
| `node packages/desktop/e2e/mcp-elicitation.mjs`               | form-both                          | 0    |
| `node packages/desktop/e2e/mcp-oauth.mjs`                     | oauth-both                         | 0    |
| `node packages/desktop/e2e/mcp-prompts.mjs legacy`            | prompts-legacy                     | 0    |
| `node packages/desktop/e2e/mcp-prompts.mjs modern`            | prompts-modern                     | 0    |
| `node packages/desktop/e2e/mcp-binary-resources.mjs`          | binary-legacy                      | 0    |
| `node packages/desktop/e2e/mcp-binary-resources.mjs modern`   | binary-modern                      | 0    |
| `node packages/desktop/e2e/mcp-resource-templates.mjs`        | templates-legacy                   | 0    |
| `node packages/desktop/e2e/mcp-resource-templates.mjs modern` | templates-modern                   | 0    |
| `node packages/desktop/e2e/mcp-live-switch.mjs`               | live-legacy                        | 0    |
| `node packages/desktop/e2e/mcp-live-switch.mjs`               | modern（环境 MCP_HTTP_ERA=modern） | 0    |

- 上表URL/form/OAuth入口各自在一个进程内跑legacy+modern；mixed是现代MRTR组合。binary/templates/prompts/live是显式两变体。Electron runner20314最终exit0。
- `MCP_REAL_SERVICE=1 node .scratch/remote-mcp/verify-real-services.mjs`（78946）exit0，两个真实匿名服务各一次实际任务search成功，完整当前schemas、请求、协议、产物哈希、结果摘要及未验证能力见[真实服务记录](./real-service-acceptance.md)。

### 原始失败与复验

- 初次新worktree定向desktop测试尚无core dist，退出1且没有测试执行；先构建core再运行。此环境准备失败不计为red行为证据。
- host身份与schema key、static Header三条真实行为red见上方，各自修复后green；队列组合原始两次退出1，实际ready后两类队列都未发模型请求，修复后首轮Electron及最终版本均exit0。
- 三mode owner组合首次ask在workspace登录处出现一次本地OAuth登录失败；未更改timeout/断言，原样三组复跑exit0，随后定向74及正常全仓hook全部通过。未据复验声称已定位该一次性fixture登录失败的底层原因。
- 15最终mixed再次业务exit0且关闭时打印相同Git finalized诊断（详见下节），未隐藏原日志；其他图形驱动/调试器退出消息不被当作业务失败或协议覆盖。

## 已知既有退出诊断

14 mixed场景曾在业务通过后closeApp期间出现git:status `statement has been finalized`。15核对：`git-ipc.ts`在await Git status后调用`admission.refresh`，后者running getter访问manager.list；存储已关闭时存在迟到IPC访问窗口。两个文件最后相关变更为既有`b9fb510`/`11c46f4`；`git merge-base --is-ancestor <commit> b3adb660fb66fc35ba528881ca9ad2cb22d8f856`均exit0，`git diff b3adb660 -- packages/desktop/src/git/git-ipc.ts packages/desktop/src/git/worktree-admission.ts`为空。该路径早于远程MCP基线，MCP票未改其退出顺序。保留为既有Git退出诊断局限，不将业务exit0当成日志不存在，也不在本票扩大为Git生命周期重构。最终mixed在440e59e基线（20314串行runner，mixed.log）再次业务exit0并出现相同关闭期诊断，原始stack保留外部日志。

## 独立审查修复补充验收（2026-12-13）

原审查 HEAD `8767adfb38981829a6e2e52d85bc8905254acdec`，最终产品修复 `1f97f75f800bbeddc5cec7de4a8ff78ff37beb2b`（前置产品提交 `c91573411a3081e0bc62f021928694d66c7cda0e`）。Standards 原判断性 Duplicated Code 与 Spec 原P1、各自修复、原审查者只读复核、全部原失败/复验及协议限制分别保存在 [review.md](./review.md)，不以实施者测试替代独立审查。

- legacy stdio 与 HTTP 的真实 stateful create→use 保留同执行者对象；main/child 不共享对象。公开 AgentTask 与真实 Electron 均覆盖主任务跨消息继续，双子代理真实调用保持独立。
- 独立 executor lifetime 的 pre-abort / queue-abort、stop 与 queued 零发送、同执行者当前 owner/预算、容量不驱逐、manager/config/account retirement 的 first-dispatch fence 均覆盖。已发出旧操作保留结果；尚在队列或 initialize 的旧操作明确 not-sent；合法首次401仅同 owner 引用可继续，克隆与后续普通空-entry retire 均拒绝，旧 state/response 不跨账号继续。
- 共享 host identity 恢复函数替代两套递归，原静态/命名/OAuth 凭据、schema/key/URI/cursor 及 workspace/host identity 边界断言保留。
- 正常完整产品 hook41165 exit0：core1182 +1既有skip、desktop928 +1既有skip、UI1010，ADR/locator/scripts/lint（10既有warning、0error）/format/typecheck/bundles 均过；字面全仓 build3842 exit0 先于9个最终 Electron 进程，runner12006全部exit0，详见 review 命令表。中间hook14124曾仅因既有UI Escape单例exit1；原文件单次6/6、最终全量1010原样复验均exit0，无timeout/skip/断言弱化。
- 最终应用50429 exit0，在07:40:13 Asia/Shanghai各匿名服务一次 schemas发现+只读search；bundle SHA-256 `35a05d0443bf9446e266355da5ed68e48d66a587d6a1c04a35dd6bcad09323a2`。真实服务覆盖限制与原15相同，原报告保留并追加本轮证据。
- 保留legacy无父request ID的固有限制、64执行者/64未结算操作的显式容量拒绝，以及既有Git关闭期finalized诊断；不会把本地fixture或业务exit0冒称额外SaaS能力或无退出诊断。
