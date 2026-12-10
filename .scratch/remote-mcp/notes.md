# MCP 接入探索事实

以下为本次设计访谈时的代码基线，不是目标实现。定位使用符号及搜索提示，避免依赖易漂移的行号。

- `packages/agent-core/src/mcp/types.ts`：`McpServerConfig` 只有 command/args/env；`manager.ts` 只构建 `StdioClientTransport`。检索 `rg -n 'McpServerConfig|StdioClientTransport' packages/agent-core/src/mcp`。
- `packages/desktop/src/mcp/mcp-store.ts`：`createMcpStore` 固定保存 `mcp-servers.json`，环境变量逐值加密；`bootstrap.ts` 从全局数据目录装配，未读取 `.mcp.json`。
- `bootstrap.ts` 的 `taskTools` 工厂与 `mcp-service.ts` 的 `taskTools` 不按工作区过滤，主任务／子代理共享全局 MCP 工具。
- 工具名由服务器展示名归一化产生，禁用集合以工具全名保存；增加工作区边界时须同步检查工具标识、冲突及开关归属。
- 当前 `McpServerView.config` 可返回解密配置给渲染进程，错误保留 SDK 原因及 stdio stderr；新增凭据应一并收紧回传和脱敏边界。
- 当前设置界面支持添加、删除、重连及工具启停，缺少编辑入口。
- 断线保留已知工具，下次调用惰性重连，工具调用本身没有自动重试。
- 本地实际 SDK 为 `@modelcontextprotocol/sdk` 1.32.2，`dist/esm/types.js` 的支持列表最高 2025-11-25。它已有 HTTP、OAuth 原语、Resources、Prompts 和旧协议 form/url Elicitation API，但应用尚未装配这些能力。
- 2026-07-28 改用每请求元数据、`server/discover`、`subscriptions/listen` 和 `InputRequiredResult/inputResponses`；不能只接入旧 SDK transport 即满足双协议目标。

## 相关约束

- ADR 0027：Windows 凭据持久化使用 CurrentUser DPAPI，禁止失败时明文回退。
- ADR 0046：MCP 重连阶段是现有启动就绪屏障的一部分；新增交互登录不得无限阻塞此阶段。
- 当前阶段只完成设计文档，未改产品代码、未执行实现验收。工作区原有 `docs/research/new-features-benchmark.md` 非本次修改。

## 实施约定（2026-12-09）

- 集成分支：`codex/remote-mcp-integration`；实现基线：`b3adb660fb66fc35ba528881ca9ad2cb22d8f856`。
- 用户已确认全部工单的 TDD 测试边界：MCP store/service 公开接口（保存、遮蔽、范围隔离与恢复）；MCP client 对本地协议／OAuth 测试服务（新旧协议、认证及交互续接）；Electron 用户操作（设置、任务及子代理完整流程）。前两类不替代界面验收，Electron 场景不穷举协议细节。
- 真实 SaaS 验收由实现方选择公开可匿名访问的服务，不使用个人账号、不注册或付费；真实服务缺少的能力仍须明确记录。
- 本次实现的协议／SDK 探索已保存在仓库外共享文件 `C:/Users/leffss/.codex/remote-mcp-protocol-notes.md`；后续 02、05、07、08、11、13、14、15 实现者先读此文件，再核对所用依赖。尤其注意 SDK 的 `requestInit.headers` 会并入 OAuth 请求，现代 Header 投射不可省略，旧协议入站请求 ID 不等于发起操作 ID。
- 工作区、主任务／子代理、输入区、快照及交互生命周期接入点见仓库外 `C:/Users/leffss/.codex/remote-mcp-workspace-notes.md`，供 03、06、09、12、13 复用；当前工具工厂只在消息开始解析一次，06 需要覆盖消息内后续模型请求，不能仅修改现有零参数工厂的返回值。

## 一手协议参考

- 2026-12-10 的匿名端点发现实测见 [真实服务基线](./real-service-baseline.md)；它不替代工单 15 的最终应用接入验收。

- [版本与兼容](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)
- [2026-07-28 变更](https://modelcontextprotocol.io/specification/2026-07-28/changelog)
- [旧协议 Elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)
- [新协议 Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)
