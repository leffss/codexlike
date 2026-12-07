# 思考控制按端点格式和模型能力解析

此前所有模型共用五档，并同时发送 `thinking` 和 `reasoning_effort`（ADR 0008）。这只能代表通用端点的透传契约，不能代表各厂商的官方能力。本次保留 Chat Completions 接入，改为先解析端点的思考参数格式，再按精确模型型号确定可选档位；UI 和请求构造使用同一能力判断。

Provider Profile 可指定思考参数格式。缺省只按官方 hostname 自动识别，第三方代理不按名称或模型名猜测；未知端点保留原通用五档并标注支持情况未确认。提供商设置中的显式覆盖用于文档确认过的网关。未知官方模型只提供服务端默认，不继承相似型号的能力。日期快照可继承同型号，pro/codex 等变体独立处理。

`auto` 始终表示不发送控制参数，界面称「默认」；`on` 表示显式开启模型官方思考模式；`minimal/low/medium/high/xhigh/max` 是不同的强度值，不视为等价。不可关闭的模型不显示「关」。旧任务或不同模型子代理继承到不适用档位时采用服务端默认，不猜测等价等级；UI 显示原档位不适用且保留原偏好。发送快照、输入队列、重启保留、辅助调用默认行为沿用既有机制。

DeepSeek 与 Kimi 的工具循环必须回传 SDK 返回的 `reasoning_content`，因此允许这些已确认模型的当前工具循环保留 reasoning part；其他模型继续剥离。该决定修订 ADR 0008 的全局剥离约束，不从展示用思考全文拼接协议历史，也不向主任务历史或子代理报告添加思考。

## 来源与边界（2026-12-07 核对）

- [OpenAI 模型说明](https://developers.openai.com/api/docs/models/gpt-5.2)、[推理指南](https://developers.openai.com/api/docs/guides/reasoning)、[部署检查](https://developers.openai.com/api/docs/guides/deployment-checklist)：等级随型号变化；兼容协议使用 `reasoning_effort`，可关闭型号的关对应 `none`。
- [GLM 深度思考](https://docs.bigmodel.cn/cn/guide/capabilities/thinking)：旧型号仅开关，5.2+ 有等级；部分新版型号禁止关闭。
- [DeepSeek 思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)：开关与 low/high/max，工具续轮回传思考。
- [Qwen 深度思考](https://www.alibabacloud.com/help/en/model-studio/deep-thinking)：混合型号使用 `enable_thinking`，不将数字预算虚构为官方强度等级。
- [Kimi 思考模型](https://platform.kimi.ai/docs/guide/use-thinking-models)、[强度控制](https://platform.kimi.ai/docs/guide/use-reasoning-effort)：K3 系列仅强度字段，保持思考回传。
- [Gemini 兼容层](https://ai.google.dev/gemini-api/docs/openai)、[模型思考等级](https://ai.google.dev/gemini-api/docs/thinking)：使用官方 `reasoning_effort` 映射；不同型号支持范围分别处理。
- [Claude 兼容层](https://platform.claude.com/docs/en/api/openai-sdk)：忽略 `reasoning_effort`，不支持 adaptive；本次只提供默认并说明需原生 Messages API。

本次不新增原生 Messages/Responses/generateContent 接入或数字预算编辑器。契约测试验证客户端字段和已有 SDK 的 reasoning 回传，不宣称真实服务端连通性或 Gemini thought signatures 工具循环的完整支持。GPT-6 系列按官方文档展示参数与工具协议限制，不能将等级参数兼容等同于工具接入支持；需要 Responses 的型号仍需后续原生协议接入。
