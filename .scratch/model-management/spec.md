# Spec: 模型管理重构（提供商预设、远端发现、连通性校验与 B 方案分步抽屉）

Status: ready-for-agent

决策依据：ADR 0045（`docs/adr/0045-model-management-presets-and-drawer.md`）、ADR 0024、ADR 0028、ADR 0044；原型一手参考：分支 `prototype/model-management`（提交 `ce45262`，选定 B 方案）。

## Problem Statement

目前 CodexLike 设置页的「模型」管理区过于简陋：点击「+ 新建模型」弹出的是一张扁平内联表单，直接暴露 `名称`、`baseURL`、明文裸显的 `API Key`、纯手填的模型名输入框行、思考参数格式下拉与挂在 Provider Profile 级的单个上下文窗口数字。用户面临一系列实际摩擦：

- **概念混淆**：界面按钮叫「+ 新建模型」，实际创建的是承载端点与多模型的 Provider Profile，用户难以区分“接一家服务商”和“加一个模型”。
- **配置门槛高**：没有主流提供商开箱预设，每次都要自己找官方文档手抄 `baseURL`、思考格式与模型 ID。
- **无法发现与校验**：不能通过 `GET /models` 拉取远端可用模型，也没有连通性测试，填错 Key、URL 或模型名只能回到工作台发消息碰壁后才发现。
- **凭据安全与显示不足**：API Key 在输入框内全程明文展示，不支持掩码与显隐切换。
- **粒度错位**：上下文窗口挂在 Provider Profile 级，同一中转站或同一厂商下同时配置 128k 与 1M 模型时只能填一个数，互相冲突；且中转站带前缀的长模型 ID（如 `anthropic/claude-opus-4-6`）无法设置简洁显示名。
- **空间受限**：「模型」与「子代理」挤在同一设置分类的窄卡片里，横向与纵向空间都难以承载丰富的模型管理交互。

## Solution

在保持 OpenAI 兼容协议与 ADR 0024「首位默认回退」语义的前提下，彻底重构设置页的模型管理体验：

1. **领域清晰分层**：在数据与界面上明确区分**提供商配置（Provider Profile）**、**提供商预设（Provider Preset）**与**模型项（Model Entry）**。每个已选模型项可独立配置真实请求 `id`、可选显示名（`displayName`）与可选上下文窗口（`contextWindowTokens`），存量旧数据读时无损兼容。
2. **B 方案信息架构（概览画布 + 预设画廊 + 两步侧滑抽屉）**：设置页将「模型」独立成顶级分类（「子代理」并入「执行环境」），主画布遵循 ADR 0028 留白呼吸风格——上半展示已接入提供商卡片墙（含模型摘要、一键探针测连与快捷入口），下半提供 10 项开箱预设画廊（9 家主流厂商/本地/聚合模板 + 自定义端点，允许同一提供商创建多份配置）。点击任意预设或已有提供商滑出宽抽屉，分两步完成「1. 连接凭据与验证 → 2. 选择与配置模型」。
3. **三路径添加模型 + 两级连通性校验**：草稿态无需先落盘即可调用 `GET /models` 免费验证可达性与拉取候选列表（失败仅局部提示、绝不阻断），并支持预设推荐点选、远端搜索勾选与逗号/换行批量手动输入三种添加方式；同时支持对指定模型发极简 `chat/completions` 对话探针验证真实端到端可用性并返回延迟与分类错误。
4. **全应用展示同步**：工作台模型与思考档位统一选择器及子代理模型下拉优先展示模型项的 `displayName`（保留真实 `id` 可见，持久化外键始终绑定真实 `id`），上下文告警与 `/status` 按单模型有效窗口计算。

## User Stories

设置页导航与概览画布：

