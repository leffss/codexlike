# 03: 全应用模型显示名同步（工作台选择器、/model 与子代理设置）

**What to build:** 让用户在模型项中设置的显示名（`displayName`）在设置页之外的全部消费界面保持一致展示——工作台输入框的「模型与思考档位统一选择器」（`ModelThinkingSelect`）、`/model` 斜杠命令列表以及设置页子代理模型下拉——优先显示 `displayName`（留空则显示真实 `id`，必要处保留真实 `id` 可见），同时保持所有选择回调、任务持久化、工作台偏好与子代理配置严格绑定真实 `model` ID，确保随时修改显示名不会使存量任务或子代理配置失效。

关联参考：`.scratch/model-management/spec.md`、`.scratch/model-management/notes.md`、ADR 0024、ADR 0045。

**Blocked by:** 01: 模型项数据契约、内置预设目录与存储无损升级

**Status:** ready-for-agent

- [ ] 工作台 `ModelThinkingSelect` 触发按钮与弹层模型列表优先展示模型项的 `displayName`（无显示名时回退真实 `id`），有自定义显示名时保留真实 `id` 可辨识（副标或提示），不改变 ADR 0024 已定案的弹层交互与尺寸稳定规则
- [ ] 点击选择带显示名的模型时，回调与工作台/任务持久化继续严格传递和保存真实 `model` ID；修改某个模型的 `displayName` 后，已绑定该模型 ID 的任务与新建任务草稿仍正常命中、不报「已保存的模型不可用」
- [ ] `/model` 斜杠命令候选项同步展示 `displayName`（同时可按 `displayName` 或真实 `id` 识别），选中后依然绑定真实 `model` ID
- [ ] 子代理模型设置下拉同步优先展示 `displayName`，保存的子代理配置仍绑定真实 `model` ID
- [ ] 组件与纯函数单测覆盖有/无 `displayName` 的展示、搜索/回退与改名不破外键语义
