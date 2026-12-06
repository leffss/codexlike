# 05：完整提交流程集成验收与交付记录

**What to build:** 用隔离的真实应用验证四票组合后的完整流程，提供实际提交、原暂存内容和任务恢复的可复核证据；完成必要文档更新与交付记录，不以单测全绿替代 Electron 验收。

**Blocked by:** 01、02、03、04（全部实现票）

**Status:** done

依据：已定稿规格及完整验收场景；验证入口与隔离要求见 [探索笔记](../notes.md)。本票是跨票组合验收，各实现票仍须完成自身测试。

- [x] 先构建最新 core／desktop／UI 产物，执行相关 Electron 场景，不加载旧 dist。
- [x] 新增与修改、删除、范围内重命名、已选部分暂存、未选部分暂存、工作区子目录组合均验证实际 commit tree 与 index／磁盘状态。
- [x] 跨范围重命名、冲突、进行中的 merge／rebase／cherry-pick 明确阻止普通提交，仍可看 diff，恢复正常状态后可继续。
- [x] 选择后内容变化、分支／HEAD／暂存区变化、任务切换和重启行为与失效规则一致。
- [x] 消息生成只含所选 diff，范围变化及晚到结果不会误覆盖草稿，手写核对路径可完成提交。
- [x] 同树子目录任务阻止提交、提交期间新执行／输入队列／任务排队／目标续跑暂缓并正常唤醒；独立 Worktree 不受影响，存活终端不永久阻止提交。
- [x] hooks 正常执行，失败不自动重试，消息和仍有效勾选可继续使用；原暂存、临时状态和外部修改处理均有证据。
- [x] 新增或调整的 Electron 场景进入适当套件；既有全部提交断言与说明更新为显式选择，不静默删去覆盖。
- [x] 运行仓库规定的类型、lint、单测及必要专项检查，直接记录退出码；相关交互面 E2E 必须实跑，不能用 jsdom 全绿替代。
- [x] 更新面向用户的功能说明，交付记录写清构建／命令／实际结果／未验证限制；不声称锁住外部程序。
- [x] 完成集成代码审查并处理发现，最终变更后对受影响路径重建复验；未达项保持未勾选。
- [x] 关单时逐条勾选各票验收条件，所有真实必要工作完成后才将规格标记完成；不凭文档已发布或测试计划存在宣告交付。

## Comments

- 2026-12-05：本票不取代 01–04 各自回归。不得读取真实用户数据库或凭据；只使用临时仓库、隔离应用数据及本地 mock 模型。

- 2026-12-06 票 03 交接：生产 `main.ts` 必须把同一个 `createWorktreeAdmission` 同时传给 `registerTaskHandlers` 与 `registerGitHandlers`；不要各建一个 owner map。Git 入口在 02 的可信 `readCheck(checkToken, taskId, workspacePath)` 后 acquire，并在整个提交/错误复核 finally release；status 原因用 core reason 优先，再补工作树执行/提交原因。真实身份是独立 git-dir 的 realpath，不能改成 common-dir 或 workspacePath 相等。
- 2026-12-06 票 03 交接：不要将 release 接成 queues.onIdle（会提前兑现插话完成/解除用户暂停）。当前 release 只 queues.pump + runQueuePump；输入队列内部 dispatch 保留原 Promise 等待，取消或 owner release 撞泵时有一次重泵。满员先经 taskQueue.gate，受锁 FIFO 队首不绕过；goalResume 在 active transition 前等待。compact、implementPlan 和内部续跑共用最终占位保护，退出用 admissionStop 取消等待。
- 2026-12-06 票 03 验证入口：上述六个 desktop 定向文件 77 tests/typecheck/lint/build 均 exit 0；整合 02 后 changes/goal-continuation/input-queue-pause Electron 均 exit 0。changes 新增同树另一子目录任务在途时 panel 原因、提交 disabled、仍可勾选与直接 IPC 拒绝，再结束活动并实际提交；selected-commit-ipc 与 task-queue-ipc 另有真实 TCP hook 栅栏竞争与 linked Worktree。05 仍需运行自己的完整跨票组合矩阵，尤其 04 消息生成与锁/失效的组合，不可仅复用本票结果宣告全部完成。