1. As a 用户, I want 设置页左侧导航将「模型」独立为顶级分类（默认入口）并将「子代理」移入「执行环境」, so that 模型管理拥有宽敞独立的画布，不再与子代理上下挤压。
2. As a 用户, I want 在设置页搜索栏搜「模型」「提供商」「API Key」「上下文窗口」「子代理」时能准确跳转到对应新分类与分区, so that 分类调整后搜索定位依然可用。
3. As a 用户, I want 在模型页上半区以卡片墙浏览所有已配置的 Provider Profile（含提供商简称徽标、名称、主机地址、模型芯片、各模型上下文窗口与最近探针状态）, so that 一眼掌握全部可用模型接入。
4. As a 用户, I want 在第一份 Provider Profile 及其首位模型上看到明确的默认回退标识, so that 清楚新建任务与失效回退默认使用哪个模型。
5. As a 用户, I want 直接在已配置提供商卡片上点「测试连接」「管理模型」「配置」「删除」, so that 常用高频维护操作一步直达。
6. As a 用户, I want 在空配置状态（尚未配置任何提供商）看到清晰引导并直接从下方预设画廊开始, so that 初次使用就能顺畅完成首个模型接入。

提供商预设与多实例：

7. As a 用户, I want 在主画布下半区按「官方直连」与「本地服务、聚合路由与自定义网关」两类浏览 10 项内置提供商预设（OpenAI、GLM/智谱、DeepSeek、Qwen/百炼、Kimi/月之暗面、Gemini、Claude 官方兼容、Ollama、OpenRouter、自定义兼容端点）, so that 无需查文档背地址即可快速接入主流服务。
8. As a 用户, I want 点选任意官方预设时自动带出默认 `baseURL`、默认思考参数格式与常用推荐模型, so that 填完 API Key 就能立刻使用。
9. As a 用户, I want 为同一家提供商重复创建多份 Provider Profile（例如个人 OpenAI Key 与公司 OpenAI Key、智谱国内站与海外站）, so that 多账号与多区域配置互不覆盖。
10. As a 用户, I want 在预设画廊中看到某家厂商当前已配置的份数徽标, so that 清楚哪些厂商已有配置且仍可再新建一份。
11. As a 用户, I want 在智谱、百炼、Kimi 等存在国内/国际多官方端点的模板中一键切换区域端点, so that 不必手动拼接不同区域 URL。
12. As a 用户, I want 使用 Ollama 等本地预设时允许 API Key 留空并看到明确提示, so that 接入本机服务不会被误拦。

两步侧滑抽屉与凭据安全（第 1 步）：

13. As a 用户, I want 新建提供商或编辑已有提供商时滑出宽抽屉，并以两步导航（「1. 连接凭据与端点验证」→「2. 选择与配置模型」）组织表单, so that 不会在长表单中迷失；编辑已有配置时可自由点击切换两步。
14. As a 用户, I want API Key 输入框默认脱敏掩码显示，并提供显隐切换按钮, so that 录屏、共享屏幕或旁人经过时不泄露密钥。
15. As a 用户, I want 思考参数格式默认折叠并显示当前值（官方端点自动识别），展开后可手动指定覆盖格式（适配代理与中转网关）, so that 常见用户免干扰而中转站用户能精准控制（ADR 0044）。
16. As a 用户, I want 在第 1 步未保存的草稿态下直接点击「验证并拉取（`GET /models`）」检查地址与 Key 是否连通并拉回远端模型目录, so that 填错凭据能在保存前就发现。
17. As a 用户, I want 拉取成功时看到耗时（ms）与发现的模型数量并一键进入第 2 步勾选, so that 新建流程自然顺滑。
18. As a 用户, I want 拉取失败时看到清晰的中文分类错误（401 鉴权失败、404 端点不支持 `/models`、URL 非法、网络不可达或超时）并提供不阻断的「继续到第 2 步手动添加模型」入口, so that 不支持 `/models` 的网关照样能顺利配置。

模型选择、单模型配置与探针测试（第 2 步）：

