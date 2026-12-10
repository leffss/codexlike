# 03: 工作区 MCP 配置发现、信任与隔离

**What to build:** 用户进入工作区后可检视并信任该工作区声明的 MCP 服务器；只有该工作区的主任务及子代理可使用它们，全局服务器继续可用。

**Blocked by:** 02 远程 HTTP 工具调用与静态 Headers

**Status:** done

## Acceptance criteria

- [x] 识别工作区根目录 MCP 配置和 mcpServers 声明，支持 stdio/http；省略类型且包含命令的旧形状识别为 stdio，无效配置显示具体问题。
- [x] 首次确认前不启动声明的进程、不连接远端、不发起登录；信任绑定工作区和确认过的内容，完全访问模式不能绕过。
- [x] 设置页同时显示全局及工作区来源和同名覆盖；工作区同名声明整体覆盖，不混合字段，失效时不静默回退全局。
- [x] 主任务和子代理按实际工作区解析能力；不同工作区不共享其专属服务器、工具可见性和启停状态。
- [x] 服务器标识与工具名处理覆盖规范化撞名场景，不能静默调用另一个来源的同名工具。
- [x] 重启保留已确认的信任及配置来源，未确认或失效配置不能因恢复队列自动执行。
- [x] 使用两个工作区和全局同名服务验证隔离、拒绝信任、无效覆盖及重启；实跑相关 Electron E2E。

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

### 03 实施验收（2026-12-10）

- `workspace-mcp-store.ts` 每次检视工作区根 `.mcp.json`，按规范路径和确认内容摘要保存信任；stdio（含旧形状）与 HTTP 通过共用校验，错误声明占住同名覆盖位。信任之前没有 transport 调用，`full-access` 不参与信任判定。已信任文件删除/损坏时显式报错并阻止回退。
- `mcp-service.ts` 分别持有全局及每个真实工作区的 manager；工作区服务器 ID 绑定规范路径及声明名，工具规范化冲突全部停用并显示具体问题，内置工具冲突拒绝选择来源。工作区工具执行再次校验真实路径及信任摘要，开关按工作区持久化。
- 主任务工厂与冷态上下文估算接收 record.workspacePath；子代理使用 port.workspacePath。工作区 stdio 的 cwd 由宿主注入；相对脚本参数已由真实 Node 进程验证。
- 设置页从工作台/新建任务取得工作区预览，显示全局/工作区来源、同名覆盖、遮蔽配置内容和信任/拒绝入口；恢复到设置页也恢复工作区上下文。
- TDD：新增公开 store/service 边界红→绿用例验证内容及路径绑定、重启、同名无效覆盖、隔离与拒绝信任、跨工作区旧工具拒绝、开关恢复、规范化撞名、相对 cwd。桌面 MCP 定向 46 项、UI MCP 10 项通过；pnpm typecheck、定向 ESLint、E2E 定位器及脚本检查通过。
- 实跑前执行全仓 `pnpm build`；`test:e2e:mcp-workspace`（四次真实 Electron 启动）通过：首消息前预览、HTTP/stdIO 均不在信任前启动、完全访问拒绝、来源覆盖、开关、两个工作区的主任务及子代理、无效覆盖、相对脚本、重启及冷设置恢复。既有 `test:e2e:mcp` 和 `test:e2e:mcp-http` 回归通过。
- 范围边界：04 继续实现完整 env/secret 引用及加密私有凭据设置；03 对缺失引用明确报错。06 继续实现文件监听、运行中调用排空和每次模型请求能力刷新；03 的同步磁盘检视和旧工作区工具执行守卫不代表 06 已完成。

- 补充安全红→绿：malformed JSON 使用受控语法错误，公开 overview 假凭据回归证明 Node 源码片段不回传。浏览器开发 stub 同步新增信任 API，完整契约测试覆盖。
- 作用域开关补充红→绿：显式工作区路径只修改该工作区；声明变为失效后旧工具开关请求被拒绝，不能回退写入全局同名工具的状态。
