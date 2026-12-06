# 勾选文件提交：实施票索引

Status: done

2026-12-05 用户已批准现有 interface 的真实临时 Git 仓库测试、UI／IPC 行为测试、真实 Electron E2E，以及以下五票粒度与阻塞关系。行为与测试范围均已明确，不再进行额外 triage。

| 票                                                | 交付                                             | Blocked by        | 状态 |
| ------------------------------------------------- | ------------------------------------------------ | ----------------- | ---- |
| [01](issues/01-selected-commit-loop.md)           | 勾选提交闭环、原暂存保留、范围与 hooks／特殊状态 | 无                | done |
| [02](issues/02-review-freshness-and-selection.md) | 刷新复核与勾选状态生命周期                       | 01                | done |
| [03](issues/03-worktree-execution-exclusion.md)   | 同 Git 工作树执行保护与提交互斥                  | 01                | done |
| [04](issues/04-selected-diff-commit-message.md)   | 仅所选 diff 生成消息与草稿失效提示               | 02（传递依赖 01） | done |
| [05](issues/05-integrated-acceptance.md)          | 跨票集成验收与交付记录                           | 01、02、03、04    | done |

依赖关系：01 → 02 → 04；01 → 03；01–04 → 05。五票已按依赖完成实现、验证及最终审查修复，两轴独立复核通过，05 与规格已于 2026-12-06 关闭。集成分支为 `codex/selected-file-commit`。

- [规格](spec.md)：最终用户行为、interface 责任、测试约束与范围。
- [决策](decisions.md)：四轮已确认行为与最终定稿。
- [探索笔记](notes.md)：代码定位、验证性搜索、现有测试先例与实施风险。
- [验收记录](acceptance.md)：跨票矩阵、实际命令结果及已知边界。
- [审查记录](REVIEW.md)：Standards／Spec 原始发现、统一修复和独立复核结论。

每票的验收条件与交接已保存在票面。最终正常检查为 core 907 passed + 1 skip、desktop 731 passed + 1 skip、UI 968 passed；相关三个真实 Electron 场景通过，详情及未验范围见验收记录。