19. As a 用户, I want 在第 2 步同时通过「预设推荐点选」「远端拉取搜索勾选」「手动输入（支持逗号/换行批量粘贴）」三种路径添加模型, so that 无论服务端是否提供标准列表都能高效录入模型。
20. As a 用户, I want 远端拉取列表支持关键词实时搜索与隐藏非对话模型（如 embedding / 语音模型）, so that 在数百个候选模型的中转站中快速找到目标模型。
21. As a 用户, I want 远端拉取列表仅作为候选池，只有我显式勾选的模型才会写入配置, so that 配置文件和工作台选择器不会被几百个未用模型淹没。
22. As a 用户, I want 为每个已选模型单独设置可选显示名（`displayName`）, so that 中转站冗长的模型 ID 在界面中显示为简洁易读的名称。
23. As a 用户, I want 为每个已选模型单独设置上下文窗口（tokens，可选）, so that 同一提供商下 128k 与 1M 模型各自按真实窗口计算上下文告警阈值。
24. As a 用户, I want 留空单模型上下文窗口时自动按「已知模型预设窗口 → 旧 Profile 级窗口 → 默认 128k」顺序回退并在界面清晰展示当前生效值, so that 常用模型免手填、老配置也不退化。
25. As a 用户, I want 在每个已选模型旁看到由 `thinkingCapability` 自动判定的思考能力徽标与说明（例如官方推理档位数、开关模式、仅默认或通用未确认）, so that 在配置阶段就知道该模型在当前端点下的思考支持边界。
26. As a 用户, I want 通过一键「设为首位」（或排序调整）把常用模型置顶为该 Provider Profile 的默认回退项, so that 调整首选模型不再需要连点多次上移。
27. As a 用户, I want 对单个模型点击「探针测连」发起一次极简 `chat/completions` 对话请求（明确注明消耗极少 token、不落库、不进历史），看到成功耗时（ms）或具体分类错误（401 鉴权 / 404 模型不存在 / 429 限流 / 网络或超时）, so that 真实确认某个具体模型端到端可用。
28. As a 用户, I want 草稿态未选任何模型点保存时得到明确拦截提示（至少启用 1 个模型）, so that 不会保存出 0 模型的半成品破坏工作台选择器与回退逻辑。
29. As a 用户, I want 表单阻止空模型 ID、同 Profile 内重复模型 ID、非法 `baseURL` 与非正整数上下文窗口, so that 错误输入在落盘前就被清晰指出。

全应用消费与存量兼容：

30. As a 用户, I want 在工作台模型与思考档位统一选择器（`ModelThinkingSelect`）、`/model` 斜杠命令及子代理模型下拉中优先看到模型的显示名（必要时保留真实 ID 可见）, so that 自定义别名在全应用一致生效。
31. As a 用户, I want 随时修改某个模型的 `displayName` 后，已绑定该模型的历史任务与子代理配置不会失效, so that 改名零风险。
32. As a 老用户, I want 升级后存量 `provider-profiles.json`（无论旧 `models: string[]` 还是更早的单 `model` 字符串，以及旧 Profile 级 `contextWindowTokens`）在读取时自动无损升级兼容，且 API Key 加密存储机制不变, so that 无需重新配置任何已有模型。

## Implementation Decisions

- **领域数据模型（`agent-core` Provider 模块）**：
  - 将 Provider Profile 中的模型列表扩展为结构化模型项，保留向后兼容读取与归一化函数。以下核心类型形状来自原型决策定案（精简至关键字段）：
    ```ts
    export interface ModelEntry {
      /** 真实请求模型 ID（同 Provider Profile 内唯一，任务与子代理持久化外键） */
      id: string;
      /** 可选展示名（仅展示层，留空显示 id） */
      displayName?: string;
      /** 可选单模型上下文窗口（tokens，正整数） */
      contextWindowTokens?: number;
    }
    ```
  - Provider Profile 可选记录 `presetId`（用于卡片徽标、区域端点提示与推荐模型回溯，存量缺省按域名推导或归为 `custom`）。
  - 统一提供辅助纯函数：`modelIdOf`、`modelDisplayNameOf`、`resolveModelOf`（仍返回真实 `id` 字符串，保证任务/子代理二元组外键不变）、`resolveContextWindowOf(profile, modelId)`（优先级：单模型 `contextWindowTokens` → 已知预设模型默认窗口 → 旧 Profile 级 `contextWindowTokens` → 全局默认 128000）。
  - `validateProviderProfile` 校验升级：名称非空、`baseURL` 为合法 `http:`/`https:` URL、思考参数格式有效、模型项列表至少 1 项、每项 `id` trim 后非空且同 Profile 内去重、`displayName` trim 后空串归一为 `undefined`、每个模型项（及兼容旧字段）的 `contextWindowTokens` 若提供须为正整数。
- **内置提供商预设目录（`agent-core` Provider 模块）**：
  - 提供只读静态目录（10 项：OpenAI、GLM/智谱、DeepSeek、Qwen/百炼、Kimi/月之暗面、Gemini、Claude 官方兼容、Ollama、OpenRouter、自定义兼容端点），包含简称徽标、分组、默认 `baseURL`、可选区域端点列表、默认思考参数格式、`requiresApiKey` 标志及推荐模型清单（含已知默认上下文窗口）。与 `thinking.ts` 已核对官方域名与型号保持一致。
