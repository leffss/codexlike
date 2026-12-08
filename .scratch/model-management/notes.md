# 探索笔记：模型管理重构（model-management）

供各实现票复用的代码事实与符号定位指针（定位用符号名 + grep 提示，不写易漂移行号）。

## 权威文档与原型参考

- **Spec**：`.scratch/model-management/spec.md`
- **架构决策**：`docs/adr/0045-model-management-presets-and-drawer.md`（联动 ADR 0024、0028、0044）
- **领域词汇**：`GLOSSARY.md`（`Provider Profile（提供商配置）`、`提供商预设（Provider Preset）`、`模型项（Model Entry）`）
- **UI 原型一手参考**：Git 分支 `prototype/model-management`（提交 `ce45262`，定案 `VariantB.prototype.tsx` + `prototype-data.ts`；可用 `git show prototype/model-management:packages/ui/src/pages/model-prototype/VariantB.prototype.tsx` 查阅，正式实现需按生产标准重写并补齐测试与可访问性）

## 关键符号与受影响面

### 1. `agent-core` Provider 与上下文消费

- **Provider Profile 模型与校验**：`ProviderProfile`、`ProviderProfileInput`、`ProviderProfileErrors`、`firstModelOf`、`resolveModelOf`、`validateProviderProfile`（grep: `validateProviderProfile`）
- **思考能力解析（ADR 0044）**：`THINKING_PROVIDERS`、`parseThinkingProvider`、`thinkingCapability`、`effectiveThinkingEffort`、`thinkingRequestOptions`（grep: `export function thinkingCapability`）；内置预设官方域名与型号清单应与 `providerOf` / `thinkingCapability` 保持一致
- **模型工厂**：`createLanguageModelFromProfile`（grep: `createLanguageModelFromProfile`），已支持 `options.fetch` 注入模式，新增探针函数沿用同款最高层 `fetch` seam
- **上下文窗口消费**：`evaluateContextWarning` / `DEFAULT_CONTEXT_WINDOW_TOKENS`（grep: `contextWindowTokens`），主任务、compact、`/status` 需切为按具体已解析模型获取有效上下文窗口

### 2. `desktop` 存储、IPC 与 Preload

- **Profile 存储**：`createProfileStore`、`StoredProfile`、`SafeStorageLike`（grep: `createProfileStore`）；文件为 `provider-profiles.json`，`apiKey` 经 `safeStorage` 异步加密，严禁明文落盘
- **IPC 契约与注册**：`IPC.providerProfiles`、`CodexLikeApi["providerProfiles"]`（grep: `provider-profiles:list`），以及 `bootstrap` / `main` / `preload` 中对应的 handler 与 `contextBridge` 暴露
- **任务与子代理消费**：`subagent-settings-store`、`task-ipc`、`status`（grep: `providerProfiles`）

### 3. `ui` 设置页、模型消费面与开发预览

- **设置页宿主**：`SettingsLayout`（分类表 `categories`、搜索索引 `settingsSearch`、右栏容器宽度）、`SettingsPage`（`ModelSettingsSection`、`SubagentSettingsSection`）、`ProviderProfileForm`（将被 B 方案抽屉取代）
- **工作台与子代理消费 `.models` 的全量符号**（grep: `\.models\b`）：
  - `model-options`（`composerModelOptions`、`modelOptionValue` 等）
  - `slash-command-actions`（`/model` 命令选项构造）
  - `ModelThinkingSelect`（弹层模型列表与展示文本；ADR 0024 呈现结构冻结，仅同步 `displayName` 与新数据结构）
  - `WorkspacePage`（默认回退读取首个 Profile 首模型）
  - `SettingsPage` 内 `SubagentSettingsSection`（子代理模型下拉）
- **纯浏览器开发预览**：`packages/ui/src/dev/browser-stub.ts` 与 `fixtures.ts`（需同步新 `ModelEntry` 样例与 `fetchModels` / `testConnection` stub，保证 `vite` 浏览器预览不报错）
- **视觉设计语言（ADR 0028）**：使用 `styles.css` 语义 Tailwind token（`bg-canvas`、`bg-surface`、`bg-surface-muted`、`border-line`、`text-fg`、`text-fg-muted`、`text-fg-subtle`、`bg-accent`、`text-on-accent`、`bg-ok-bg`/`text-ok-fg`、`bg-danger-bg`/`text-danger-fg`、`bg-warn-bg`/`text-warn-fg`、`bg-info-bg`/`text-info-fg`、`focus:input-focus-ring`、`shadow-modal`），同时兼顾浅色/深色双主题

### 4. Electron E2E 交互面风险提示（关键！）

- 全仓 `packages/desktop/e2e/*.mjs` 中约 **49 处**场景通过旧内联表单的 `data-testid="profile-create"` + `form` 内 `名称`/`baseURL`/`API Key`/`模型 1` 创建测试用模型（grep: `profile-create`）
- 另有 `subagent-thinking.mjs` 等场景依赖 `subagent-profile-select` 在原分类下可见（grep: `subagent-profile-select`）
- 票 04 替换旧表单并把「子代理」移入「执行环境」后，票 06 负责统一抽取 E2E 辅助方法迁移全量受影响场景并新增 B 方案端到端场景；改完主进程源码须先重建 `desktop` `dist` 再跑 E2E（`AGENTS.md` 纪律）
