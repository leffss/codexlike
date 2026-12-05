# 02：刷新复核与勾选状态生命周期

**What to build:** 用户刷新、切换任务、返回改动面板或重启应用时，选择不会悄悄扩大或沿用失效内容；提交前检视与真实仓库状态不一致时能明确停止，消息输入不丢失。

**Blocked by:** 01（勾选文件提交闭环与原暂存保留）

**Status:** ready-for-agent

依据：已定稿规格与决策；代码导航与测试先例见 [探索笔记](../notes.md)。在票 01 的基础可信检查状态上完成 UI、宿主和真实仓库变化的联动。

- [ ] 勾选按任务在本次应用运行期间保存；切换再返回先复核，不串用其他任务选择；重启后全部不选，不新增勾选持久化。
- [ ] 刷新新增文件不自动选中；已选文件内容变化、消失或重命名取消对应勾选并提示，其他未变化项保留。
- [ ] 同路径、同变更类型但内容已变也能失效；不能依赖现有状态列表相等判断或单独 mtime 作为内容未变证明。
- [ ] 返回任务、手动刷新、聚焦及既有后台状态刷新时，与当前任务和可信检视状态一致；迟到请求不能恢复过期勾选。
- [ ] 提交前发现文件变化停止整个本次提交；分支、HEAD 或暂存区变化停止提交并清空选择；刷新到真实状态，保留消息草稿。
- [ ] 错误、提交完成、取消选择及任务消失等路径不会使旧请求覆盖当前任务状态；失败后仍有效选择按已确认规则保留。
- [ ] 草稿需要重新核对的状态能够供票 04 使用，选择或内容变化不能自动覆盖草稿。
- [ ] 真实 Git 变化回归与真实 UI 行为覆盖内容变化、分支／HEAD／索引变化、任务切换、晚到请求及重启；相应 Electron E2E 实跑通过。
- [ ] 在下游票 04 Comments 留选择版本、复核结果与草稿失效挂接约定。

## Comments

- 2026-12-05：依赖 01 的提交与检查状态约定。与票 03 无业务阻塞关系，可独立推进；触及共同宿主 interface 时协调变更，不能各维护一套可信状态。
- 2026-12-05 票 01 交接：`GitStatus.checkToken/repositoryState` 与 `GitFileChange.fingerprint` 已由 core.status 生成；IPC 宿主 `checks` 保存可信状态（全局上限 256 条，长期勾选凭证保留策略可在本票调整）。提交传 `paths, checkToken`；不要把渲染端 fingerprint 当可信状态。`GitCommitResult.invalidation` 为 `repository|files`，后者带 `invalidPaths`；宿主对 hook 失败后也复核真实状态并返回失效范围。
- 2026-12-05 UI 接口：`RailPanel` 的 `commitPaths/commitCheckToken` 当前独立于 `selectedPath`，首次勾选冻结 token；基础版本切任务清空，不包含本票要求的按任务记忆。`GitActions` 新 props `paths/checkToken/blockedReason/onInvalidate/onSelectAll/onSuccess`；成功清选择、失败保留草稿并刷新。请本票建立完整刷新生命周期，并在 `useGitStatus.sameStatus` 比较指纹与仓库状态，避免安静刷新吞掉同路径内容变化。checkbox aria 为 `提交 <path>`，testid `changes-file-checkbox`，全选 `changes-select-all`。
