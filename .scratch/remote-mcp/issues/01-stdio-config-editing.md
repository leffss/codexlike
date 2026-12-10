# 01: 现有 stdio 配置编辑与凭据边界整理

**What to build:** 用户可在设置中编辑既有 stdio 服务器并重新连接，旧配置和工具启停保持可用；同步整理可扩展的配置边界，使后续 HTTP 与工作区接入无需破坏现有调用链。

**Blocked by:** None (can start immediately)

**Status:** done

## Acceptance criteria

- [x] 设置页提供编辑入口，修改名称、命令、参数和环境变量后保存、重连，任务可调用更新后的服务器；删除和工具启停不回归。
- [x] 既有无传输类型的 stdio 配置可读取，升级与重启后仍可用；配置扩展保持旧调用方可工作，不先做破坏性全仓迁移。
- [x] 凭据默认遮蔽，普通状态查询不返回解密值；编辑时能区分保留原值、替换及清空，不能误把遮蔽占位符保存为秘密。
- [x] 加密不可用或保存失败时不写明文、不破坏原配置；错误及日志不泄露凭据。
- [x] 工具仍遵循现有执行审批、命名和启停语义；主任务与子代理链路回归通过。
- [x] 用假凭据覆盖编辑、失败及重启恢复；实跑相关 stdio Electron E2E。

## Context

以[已确认规格](../spec.md)为设计依据，接入事实和既有约束见[共享探索笔记](../notes.md)。前序票完成后的衔接注意事项记录在本票 Comments。

## Validation

涉及的逻辑运行针对性自动测试；任何界面交互变更均先全仓 pnpm build，再实跑相关 Electron E2E。检查命令直接取退出码，不接吞退出码的管道。

## Comments

### 01 实施与证据（2026-12-09）

- `mcp-store.updateServer` / `mcp-service.updateServer` 提供原子编辑与重连；`McpServerUpdateInput.env` 的 `null` 保留原密文、字符串替换（空字符串清空值）、省略键删除。读取旧无 type 配置不迁移；现有新增调用不变。状态视图只返回 env 名称和值为空字符串的遮蔽形态，不用秘密占位符回填编辑器。
- TDD 已观测 red → green：状态凭据遮蔽、编辑与重启恢复、失败保护、stderr 脱敏、相似前缀服务器启停隔离，以及 Electron 缺失编辑入口。对应测试在 `packages/desktop/tests/mcp/`、`packages/agent-core/tests/mcp/`、`packages/ui/tests/mcp-form.test.ts`；写入失败/替换失败与编辑重试在 `packages/desktop/tests/storage/json-file.test.ts`。
- 全仓 `pnpm build` 后实际运行 `pnpm --filter @codexlike/desktop run test:e2e:mcp`、`test:e2e:subagents`、`test:e2e:credentials` 均退出 0。覆盖设置页改名/参数/凭据编辑与重连、主任务调用、子代理调用编辑后的工具、启停及重启，首次保存立即强杀与旧 Electron 密文只读恢复。耐久性测试用真实 stdio fixture 的哈希证明收到相同凭据，普通状态仍遮蔽。
- `pnpm typecheck`、`pnpm lint`、E2E 定位器与脚本检查退出 0（lint 仅现有 10 个 Fast Refresh 警告）。全量各包检查：core 997 通过 / 1 跳过；UI 1010 通过；desktop 834 通过 / 1 跳过，另有无关 goal-guardrails 随机端口 `bad port` 一次失败，单独重跑该文件 13/13 通过。最终提交仍执行仓库完整 pre-commit 检查。
- 已合并集成 tip `6240da3`。遵守本票限定及父实现者禁止再派生代理的要求，完成本地 Standards/Spec 自查；最终两轴集成审查由编排流程执行。
