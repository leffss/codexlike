# 勾选文件提交：实施票索引

Status: ready-for-agent

2026-12-05 用户已批准现有 interface 的真实临时 Git 仓库测试、UI／IPC 行为测试、真实 Electron E2E，以及以下五票粒度与阻塞关系。行为与测试范围均已明确，不再进行额外 triage。

| 票                                                | 交付                                             | Blocked by        | 状态            |
| ------------------------------------------------- | ------------------------------------------------ | ----------------- | --------------- |
| [01](issues/01-selected-commit-loop.md)           | 勾选提交闭环、原暂存保留、范围与 hooks／特殊状态 | 无                | done            |
| [02](issues/02-review-freshness-and-selection.md) | 刷新复核与勾选状态生命周期                       | 01                | done            |
| [03](issues/03-worktree-execution-exclusion.md)   | 同 Git 工作树执行保护与提交互斥                  | 01                | done            |
| [04](issues/04-selected-diff-commit-message.md)   | 仅所选 diff 生成消息与草稿失效提示               | 02（传递依赖 01） | done            |
| [05](issues/05-integrated-acceptance.md)          | 跨票集成验收与交付记录                           | 01、02、03、04    | ready-for-agent |

依赖关系：01 → 02 → 04；01 → 03；01–04 → 05。01–04 已完成各自实现与审查；05 进行跨票验收，最终集成审查及规格关单仍待完成。

- [规格](spec.md)：最终用户行为、interface 责任、测试约束与范围。
- [决策](decisions.md)：四轮已确认行为与最终定稿。
- [探索笔记](notes.md)：代码定位、验证性搜索、现有测试先例与实施风险。
- [验收记录](acceptance.md)：跨票矩阵、实际命令结果、限制及待审查边界。

每票单独实现、测试与审查，先满足阻塞再推进。源码改变后按仓库规定重建并跑相关 Electron E2E。实现者将接入变化追加到下游票的 Comments；关单时逐条勾选验收，不只在对话中汇报。本轮实现已经推进至 05；最终审查通过且所有必要工作完成后才关闭 05 与规格。
