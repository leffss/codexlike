# 按模型官方能力优化思考档位

Status: done

用户要求优化思考等级，兼容主流模型官方模式与等级，并明确要求自主决策、不交互提问。本轮范围为既有 Chat Completions，不新增原生 API。

- 官方端点自动识别格式；第三方网关可在设置页显式覆盖，覆盖字段经 IPC 校验并跨重启保存。
- 按精确型号显示实际支持的开关与等级，支持 on/minimal/xhigh/max，默认与开启分离。
- 未知官方型号只提供默认；未知端点保留通用五档并提示支持未确认，不凭模型名称猜厂商。
- 旧偏好与不同型号子代理的不适用档位采用默认；UI 明示，不改写偏好、不把强度猜映射到其他等级。
- 子代理回退说明为运行期独立详情提示，不混入模型报告或思考；不新增历史档位审计字段。
- 主任务与子代理的发送快照机制继续生效；compact/commit 保留默认，不新增参数。
- 仅 DeepSeek/Kimi 已确认协议的工具续轮保留 SDK 返回的 reasoning；其余延续剥离。
- Claude 原生自适应、数字预算编辑器和 Gemini thought signature 全链路不在本轮范围，明确能力限制。

设计取舍和官方来源见 `docs/adr/0044-provider-specific-thinking.md`。

验收：真实 SDK 到 HTTP 契约；UI 型号切换/键盘/失效偏好；配置存取；类型检查、完整单测与 thinking/subagent-thinking 桌面 E2E。

结果见 [verification.md](verification.md)。已完成本次相关验收；全量测试中未修改的 Git/Worktree 测试超时和临时目录占用另行保留为失败结果。
