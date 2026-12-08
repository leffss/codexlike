# 06: Electron E2E 交互面迁移与 B 方案端到端验证

**What to build:** 鉴于票 04 退役了旧的扁平模型表单（原 `profile-create` 内联表单）并将「子代理」移入「执行环境」，全仓约 49 处既有 Electron E2E 场景依赖旧交互面创建模型或定位子代理设置。本票统一抽取可复用的 E2E 创建提供商辅助方法迁移所有受影响场景，并新增一条针对 B 方案模型管理重构的专属 Electron E2E 场景（接本地 mock OpenAI 兼容 HTTP 服务器），实跑验证所有相关 E2E 场景全绿。

关联参考：`.scratch/model-management/spec.md`、`.scratch/model-management/notes.md`、`AGENTS.md`（构建与 E2E 检查纪律）。

**Blocked by:** 03: 全应用模型显示名同步（工作台选择器、/model 与子代理设置）; 05: 两步抽屉增强——草稿远端拉取搜索、单模型参数编辑与单模型探针

**Status:** ready-for-agent

- [ ] 在 E2E 辅助设施中抽取共享的 UI 创建提供商辅助方法（走新 B 方案抽屉流程），并迁移全部受旧 `profile-create` 内联表单变更影响的既有 E2E 场景
- [ ] 更新依赖「子代理」设置在原分类位置的既有 E2E 场景（切换到「执行环境」分类后再定位子代理控件），且全部 E2E 场景通过仓库 `check:e2e-locators` 校验
- [ ] 新增 B 方案模型管理专属 E2E 场景（接本地 mock HTTP 服务）：覆盖从预设画廊新建 → 第 1 步掩码 Key 与 `GET /models` 拉取（含 404 不支持时不阻断与正常拉取）→ 第 2 步搜索勾选 + 手动添加 + 设置显示名与单模型上下文窗口 + 设为首位 + 单模型探针测连 → 保存后卡片展示且重启仍保留 → 工作台 `ModelThinkingSelect` 以显示名呈现且真实发送使用原始模型 ID
- [ ] 重建 `agent-core` / `desktop` / `ui` 产物后实跑新增 E2E 场景、核心回归 E2E（smoke、settings、thinking、subagent-thinking、credentials 等）及全量检查（`lint` / `typecheck` / `test`），确认全绿
