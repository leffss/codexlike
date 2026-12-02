# 03 完整验收

Status: done

Blocked by: 01, 02

针对 spec.md 完整验收并修复发现的问题，遵守 CODING_STANDARDS.md 的真实输入路径和初始态覆盖规则。

- [x] desktop e2e 覆盖新建和已有任务模式选择、调查问答、方案展示修订、显式实施和历史恢复。
- [x] 验证模式队列快照、旧数据兼容、目标互锁与重复实施防护。
- [x] 构建、类型检查、相关测试和新增 e2e 实跑通过，直接检查退出码。
- [x] 更新 GLOSSARY 与必要 ADR，逐条记录验收结果并关闭各票。

## Comments

- 票01新增 `packages/desktop/e2e/plan-mode.mjs` 和根/package scripts `test:e2e:plan-mode`，已实跑通过入口/问答/重启基础场景。请扩展方案修订/实施与完整验收，并将场景加入 `test:e2e:all`。
- 已覆盖核心 AgentTask 模式策略/update_plan/子代理/问答续跑，desktop 模式快照/两队列 SQLite 重开/目标互锁。旧记录缺省模式用 `parseCollaborationMode` 或 `?? "default"`；不要要求所有旧对象补显式字段。
- 运行相关测试时避免与 build 并行：包 test 前置 core build 会刷新 dist mtime，e2e 新鲜度门要求随后重建 UI/desktop。入口 e2e 重启时需等加载结束后的选择器值，初始挂载会短暂显示默认值。

- 票02接入：core 浏览器安全出口提供 `parseProposedPlan` / `latestProposedPlan`，宿主和UI共享识别规则（独立标签行、跳过反引号/波浪号围栏及缩进代码）。流式段继承 assistant-start.collaborationMode；历史段使用 StoredMessage.collaborationMode，缺省仍等价 default。
- 实施 API 为 `tasks.implementPlan(taskId, messageId): Promise<WorkbenchEntry>`；仅信任宿主消息，不接收renderer方案正文。最新方案来自最新有效用户轮的最后完整plan块，后续用户消息、普通助手回复、未完成块或中断回复会使旧方案失效。准备过程中再次校验，任务忙、队列未消费、非plan、跨任务或旧ID均拒绝；失败重试测试使用真实并发闸门。
- 宿主接受实施消息后更新工作现场模式并返回权威revision。UI经 `workspaceState.updatePreferencesFromHost` / `persistent-workbench.updateFromHost` 与本地patch串行，避免revision冲突和覆盖同期输入、阅读位置、偏好编辑；实施期间明确重新选择plan也会保留。
- UI testid：`proposed-plan`（全部历史方案与流态方案），`implement-plan`（仅最新完整方案所在的唯一正文段）。入口使用最新回复本身的模式，不能拿当前选择器给历史消息归类。扩展 e2e 覆盖真实问答、标签分片、围栏示例、修订流不可实施旧案、重启新旧方案、双击只发一次默认模式实施。请票03运行完整套件与既有 e2e 回归，将场景加入全套入口。

### 票03验收（2026-12-02）

- 独立 worktree 从 integration `aef6c81` 开始，先执行 `pnpm install --frozen-lockfile`，退出码 0。
- 初次完整测试发现 browser-stub 缺 `tasks.implementPlan`，既有契约守护测试报红；补为预览环境明确拒绝实施后，`pnpm --filter @codexlike/ui exec vitest run tests/browser-stub.test.ts --maxWorkers=4 --testTimeout=30000` 的 21 项测试通过。
- `pnpm -r exec vitest run --maxWorkers=4 --testTimeout=30000` 完整复跑退出码 0：core 63 文件 / 817 通过，desktop 79 文件 / 702 通过 / 1 既有跳过，UI 75 文件 / 870 通过。未修改超时配置。
- `pnpm typecheck`、`pnpm build`、`pnpm lint`、`pnpm check:adr`、`pnpm check:e2e-locators` 均退出码 0；lint 有 9 项既有 Fast Refresh 警告，无错误。未用管道截断任何检查命令。
- 构建后串行执行 `pnpm --filter @codexlike/desktop run test:e2e:plan-mode`、`test:e2e:commands`、设置 `CODEXLIKE_E2E_INTERACTION_CASE=questions` 的 `test:e2e:interactions`、`test:e2e:goal-controls`，均退出码 0。plan-mode 包含新建初始态、已有任务选择器与 /plan、真实问答、流式标签、代码示例、修订、重启新旧方案及双击只发一次默认模式实施；目标控制包含暂停/恢复/编辑/清除及重启。
- 模式输入队列提交快照、两类队列 SQLite 重开与缺省字段兼容、目标互锁、宿主实施校验和失败重试由已有真实 IPC/存储测试验证。本轮未重复添加等价测试。
- 将 `plan-mode.mjs` 加入 desktop 的 `test:e2e:all` 固定列表，核对并补充 GLOSSARY 的 /plan 入口与计划模式定义、ADR 0037 的方案失效和宿主实施重试语义。
- 已合入双轴审查修复 `e9ba4e9`。扩展真实 `plan-mode.mjs` mock 响应，使普通代码示例的围栏与实际方案均跨思考过程段，并保留标签分片；断言初稿正文与验证步骤均可读、围栏示例不被认作方案，重启前即存在唯一实施入口。修复前以等待「方案初稿」超时实跑报红（退出码 1），修复后重建实跑通过（退出码 0）。
- 合入修复后先遇到绕过包 test 前置构建导致的旧 core dist 假红（`parseProposedPlanRanges is not a function`）；执行 `pnpm typecheck` 重建 core 后，完整 `pnpm -r exec vitest run --maxWorkers=4 --testTimeout=30000` 再次退出码 0：core 63 文件 / 817 通过，desktop 79 文件 / 702 通过 / 1 跳过，UI 76 文件 / 876 通过，总计 2395 通过 / 1 跳过。
- 最终 `pnpm typecheck`、`pnpm build`、`pnpm lint`、`pnpm check:adr`、`pnpm check:e2e-locators` 均退出码 0；lint 仍为相同的 9 项警告。最终构建后 `pnpm --filter @codexlike/desktop run test:e2e:plan-mode` 退出码 0，完整覆盖跨段方案、修订、重启与双击实施。其余三个相关 Electron 回归沿用上述已通过结果。票01/02已 done，本票全部验收完成。
