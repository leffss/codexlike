# 04：仅依据已选 diff 生成消息与草稿失效提示

**What to build:** 用户为本次选择生成提交消息，描述只来自已选改动；选择或内容变化后草稿保留并要求核对，旧模型结果不会覆盖新选择或用户编辑。

**Blocked by:** 02（刷新复核与勾选状态生命周期；传递依赖 01）

**Status:** ready-for-agent

依据：已定稿规格与决策；模型生成与真实 usage 入账先例见 [探索笔记](../notes.md)。

- [ ] 无选择时禁用生成；宿主同样拒绝空选择，不能退回全部文件列表。
- [ ] 模型只采用所选文件 diff 作为本次改动依据；未选 diff 不进入请求，不能仅凭任务历史或文件名推断本次提交内容。
- [ ] 主进程从可信选择状态读取 diff，不采信渲染端提供的任意文件内容；生成与范围、文件版本一致。
- [ ] 大 diff 输入有界且省略明确，不能为补足描述混入未选内容；新增、删除、重命名的选择语义与提交一致。
- [ ] 选择或内容变化保留草稿并标记「需要重新核对」；用户能重新生成或编辑确认，不能无感自动覆盖。
- [ ] 生成期间变化、切换任务、手动编辑或再次请求后，旧异步返回不覆盖新草稿、不误清有效失效提示。
- [ ] 失败显示原因、保留手写能力，不自动提交或重试；最终提交使用用户核对后的非空消息。
- [ ] 沿用既有 Provider Profile、模型调用与任务用量真实入账；模型凭据不进入渲染层，失败 usage 处理不退化。
- [ ] 在模拟模型捕获的实际输入中证明未选 diff 不存在；通过真实 UI／宿主行为验证范围变化、生成晚到与手动编辑。
- [ ] 相关真实 Electron 选择生成／修改范围／手写提交场景实跑通过；不调用真实付费模型。

## Comments

- 2026-12-05 票 01 交接：旧全量消息生成已在 UI 按钮禁用并 title 提示，同时 `IPC.git.commitMessage` 明确拒绝；原 provider 调用暂移除，`profiles` 注册参数保留供本票接回。不能只重新启用按钮而保留旧全量生成逻辑。`GitActions` 已有 `paths/checkToken` props 与本地 `commitDraft`，02 会提供选择版本/草稿失效挂接；请基于宿主可信 snapshot 的所选 diff 生成，并恢复既有 Profile/usage 逻辑。提交接口现为 `git.commit(taskId,message,paths,checkToken)`，空范围始终禁止。

- 2026-12-05：依赖 02 的选择版本和失效反馈，因此传递依赖 01；不依赖 03 的执行互斥实现。对生成结果的时效复核不能另造与提交检查不一致的文件版本口径。

- 2026-12-05 票 02 交接：`useCommitSelection`（`packages/ui/src/lib/use-commit-selection.ts`）返回 `paths/checkToken/version/notice`，按 renderer 运行期 bridge + task 记忆，刷新按仓库状态与文件 fingerprint 复核。`GitActions.selectionVersion` 接入此 version；`reviewedVersion` 与草稿一起按任务运行期保存，编辑确认或成功生成更新 reviewedVersion；`changes-draft-review` 提示选择/内容变化后重新核对。`generationScope`（task/selectionVersion/editVersion）及 `active` ref 是迟到生成挂点，04 启用生成时还需独立请求序号，避免同一scope重复请求晚到覆盖，并按scope守卫成功/失败/finally；提交是否需强制核对由本票补齐。
- 2026-12-05 票 02 宿主接口：git-ipc 不再持有256条全局快照缓存；`issueCheck` 为本次宿主随机密钥HMAC签名的 taskId + workspacePath + task epoch + baseline status 自包含凭证，`readCheck(checkToken, record.id, record.workspacePath)` 解签得到 `{status}`；poll不淘汰活跃选择，宿主无历史快照积累，成功提交退休该任务旧凭证，重启密钥轮换。04 请复用 `readCheck` 与 core 一致的 repositoryState/fingerprint复核，勿另造可信版本；renderer不能伪造或编辑基线。
