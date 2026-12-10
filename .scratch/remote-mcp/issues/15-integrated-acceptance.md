# 15: 完整接入验收与真实 SaaS 验证

**What to build:** 用户可在同一应用中组合使用完整 MCP 能力，工作区和账号边界、执行审批以及中断恢复保持一致；提供可复现的验证记录和真实服务覆盖说明。

**Blocked by:** 06 配置变化与运行中能力切换；08 OAuth 刷新、退出与重启恢复；10 二进制资源附件与模型适配；11 资源模板、参数补全与订阅更新；12 MCP 提示模板选择、预览与发送；14 URL 信息征询与外部流程续接

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 对照已确认规格逐项记录验收结果，前序各票先完成自身验证，本票聚焦组合路径与遗留缺口，不替代前序验收。
- [ ] 本地可重复服务覆盖新旧协议、stdio/HTTP、JSON/流式响应、静态凭据/OAuth，以及 Tools、Resources、Prompts、form/url 信息征询。
- [ ] 组合验证两个工作区、全局同名覆盖、主任务/子代理并发、工具及能力开关、各审批模式、配置变化和账号切换不互相污染。
- [ ] 覆盖 OAuth/信息征询等待中停止、刷新与退出竞争、断网结果未知、订阅重连、强制退出和重启；无自动重放、无迟到恢复、无静默上下文替换。
- [ ] 启动就绪与队列恢复在需要登录、服务失败或未受信任配置时不无限阻塞，也不绕过信任或发起无人确认的浏览器流程。
- [ ] 凭据、OAuth token、表单敏感内容及原始错误的脱敏和持久化边界得到组合验证；自动测试只用假账号和本地授权服务。
- [ ] 运行相关完整构建、测试和 Electron E2E，直接记录退出码与覆盖结果；修复失败后再验收，不把未跑项目标为通过。
- [ ] 执行真实 SaaS 接入验证，记录服务、日期、协议、认证、能力与成功/失败结果；真实服务缺少某能力不能用本地结果冒充真实覆盖。
- [ ] 真实验证如缺少账号或用户授权，明确列出待人工步骤及未完成验收，保持本票未完成；不得自动注册、付费或使用未经授权的个人账号。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 13 → 15 衔接（2026-12-11）

- 新旧 form 已有真实 stdio 协议夹具 `tests/mcp/fixtures/elicitation-server.mjs` 与 public manager 测试 `mcp-elicitation.test.ts`；覆盖接受/拒绝/取消、owner/并发、未知 schema、安全无 owner decline、迟到答复、停钟保留已用执行时间与 MRTR 最新 state/input key 续接。`mcp-elicitation.mjs` Electron 同时跑现代与旧版，主任务、双子代理并发、停止、强杀重启不重放。
- 声明支持有界扁平 object：string/number/integer/boolean、enum/enumNames/oneOf 单选、items.enum/items.anyOf 多选、required/default、数值/长度/选项数范围、email/uri/date/date-time。未知关键字（含 pattern）、嵌套、非枚举数组、任意 additionalProperties 明确拒绝；不宣称完整 JSON Schema。凭据名称/标题/说明及明显凭据 message 拒绝；UI 提示仅填普通信息。
- 09 的资源工具 op(context) 还需 `elicit: context.requestMcpElicitation` 才可接入任务表单；generation 由 manager 权威覆盖。UI 资源预览没有运行任务 owner 时应拒绝，不能从当前选中任务补归属。本票没有复制资源/认证实现。

- 表单 Electron 现还实测 oneOf 空字符串 enum/default 不与占位项混淆，多选默认及追加选项、boolean false/整数默认值，并核对提交后的只读历史真实值；同场景 modern/legacy 均过。新增字段应沿同一真实填写/提交路径扩展，不能只查 DOM 属性。
