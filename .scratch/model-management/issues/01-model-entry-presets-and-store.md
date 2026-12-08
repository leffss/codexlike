# 01: 模型项数据契约、内置预设目录与存储无损升级

**What to build:** 将 Provider Profile 的模型列表升级为结构化模型项（`ModelEntry`：真实请求 `id`、可选显示名 `displayName`、可选单模型上下文窗口 `contextWindowTokens`），提供 10 项内置提供商预设目录（9 家主流厂商/本地/聚合模板 + 自定义端点）与单模型上下文窗口四级解析（单模型值 → 已知预设窗口 → 旧 Profile 级窗口 → 默认 128k），让 `profile-store` 对存量旧格式（单 `model`、`models: string[]`、旧 Profile 级上下文窗口）读时无损兼容且加密链路不变，并让任务执行、压缩与 `/status` 消费当前模型的有效上下文窗口；同步平滑适配全仓现有消费点，保持编译与单测全绿。

原型定案的核心模型项数据形状参考（来自 `prototype/model-management` 分支）：

```ts
export interface ModelEntry {
  id: string;
  displayName?: string;
  contextWindowTokens?: number;
}
```

关联参考：`.scratch/model-management/spec.md`、`.scratch/model-management/notes.md`、ADR 0045。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `agent-core` 导出结构化 `ModelEntry`、可选 `presetId` 的 Provider Profile 类型及辅助纯函数（获取模型 ID、显示名、解析有效模型 ID、按四级优先级解析单模型上下文窗口），任务与子代理模型解析仍返回真实 `id` 字符串
- [ ] `validateProviderProfile` 校验名称非空、`baseURL` 合法、思考格式有效、模型项至少 1 项、逐项 `id` trim 后非空且同 Profile 内去重、可选 `displayName` 空白归一、可选 `contextWindowTokens` 为正整数；输入类型宽容兼容 `string | ModelEntry` 以不破坏存量调用方
- [ ] `agent-core` 导出 10 项内置提供商预设目录（OpenAI、GLM/智谱、DeepSeek、Qwen/百炼、Kimi/月之暗面、Gemini、Claude 官方兼容、Ollama、OpenRouter、自定义兼容端点），含默认端点、区域切换端点（智谱/百炼/Kimi）、默认思考格式、是否需要 API Key 及推荐模型与已知默认上下文窗口
- [ ] `desktop` 的 `profile-store` 读时无损兼容旧单 `model` 字符串、旧 `models: string[]`、新 `models: ModelEntry[]` 及旧 Profile 级 `contextWindowTokens`，保存写出标准结构化格式，且 `apiKey` 的 `safeStorage` 加密存储与无明文落盘规则不变
- [ ] 任务上下文告警、compact 与 `/status` 改为按当前所选模型的有效上下文窗口计算，同一 Provider Profile 下切换不同窗口模型时阈值随之变化
- [ ] 全仓现有 `.models` 消费点与 `dev/browser-stub` 样例完成平滑适配，全仓 typecheck 与单测通过