- **两级网络探针能力（`agent-core` Provider 模块，复用 `fetch` 注入）**：
  - `fetchRemoteModels({ baseURL, apiKey }, { fetch?, timeoutMs? })`：向规范化后的 `<baseURL>/models` 发 `GET`（有 Key 时带 `Authorization: Bearer`），解析 OpenAI 兼容 `{ data: [{ id, owned_by?, ... }] }` 响应，按常见命名规则标注疑似非对话模型（如 embedding / whisper / tts / dall-e / moderation 等供 UI 过滤），并返回延迟与结构化结果；失败明确分类为 `invalid_url` / `auth`（401/403）/ `unsupported`（404/405）/ `network` / `timeout` / `invalid_response` 并给出中文提示。
  - `testModelConnection({ baseURL, apiKey, model }, { fetch?, timeoutMs? })`：通过 OpenAI 兼容 `<baseURL>/chat/completions` 发起极简探针请求（单条短消息、`max_tokens: 1`、`stream: false`，受默认 15s AbortSignal 超时约束，零重试，不经任务循环也不落盘），返回耗时 ms 与结构化结果；失败明确分类为 `invalid_url` / `auth`（401/403）/ `not_found`（404 或明确 model-not-found 错误体）/ `rate_limit`（429）/ `timeout` / `network` / `unknown` 并给出简洁中文错误消息。
- **存储读时升级（`desktop` Profile Store）**：
  - `provider-profiles.json` 读时无损兼容三种历史形态：旧单 `model: string`、旧 `models: string[]`、新 `models: ModelEntry[]`（允许混合宽容读取），并在读取时保留旧 Profile 级 `contextWindowTokens` 供单模型未配置时回退；保存时写出标准 `ModelEntry[]`（剥离空可选字段），`apiKey` 的 `safeStorage` 加密与无明文落盘纪律完全不变。
- **IPC 契约扩展（`desktop` IPC & Preload）**：
  - `providerProfiles` 通道在既有 `list` / `create` / `update` / `remove` 之外，新增两个草稿态只读操作：`fetchModels(input: { baseURL, apiKey })` 与 `testConnection(input: { baseURL, apiKey, model })`，主进程侧复用 `agent-core` 探针函数，支持未落盘草稿直接调用，且日志/错误消息中绝不回显 `apiKey`。
  - `create` / `update` 继续在主进程复用 `validateProviderProfile` 强校验；任务执行、`compact`、`/status` 与上下文告警改为按 `resolveContextWindowOf(profile, resolvedModelId)` 读取当前模型的有效上下文窗口。
- **设置页重构与 B 方案实现（`ui` 设置页与模型消费面）**：
  - 设置页分类调整为 4 组：「应用偏好」（外观 / 启动与托盘 / 系统通知）、「模型」（独立分类，默认选中，模型区放宽画布上限至宽容器）、「执行环境」（子代理 / 执行设置 / 终端）、「工具与集成」（搜索 / MCP）；设置搜索索引同步更新。
  - 模型管理区按原型 **B 方案**重构（参考 `prototype/model-management` 分支的 `VariantB.prototype.tsx`，正式实现按生产标准重构组件、可访问性、键盘关闭/焦点管理与稳定 `data-testid`）：
    - 主画布上半区为已配置 Provider Profile 卡片墙（名称、host、默认回退源标记、模型芯片与窗口、最近探针结果徽标、一键测连 / 管理模型 / 配置 / 删除）；下半区为分组预设画廊（显示已配置份数，点击任意模板均可新建一份独立配置）。
    - 宽侧滑抽屉包含两步切换头（`1 · 连接凭据与端点验证` / `2 · 选择与配置模型`）、遮罩与 Esc 关闭保护、吸底操作栏（实时汇总待保存模型数与默认模型）；API Key 掩码输入 + 显隐切换；思考格式折叠项；第 1 步内置草稿 `GET /models` 体检卡（含非阻断跳转第 2 步）；第 2 步整合手动批量输入、预设推荐点选、远端候选搜索过滤（含非对话模型开关）与已选模型配置卡（设为首位、内联改显示名与上下文窗口、ADR 0044 思考能力徽标、单模型探针测连与消耗提示）。
  - 工作台 `ModelThinkingSelect`、`/model` 斜杠命令、子代理设置下拉同步展示 `displayName`（保留真实 `id` 提示或副标），`onSelectModel` 与持久化继续只传 `(providerProfileId, modelId)`；`dev/browser-stub` 同步补齐 `fetchModels` / `testConnection` 与新 `ModelEntry` 样例结构以保持纯浏览器预览可用。

