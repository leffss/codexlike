# 04: 环境变量引用与工作区私有凭据

**What to build:** 共享配置引用环境变量或本机加密秘密，用户在设置中维护所属范围的私有凭据，仓库中无需保存个人密钥。

**Blocked by:** 03 工作区 MCP 配置发现、信任与隔离

**Status:** ready-for-agent

## Acceptance criteria

- [ ] 支持已确认的环境变量引用和 secret 引用，解析后可用于 stdio 环境变量及 HTTP Headers 等声明值。
- [ ] 缺失或无效引用显示具体缺项并阻止该服务器接入；不执行 shell 命令获取值，不把未解析占位符发送给服务器。
- [ ] 设置页可创建、更新和删除所属范围的秘密；工作区秘密不跨工作区或回退到全局查找。
- [ ] 兼容字面量 Headers，应用保存秘密默认使用加密存储，不把已解析值回写共享配置。
- [ ] 静态 Authorization 与 OAuth 模式互斥；秘密值不进入普通状态回传、模型上下文、错误或日志。
- [ ] 加密不可用、凭据损坏和写入失败不能导致明文回退或破坏原凭据；重启可恢复同一假凭据。
- [ ] 验证两个工作区使用同名秘密但不同值，以及缺失引用、更新/删除和 stdio/HTTP 成功调用；实跑相关 Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 03 → 04 衔接（2026-12-10）

- `createWorkspaceMcpStore` / `workspaceMcpKey` 位于 desktop `mcp/workspace-mcp-store.ts`。规范实际目录作为 owner；声明 ID 为 `workspace-<SHA256(path + NUL + declarationName)>`，同名全局 ID 不共享。私有凭据不得回退全局。
- `inspect(path)` 是同步、只读、无 transport 的来源解析接口，返回声明错误并保留同名覆盖位。当前仅最小 `${ENV_NAME}` 展开，`${secret:NAME}` 缺项显式报错；04 应收口完整引用语法、加密 CRUD、遮蔽及解析后校验，不能发送残留占位符。摘要现包含原始文件及解析后的配置；解析值变化需重新确认，不能改成只依赖信任布尔值。
- `overview(workspacePath?)` / `trustWorkspace(path,digest,accepted)` 是设置入口；渲染配置 env/headers 遮蔽。04 新引用也须防 command/args/url 和诊断回显展开后的秘密。03 没有保存秘密的接口或明文后备。
- `taskTools(builtin,workspacePath)` 与真实路径工厂已接通；stdio config.cwd 来自实际工作区。`mcp-workspace.mjs` 是双工作区/子代理/重启 Electron 模板。
