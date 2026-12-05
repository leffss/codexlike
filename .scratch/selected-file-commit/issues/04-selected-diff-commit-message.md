# 04：仅依据已选 diff 生成消息与草稿失效提示

**What to build:** 用户为本次选择生成提交消息，描述只来自已选改动；选择或内容变化后草稿保留并要求核对，旧模型结果不会覆盖新选择或用户编辑。

**Blocked by:** 02（刷新复核与勾选状态生命周期；传递依赖 01）

**Status:** done

依据：已定稿规格与决策；模型生成与真实 usage 入账先例见 [探索笔记](../notes.md)。

- [x] 无选择时禁用生成；宿主同样拒绝空选择，不能退回全部文件列表。
- [x] 模型只采用所选文件 diff 作为本次改动依据；未选 diff 不进入请求，不能仅凭任务历史或文件名推断本次提交内容。
- [x] 主进程从可信选择状态读取 diff，不采信渲染端提供的任意文件内容；生成与范围、文件版本一致。
- [x] 大 diff 输入有界且省略明确，不能为补足描述混入未选内容；新增、删除、重命名的选择语义与提交一致。
- [x] 选择或内容变化保留草稿并标记「需要重新核对」；用户能重新生成或编辑确认，不能无感自动覆盖。
- [x] 生成期间变化、切换任务、手动编辑或再次请求后，旧异步返回不覆盖新草稿、不误清有效失效提示。
- [x] 失败显示原因、保留手写能力，不自动提交或重试；最终提交使用用户核对后的非空消息。
- [x] 沿用既有 Provider Profile、模型调用与任务用量真实入账；模型凭据不进入渲染层，失败 usage 处理不退化。
- [x] 在模拟模型捕获的实际输入中证明未选 diff 不存在；通过真实 UI／宿主行为验证范围变化、生成晚到与手动编辑。
- [x] 相关真实 Electron 选择生成／修改范围／手写提交场景实跑通过；不调用真实付费模型。

## Comments

- 2026-12-05 票 01 交接：旧全量消息生成已在 UI 按钮禁用并 title 提示，同时 `IPC.git.commitMessage` 明确拒绝；原 provider 调用暂移除，`profiles` 注册参数保留供本票接回。不能只重新启用按钮而保留旧全量生成逻辑。`GitActions` 已有 `paths/checkToken` props 与本地 `commitDraft`，02 会提供选择版本/草稿失效挂接；请基于宿主可信 snapshot 的所选 diff 生成，并恢复既有 Profile/usage 逻辑。提交接口现为 `git.commit(taskId,message,paths,checkToken)`，空范围始终禁止。

- 2026-12-05：依赖 02 的选择版本和失效反馈，因此传递依赖 01；不依赖 03 的执行互斥实现。对生成结果的时效复核不能另造与提交检查不一致的文件版本口径。

- 2026-12-05 票 02 交接：`useCommitSelection`（`packages/ui/src/lib/use-commit-selection.ts`）返回 `paths/checkToken/version/notice`，按 renderer 运行期 bridge + task 记忆，刷新按仓库状态与文件 fingerprint 复核。`GitActions.selectionVersion` 接入此 version；`reviewedVersion` 与草稿一起按任务运行期保存，编辑确认或成功生成更新 reviewedVersion；`changes-draft-review` 提示选择/内容变化后重新核对。`generationScope`（task/selectionVersion/editVersion）及 `active` ref 是迟到生成挂点，04 启用生成时还需独立请求序号，避免同一scope重复请求晚到覆盖，并按scope守卫成功/失败/finally；提交是否需强制核对由本票补齐。
- 2026-12-05 票 02 宿主接口：git-ipc 不再持有256条全局快照缓存；`issueCheck` 为本次宿主随机密钥HMAC签名的 taskId + workspacePath + task epoch + baseline status 自包含凭证，`readCheck(checkToken, record.id, record.workspacePath)` 解签得到 `{status}`；poll不淘汰活跃选择，宿主无历史快照积累，成功提交退休该任务旧凭证，重启密钥轮换。04 请复用 `readCheck` 与 core 一致的 repositoryState/fingerprint复核，勿另造可信版本；renderer不能伪造或编辑基线。

- 2026-12-06 实现与测试 seams：`git.generateCommitMessage(taskId, profileId, paths, checkToken)` 只传范围与凭证；git-ipc 复用 HMAC `readCheck`，通过 `GitService.selectedDiff` 在读取前后与模型结算后复核同一 repositoryState/fingerprint。模型入参已改为 `selectedDiff`，不再接收任务记录；旧 goal-continuation 测试中“提交提示应含用户/助手历史”的断言随旧接口移除，改由真实 IPC 捕获 HTTP 输入同时证明任务历史和未选正文均未进入请求。凭据和 usage 处理仍在宿主；无效/迟到草稿已花用量仍入账，模型失败 maxRetries=0。
- 2026-12-06 范围与草稿：diff 采用 HEAD→完整工作区版本，字面 pathspec 覆盖子目录/特殊名称并包括 rename 两端；新增/无 HEAD 用双侧内容，二进制明确省略，模型输入最多 30000 字符并标注省略。GitActions 保留任务草稿和 reviewedVersion，失效草稿禁止提交；用户编辑确认或当前版本重新生成后恢复。独立请求序号+任务/选择版本/编辑版本隔离成功、失败和收尾，生成时仍可重新生成或调整选择。
- 2026-12-06 晚到验证归属：真实 GitActions + deferred IPC 确定性验证同范围逆序成功/错误/收尾、手写编辑、范围变化、任务切换；真实 GitIPC + 临时 Git + held 本地 HTTP 响应验证模型过程中磁盘变化拒收草稿且 usage 继续累计。Electron changes 场景负责实际所选模型输入、内容/范围失效及手写消息真实提交，不以固定 sleep 充当旧请求已结算的证据。
- 2026-12-06 平台限制：本机 Windows 创建文件 symlink 返回 EPERM；已按 lstat/readlink 只读取链接自身目标字符串，避免新增链接把未选目标正文带入 prompt。POSIX 真实 Git symlink 用例在 Windows 明确 skip，不能视为本机已实测链接。普通/二进制/新增/删除/重命名路径均在本机真实 Git 验证。

- 2026-12-06 最终验证（基于 integration 2e50ff5，含 01–03）：`pnpm typecheck`、`pnpm lint`（0 error、8 个已有 fast-refresh warning）、`pnpm test` 均通过；core 65 files / 901 passed + 1 Windows symlink skip，desktop 83 files / 731 passed + 1 原有 skip，UI 77 files / 968 passed。`pnpm check:adr`、`pnpm check:e2e-locators`、`git diff --check HEAD` 通过；源码冻结后统一 `pnpm build` exit 0，再运行 `pnpm --filter @codexlike/desktop run test:e2e:changes` exit 0，未调用付费模型。
- 2026-12-06 Electron 实测补充：初次运行发现旧测试在范围变化后 fill 相同草稿文字不会触发 React onChange，新提交复核因此正确保持禁用；已把测试改为真实清空/重新编辑，并断言失效提示消失，随后完整场景通过。未放宽按钮保护、未加超时或跳过。另一次并发全仓测试曾让既有两个 5000ms Git 用例超时；错开重型测试后定向 34/34 与最终全仓均通过，没有修改既有超时。
