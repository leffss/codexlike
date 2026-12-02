# 03 完整验收

Status: ready-for-agent

Blocked by: 01, 02

针对 spec.md 完整验收并修复发现的问题，遵守 CODING_STANDARDS.md 的真实输入路径和初始态覆盖规则。

- [ ] desktop e2e 覆盖新建和已有任务模式选择、调查问答、方案展示修订、显式实施和历史恢复。
- [ ] 验证模式队列快照、旧数据兼容、目标互锁与重复实施防护。
- [ ] 构建、类型检查、相关测试和新增 e2e 实跑通过，直接检查退出码。
- [ ] 更新 GLOSSARY 与必要 ADR，逐条记录验收结果并关闭各票。

## Comments

- 票01新增 `packages/desktop/e2e/plan-mode.mjs` 和根/package scripts `test:e2e:plan-mode`，已实跑通过入口/问答/重启基础场景。请扩展方案修订/实施与完整验收，并将场景加入 `test:e2e:all`。
- 已覆盖核心 AgentTask 模式策略/update_plan/子代理/问答续跑，desktop 模式快照/两队列 SQLite 重开/目标互锁。旧记录缺省模式用 `parseCollaborationMode` 或 `?? "default"`；不要要求所有旧对象补显式字段。
- 运行相关测试时避免与 build 并行：包 test 前置 core build 会刷新 dist mtime，e2e 新鲜度门要求随后重建 UI/desktop。入口 e2e 重启时需等加载结束后的选择器值，初始挂载会短暂显示默认值。
