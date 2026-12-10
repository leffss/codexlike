# 03: 工作区 MCP 配置发现、信任与隔离

**What to build:** 用户进入工作区后可检视并信任该工作区声明的 MCP 服务器；只有该工作区的主任务及子代理可使用它们，全局服务器继续可用。

**Blocked by:** 02 远程 HTTP 工具调用与静态 Headers

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 识别工作区根目录 MCP 配置和 mcpServers 声明，支持 stdio/http；省略类型且包含命令的旧形状识别为 stdio，无效配置显示具体问题。
- [ ] 首次确认前不启动声明的进程、不连接远端、不发起登录；信任绑定工作区和确认过的内容，完全访问模式不能绕过。
- [ ] 设置页同时显示全局及工作区来源和同名覆盖；工作区同名声明整体覆盖，不混合字段，失效时不静默回退全局。
- [ ] 主任务和子代理按实际工作区解析能力；不同工作区不共享其专属服务器、工具可见性和启停状态。
- [ ] 服务器标识与工具名处理覆盖规范化撞名场景，不能静默调用另一个来源的同名工具。
- [ ] 重启保留已确认的信任及配置来源，未确认或失效配置不能因恢复队列自动执行。
- [ ] 使用两个工作区和全局同名服务验证隔离、拒绝信任、无效覆盖及重启；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 02 → 03 衔接（2026-12-10）

- 全局配置输入已支持 `type: "http"`、`url`、`headers`；无 type 仍为 stdio。运行时 `McpServerConfig` 为兼容既有接口，将 HTTP 的 command/args/env 归一为空；HTTP 输入可省略这些 stdio 字段。工作区读取层应先判断 type，不依据 command 空值猜类型。
- `validateMcpHttpConfig` 为 agent-core 的纯校验出口，store 与实际 HTTP transport 共用。HTTPS/回环例外、禁止 URL userinfo/fragment、大小写重复及协议管理 Headers 由此收口；工作区声明与 secret 展开后也必须校验，信任前不能调用 transport。
- `mcp-store` 新增独立 `encryptedHeaders` 字段，沿用系统凭据 Adapter、原子提交和无明文回退；service 的 env/headers 视图仅保留键、值为空。Header 编辑 null=保留、字符串=替换、空串=清空、缺键=删除，不能将遮蔽视图值写回。
- 全局工具身份和作用域仍沿用旧实现，03 负责隔离/撞名；HTTP 工具仍 command 权限，经统一结果快照回看。`mcp-http.mjs` 是全局 HTTP JSON/SSE Electron 模板，`MCP_HTTP_SSE=1` 选择 SSE；Header 控件 testid 为 `mcp-header-action-<KEY>` / `mcp-header-value-<KEY>`，新增入口为 `mcp-form-type/url/headers`。