- 2026-12-06 票 03 正常 hooks 补充：全仓回归暴露首个 send 新增微任务与取消原因会改变既有删除/归档错误提示；已保留首个发送同步准备入口，取消等待携带原具体原因，原 workbench-ipc 断言未改。新增其30个回归后七文件107 tests exit0；后续对相关新准入增加异步点时请继续保留这组竞争契约。

- 2026-12-06 票 04 接口交接：`generateCommitMessage(taskId,profileId,paths,checkToken)` 必须保留明确范围/宿主凭证；`GitService.selectedDiff` 复用 core status 的 repositoryState/fingerprint，不能把 renderer diff 或任务历史重新接入 prompt。HEAD→工作区 patch 使用 top,literal pathspec，rename 含两端，模型输入有界并明确省略。调用失败不自动重试，宿主 usage 即使空白或后置复核拒收仍入账。
- 2026-12-06 票 04 UI/验证交接：`changes-generate-message` 空选择禁用，生成中可再次请求；`changes-draft-review` 对范围/内容版本变化提示核对，并禁用提交，编辑或新生成确认当前版本。四个真实 GitActions seam 测试用 deferred IPC 证明请求序号、范围/编辑/任务切换隔离；selected-commit-ipc 使用真实临时 Git 和 held HTTP 证明磁盘变化后迟到结果拒收且 usage 保留；changes Electron 捕获实际请求证明未选 diff 不存在，再执行修改范围/内容与手写提交。05 仍需完整组合验收。新增文件 symlink 的 POSIX 实仓库测试在 Windows 因 EPERM 明确 skip，本机不能声称已验证该平台能力。

- 2026-12-06 票 04 最终实测：整合 03 后全仓 core 901 passed+1 Windows symlink skip / desktop 731 passed+1 原有 skip / UI 968 passed；typecheck、lint、统一 pnpm build 和真实 Electron changes 均通过。changes 已覆盖实际 selected-only 生成请求（README 未选暂存/正文不入输入）、内容/分支失效后的真实编辑确认、03 同树保护、手写最终消息提交及原暂存保留、重启空选择和非 Git 降级。注意相同值 fill 不能当作编辑确认；应真实编辑或重新生成，不能为复用旧 E2E 而取消 draftNeedsReview 禁用。完整验收票仍需独立完成跨票矩阵。

- 2026-12-06 票 05 验收实现：已快进合入 920aad1（01–04），产品 packages tree 与已验证 b9fb510 相同。完整矩阵与命令/退出码见 [acceptance.md](../acceptance.md)。新增真实 merge/rebase/cherry-pick 冲突→外部 abort→所选提交恢复、提交后目录清理 EBUSY 的真实 Git 回归（先红再绿），以及 Electron 真实存活用户终端不阻止提交/不被提交终止。最终源码冻结统一 build 后 changes、goal-continuation、input-queue-pause 均 exit 0；前期 freshness 拒绝、并跑超时和 E2E 刷新等待问题如实留记录，未放宽产品保护或全局超时。
- 2026-12-06 审查交接：本票前十项为实现/验证结果；最后两项「完成集成代码审查」与「最终关单」有意保留未勾选，由父代理进行独立 Standards + Spec 审查、处理发现并按最终变更复验后再关单。05 与 spec 仍为 ready-for-agent，不能据本记录宣称全功能完成。

- 2026-12-06 最终关单：完整审查以 `f09b250` 为基线；Standards 原 P3 快照重复与 Spec 原 P2 合法 `..notes` 路径问题已在 `c184460` 修复，并合入 `607be20`。真实 Git／workspace 安全 50 passed + 1 skip、宿主 116 passed，统一构建及三个受影响 Electron 场景通过；正常 hooks core 907 + 1 skip、desktop 731 + 1 skip、UI 968 全通过。两名原审查代理分别独立复核：原问题已解决，修复增量无新的明确规范／规格问题。现勾选最后两项并关闭本票及规格；限制沿用 acceptance.md，不宣称已运行全 Electron 或打包发行。
