# 01：勾选文件提交闭环与原暂存保留

**What to build:** 用户在现有改动面板明确勾选文件，检视后提交完整工作区版本；只有所选文件进入提交，未选文件及其已有暂存内容保持原状。覆盖工作区范围、通常文件类型、正常 hooks 与特殊 Git 状态，提供可独立演示的 UI → 宿主 → 真实 Git → 状态反馈闭环。

**Blocked by:** None (can start immediately)

**Status:** done

依据：已定稿规格与决策；代码导航与实施风险统一见 [探索笔记](../notes.md)。本票拥有提交行为与基础检查，后续票补齐持续刷新生命周期、执行互斥与消息生成。

- [x] 默认全不选，提供逐文件、全选／取消全选；打开 diff 不等于勾选；按钮为「提交已选 N 个文件」，空选择不可提交，不能回退全量提交。
- [x] 支持新增、修改、删除与工作区范围内重命名；选中文件即使原先仅部分暂存，也提交其当前完整工作区版本。
- [x] 未选文件不进入提交，磁盘内容及其完整／部分暂存状态保持；用真实 commit tree 与 index 内容验证，不能只断言命令参数或 status 干净。
- [x] 工作区为仓库子目录时严格限制文件范围；源／目标任一跨范围的重命名明确不支持，不产生半个重命名提交。
- [x] 宿主校验任务、已选集合、文件路径与所检视状态；直接调用宿主接口也不能绕过范围与变化检查，不接受渲染端自报可信状态。
- [x] 基础提交前复核存在：已选文件变化则停止，分支／HEAD／暂存区变化则停止并清空勾选，消息草稿保留；后续刷新联动由票 02 补齐。
- [x] 正常运行已有 hooks；hook 拒绝时失败可见、不自动重试；不带入未选内容，不无条件还原外部工具或 hook 的修改。
- [x] 应用临时状态在成功／失败清理；不能删除外部 Git 锁或破坏原暂存。明确区分未提交失败与提交已创建后的后置错误，不能误导用户重复提交。
- [x] 未解决冲突及进行中的 merge／rebase／cherry-pick 禁用界面提交并说明原因，仍可检视 diff；状态正常后恢复。
- [x] 成功显示提交标识、刷新实际仓库状态并清空本次选择；失败保留消息及仍有效勾选，变化按规则失效。
- [x] 原有“按全部变更生成消息”入口在选择语义接入前不可继续用于勾选范围；可暂时禁用并提示，票 04 恢复符合范围的生成能力。
- [x] 真实临时 Git 仓库覆盖未选部分暂存、已选部分暂存、子目录、通常文件类型、路径边界、hooks 与失败；UI／宿主回归及相关 Electron 改动面板场景实跑通过。
- [x] 向后续票交付选择／可信检查状态／提交结果的稳定约定，在本票 Comments 与下游票 Comments 留交接；不提前宣布整个功能完成。

## Comments

- 2026-12-05：用户已确认测试范围、五票粒度和依赖，直接 ready-for-agent。索引策略未预定，必须先用隔离真实 Git 验证 hooks、原暂存与范围约束的相容性。全功能交付由票 05 验收。
- 2026-12-05 实现衔接：`GitService.commitSelected(message, paths, checkedStatus)` 是明确范围提交入口；`GitStatus` 带 `checkToken`、`repositoryState`，文件带 `fingerprint` / `blockedReason`。宿主 `registerGitHandlers` 保存自己发出的状态，IPC `git.commit(taskId, message, paths, checkToken)` 只查宿主状态，不信任渲染端回传指纹。失败复核返回 `invalidation: repository | files` 及 `invalidPaths`；成功后置问题返回 `committed: true` + `warning`，不得自动重试。
- 2026-12-05 索引机制：私有候选索引从 HEAD（无 HEAD 时空树）加入所选整文件；真正 commit 委托原 pre-commit、prepare-commit-msg、commit-msg、post-commit、post-rewrite、reference-transaction、post-index-change，保留参数/stdin/cwd；最后 commit-msg gate 和 reference-transaction prepared gate 拒绝候选 tree / 真实 index / 分支 HEAD 改写。只改磁盘的 hook 也被最终重新读取所选文件发现。内部私有 index 准备、比对和同步使用仅本次进程的空 hooksPath，避免额外触发 post-index-change；这不跳过真正提交的用户 hooks，也不写 Git 配置。
- 2026-12-05 安全边界：成功后独占创建真实 `index.lock`，在原索引副本中只同步所选路径；真实 index 并发变化时不覆盖，已有外部锁不删除。失败不还原工作区、不撤销 hook/外部真实索引写入。私有 hook 暂存与原生 `commit --only` 的隔离暂存相同，不写回真实 index；hook 磁盘修改保留。不承诺任意外部进程并发写入的事务性。后续 02 补持续刷新失效及任务记忆，03 补宿主执行准入互斥，04 恢复所选 diff 消息生成。

- 2026-12-05 验证：TDD 首 slice `commitSelected` 不存在 red → 所选整文件/未选部分暂存真实 tree 与 index green；hook 只改磁盘、hook unset 私有 index 写真实 index、文件消失分别先 red 再 green；UI 默认不选/打开 diff 不勾选先 red 再 green。最终 `pnpm --filter @codexlike/agent-core test -- tests/git/git-service.test.ts` 34 passed；desktop `tests/git/selected-commit-ipc.test.ts` 1 passed；UI `tests/rail-diff-refresh-ui.test.tsx` 5 passed；`pnpm typecheck`、`pnpm lint`（8 既有 warnings）、`pnpm build` exit 0；完整真实 Electron `test:e2e:changes` exit 0（checkbox、计数、未选部分暂存 tree/index/磁盘断言、同路径 diff、重启及非 Git 降级）。首次 E2E 因并行 typecheck 重建 core 与源码更改触发产物新鲜度检查而停止，完整重新构建后全程通过；未把该失败算通过。测试仅使用隔离临时仓库/数据与本地 mock 模型。