## Testing Decisions

全部沿用并扩展仓库既有最高层测试 seam，只断言外部行为（校验结果、解析输出、落盘与升级形态、HTTP 请求与错误分类、渲染输出与用户交互），不测试内部私有实现：

1. **`agent-core` 公共接口 + `fetch` 注入**：
   - 扩展既有 provider 校验与语言模型测试先例：覆盖 `ModelEntry` 校验与去重、预设目录完整性、`resolveContextWindowOf` 四级回退优先级、存量 `string[]` 归一化。
   - 沿用 `options.fetch` 注入 seam 测 `fetchRemoteModels`（成功解析、非对话过滤标记、401/404/超时/非法 JSON 分类）与 `testModelConnection`（请求体与 header 校验、成功延迟、401/404/429/超时/网络中断分类、零重试）。
   - 沿用 `agent-task` 既有注入测试，验证同 Profile 下切换不同上下文窗口模型时告警阈值随之切换。
2. **`desktop` 存储与 IPC 边界**：
   - 沿用 `createProfileStore`（临时目录 + 假 `SafeStorageLike`）先例，覆盖新 `ModelEntry[]` 读写加密、旧 `models: string[]` 与旧单 `model` + 旧 `contextWindowTokens` 读时无损升级。
   - 测 `providerProfiles` IPC 的 `fetchModels` 与 `testConnection` 通道（注入 `fetch`），验证草稿直调、结果透传且不产生存储副作用。
3. **`ui` 页面与组件渲染（`window.codexlike` mock seam）**：
   - 沿用既有设置页与选择器组件测试布局：端到端测 `SettingsPage` 中「模型」独立分类与「子代理」归入「执行环境」、搜索跳转、卡片墙渲染与一键测连、预设画廊多份新建、两步抽屉全流程（脱敏显隐、区域切换、草稿拉取成功与非阻断失败、推荐/远端搜索/批量手填、单模型别名与窗口编辑、设为首位、单模型探针、空模型拦截）。
   - 测 `ModelThinkingSelect` 与子代理设置下拉在设置 `displayName` 后的展示与真实 `modelId` 回调绑定。
4. **Electron E2E（`packages/desktop/e2e/`）**：
   - 按 repo 纪律实跑并更新受设置页分类及模型表单变更影响的既有 E2E 场景；补一条经本地 mock OpenAI 兼容 HTTP 端点的 B 方案端到端场景（从预设画廊进入两步抽屉 → 拉取模型/手填 → 探针测连 → 保存 → 卡片可见并在工作台模型选择器生效）。

## Out of Scope

- 新增原生非 OpenAI 兼容协议（Anthropic Messages API、OpenAI Responses API、Gemini 原生 `generateContent`）——保持现 OpenAI 兼容接入，留后续独立需求。
- 自定义 HTTP 请求头（Custom Headers）、自定义请求体参数（如 temperature / top_p）或数字思考预算编辑器。
- 远端模型列表的本地持久化缓存、自动定时刷新或「停用但保留在配置中」的第三态模型。
- 模型配置导入/导出、云同步或多模型自动 failover。
- 重构工作台 `ModelThinkingSelect` 弹层结构（ADR 0024 呈现修订冻结，本次仅同步显示名与新数据结构）。

## Further Notes

- 领域词汇已更新于根目录 `GLOSSARY.md`（`Provider Profile（提供商配置）`、`提供商预设（Provider Preset）`、`模型项（Model Entry）`）。
- 架构决策已落盘 `docs/adr/0045-model-management-presets-and-drawer.md`。
- 三套交互原型完整源码归档于 `prototype/model-management` 分支（提交 `ce45262`），供拆票与实现时作视觉与交互一手参考；实现阶段按生产标准重写（补齐可访问性、焦点管理、测试与错误处理），禁止直接照搬 throwaway 原型代码。
