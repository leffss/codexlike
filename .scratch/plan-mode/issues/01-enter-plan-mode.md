# 01 进入计划模式

Status: done

Blocked by: None

实现 spec.md 中模式选择到真实代理行为的完整路径。上下文见 ../notes.md。测试边界已获用户确认，使用 tdd。

- [x] 新建与已有任务可通过模式选择器和 /plan 进入计划模式，选择按任务保存。
- [x] 每条发送固定 default / plan 快照，两类排队与重启兼容，旧记录默认 default。
- [x] 主代理与子代理遵守计划提示，计划模式拒绝 update_plan，问答可回答后继续，默认模式保持工作计划行为。
- [x] 保留调查终端与检查工具，沿用审批。
- [x] 活跃目标先由用户暂停才可进入计划模式，计划模式发起或恢复目标需先切回默认模式。
- [x] 为后续方案呈现保存消息所属模式，提供必要的类型化接入点。
- [x] 完成类型检查与相关行为测试，在下游票追加接入说明。

## Comments

- 实现 CollaborationMode（default / plan）、发送快照、Workbench 偏好/新建任务保存、两队列 SQLite 迁移、主/子代理提示与 update_plan 拒绝、消息所属模式留存，以及目标互锁。旧数据缺少字段等价 default，保持缺省形状兼容。
- TDD：AgentTask.sendMessage 计划行为测试先红后绿；两类真实 SQLite 队列模式恢复测试先红后绿。相关 core 191 tests、desktop 55 tests、UI 867 tests 通过；pnpm typecheck、pnpm build 通过。
- 新增真实桌面入口验收 `pnpm test:e2e:plan-mode`，实跑通过：新建选择器→问答回答后续跑→已有任务 /plan（含重复）→重启恢复→切回默认发送。完整方案展示/实施仍交票02，完整验收交票03。
