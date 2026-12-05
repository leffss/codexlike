# 05: 端到端验收与真实任务抽样

**What to build:** 用脚本化场景与真实任务验证源头减量是否兑现。脚本覆盖持续输出后静默、完全静默、会话退出、`output` / `none`、中断保留输出。真实任务抽样（test / build / dev server 启动）记录单命令 `terminal_read` 次数与主任务工具调用总数，对比基线；`read_file` 记录「同范围、无编辑」重复读观察值。结果写入 `acceptance.md`；未达目标时按实测校准 ADR 0042 的验收记录，而不是回退设计。

**Blocked by:** 01（终端等待模式核心）、02（长等待中断保留已读输出）、03（终端描述与长命令路由）、04（read_file 连续投影与读取引导）

**Status:** ready-for-human

- [x] 脚本化场景覆盖持续输出后静默、完全静默、会话退出、`output` / `none`、中断保留输出，全部通过
- [ ] 真实任务抽样（test / build / dev server 启动各一）记录单命令 `terminal_read` 次数 ≤2、主任务工具调用总数相对基线下降 ≥25%
- [ ] `read_file` 观察：脚本断言连续投影；真实任务记录「同范围、无编辑」重复读，目标下降 20%（观察值，不作硬门禁）
- [ ] 护栏：任务成功率不降、总耗时不变差
- [x] 结果写入 `.scratch/source-reduction/acceptance.md`，统计脚本与原始结果留在同目录可复核
- [ ] 未达标时按实测校准 ADR 0042 的验收记录，不改变等待与投影设计

## Comments

- 2026-12-05：实现与脚本化验收完成（集成分支提交 `11aeb06`、`cfae22e`）。详见 `acceptance.md`：5 个组合栈等待场景、脚本化 A/B（`terminal_read` 13→3、总调用 16→6，仅机制验证）、现有终端 e2e 三场景与全量 881 项测试均通过。
- 真实任务抽样**未执行**：本环境无真实 provider/token，且不读写用户 `~/.codexlike`。待人工在应用内跑 build / test / dev server 三类任务后运行 `node .scratch/source-reduction/stats.mjs` 复测；步骤见 `acceptance.md` §3。未声明 ≥25% 真实任务降幅，未改动 ADR 0042 设计。
- 因此本票置 `ready-for-human`；其余四张实现票均已 `done`。
