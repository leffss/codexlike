# 04: 端到端验收与 A/B 统计

**What to build:** 用真实 UI 与真实任务验证一期效果。`process-segments` e2e 场景断言：组头出现、点击展开见原卡、失败卡单列常驻、旧数据 fixture 维持同类相邻分组。另用 3–5 个新跑的多步任务，在同一份数据上分别按旧「同类相邻」与新「按轮聚合」计算过程行数，记录 A/B 降幅与 p50 / p90 / max；降幅达到 ≥60% 或按实测数据校准目标并更新 ADR 0041 的验收记录。统计脚本作为一次性验证工具留在本特性 `.scratch` 目录，不进入产品代码。

**Blocked by:** 02（按轮成组的基本呈现）、03（失败与特殊段边界）

**Status:** done

- [x] `process-segments` e2e 覆盖组头出现、展开见原卡、失败卡单列、旧数据回退 fixture
- [x] 至少 3 个新跑多步任务完成旧/新分组 A/B 统计，记录过程行数与降幅
- [x] 记录 p50 / p90 / max 观察值；降幅不足 60% 时用实测校准并更新 ADR 0041
- [x] agent-core 单测、UI 单测、相关 e2e 全部通过（直接取退出码，不接管道）
- [x] 统计脚本与结果留在本特性 `.scratch` 目录，可复核

## Comments

- 2026-12-05 实现者验收：`process-segments` e2e 已覆盖「同轮多调用 → 第 N 轮工具调用 · M 个调用」组头、展开见原卡/收起、失败卡组外单列且同轮前后两组 `data-round-number` 相同（`data-tool-round-id` 相同）、运行中轮次不成组、重启恢复轮组无用时、旧数据（无 `toolRoundId`）维持同类相邻旧组且无轮组头。相关场景 `process-segments` / `tool-result-specials` / `computer-use` / `work-plan` / `message-order` 全部实跑通过；UI 单测 927 通过。
- A/B 统计（`density.stats.test.ts`，结果 `density-results.json`，记录 `acceptance.md`）：agent-core 脚本化新跑 5 个任务 / 15 轮 / 273 次工具调用 / 60 个工具轮次，全部带 `toolRoundId`。旧「同类相邻」231 行、新「按轮聚合」81 行，降幅 64.9%（≥60%）；p50 15→5、p90 17→7、max 17→7。目标达成，未修改 ADR 0041。
- 2026-12-05 code review 修复复测（B4 样本扩展）：8 个任务 / 24 轮 / 324 次调用 / 87 个工具轮次（原 5 任务保留 + 连续单调用轮、1/4/2/1 混合大小、同名单轮失败切组）。同一份数据并排统计：合计旧 261 → 新 123 行，**总降幅 52.9%（<60%）**；分类 multi-call 180→60（66.7%）、failure-split 57→33（42.1%）、mixed-size 18→15（16.7%）、**single-call 6→15（+9 行，+150%）**。按 spec 校准条款把 ADR 0041 验收记录改为分类实测口径（多调用轮类仍 ≥60%，单调用轮子集单列观察），分组设计不变；证据见 `density-results.json` / `acceptance.md` §2.2。
- 2026-12-05 收尾：修复 `e914f29` 合入 `2cf5dc4`；合并后 UI 958、agent-core 844、process-segments / final-text-only / thinking e2e 全部通过。
