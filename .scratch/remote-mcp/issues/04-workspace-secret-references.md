# 04: 环境变量引用与工作区私有凭据

**What to build:** 共享配置引用环境变量或本机加密秘密，用户在设置中维护所属范围的私有凭据，仓库中无需保存个人密钥。

**Blocked by:** 03 工作区 MCP 配置发现、信任与隔离

**Status:** done

## Acceptance criteria

- [x] 支持已确认的环境变量引用和 secret 引用，解析后可用于 stdio 环境变量及 HTTP Headers 等声明值。
- [x] 缺失或无效引用显示具体缺项并阻止该服务器接入；不执行 shell 命令获取值，不把未解析占位符发送给服务器。
- [x] 设置页可创建、更新和删除所属范围的秘密；工作区秘密不跨工作区或回退到全局查找。
- [x] 兼容字面量 Headers，应用保存秘密默认使用加密存储，不把已解析值回写共享配置。
- [x] 静态 Authorization 与 OAuth 模式互斥；秘密值不进入普通状态回传、模型上下文、错误或日志。
- [x] 加密不可用、凭据损坏和写入失败不能导致明文回退或破坏原凭据；重启可恢复同一假凭据。
- [x] 验证两个工作区使用同名秘密但不同值，以及缺失引用、更新/删除和 stdio/HTTP 成功调用；实跑相关 Electron E2E。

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

### 04 完成记录（2026-12-10）

- 已完成 `${ENV_NAME}` 与 `${secret:NAME}` 声明值解析，覆盖 command/args/url/env/headers；缺项列出引用名称，非法/嵌套/未闭合语法拒绝接入，不执行 shell，也不回写 `.mcp.json`。字面量 Headers 保持兼容。
- 私有凭据按全局或 canonical 工作区 owner 分文件加密；设置支持创建、替换、删除，只回传名称与遮蔽声明。异步 `prepare` 解密屏障与同步 `inspect/taskTools` 分开；缺项、未加载、损坏均关闭接入，工作区无全局回退。全局声明始终查全局 owner，不受任务工作区影响。
- 显式 `authMode: static/oauth` 在创建、工作区解析及保留旧密文 Header 的更新路径均校验互斥，OAuth 配置不能同时携带任意大小写 Authorization。实际 OAuth 登录仍由 07 实现。
- 普通 IPC 使用 `displayConfig`，运行配置仅留主进程；错误、schema、结果遮蔽凭据，含凭据的服务端工具标识从 UI/模型工具清单中排除。仅恢复 host 生成的 ID/路径/digest 等视图身份字段，短值不会破坏信任挑战，任意 peer metadata 不享受该豁免。
- `mcp-secrets.test.ts` 的公开 store/service 测试覆盖 A/B 同名隔离、禁止全局回退、缺项/非法引用、重启恢复、全局 owner 解析、凭据损坏/加密不可用、真实 Windows 只读目标导致原子替换失败且原密文/假凭据保留、信任失效/捕获旧工具拒绝、模型/metadata 遮蔽和保留 Authorization 的模式切换拒绝。首次实现各主要能力均先观察失败，再补最小实现。
- 已合并 05 集成基线 `567c0d4`，并重新 `pnpm install --frozen-lockfile`。全仓构建后实际 Electron `mcp-secrets.mjs` 通过，覆盖首条消息前缺项、UI 创建/更新/删除、全局不兜底、两个工作区同名不同假凭据、真实 stdio/认证 HTTP 调用、字面量 Header、IPC/模型不含秘密、DPAPI 重启恢复与共享声明不变；合并后 `mcp-workspace.mjs`（含主任务/子代理）及 `mcp-http.mjs` 回归均通过。
- 完整 normal pre-commit hooks 执行 ADR、E2E 定位/脚本、lint、格式、全仓 typecheck/test 与桌面/UI 构建；最终结果见提交及实现报告。未申请或使用真实个人账号；本票验证使用临时假凭据与本地协议服务。
- 06/07 接入注意事项已分别追加到下游票 Comments；watcher/在途保留及实际 OAuth 明确保留在对应票内。
