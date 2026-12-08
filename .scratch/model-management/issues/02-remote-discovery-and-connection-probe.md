# 02: 远端模型发现（GET /models）与单模型探针测连

**What to build:** 为模型接入补齐两级连通性校验与远端模型发现能力，并经主进程 IPC 暴露给设置页草稿态直接调用（无需先落盘）：

1. **远端模型发现（`GET /models`）**：免费请求规范化后的 `<baseURL>/models`（有 Key 时附 Bearer 认证），解析可用模型列表并标记疑似非对话模型（如 embedding / whisper / tts / dall-e / moderation 等供 UI 过滤），返回耗时（ms）与分类错误（非法 URL、401/403 鉴权失败、404/405 端点不支持列表、超时、网络错误、响应格式异常）。
2. **单模型探针测连（`POST /chat/completions`）**：向指定模型发起极简非流式对话探针（短消息、`max_tokens: 1`、默认 15s 超时、零重试、不落库、不进历史），真实校验目标模型端到端可用性，返回耗时（ms）与分类错误（非法 URL、401/403 鉴权、404 模型不存在、429 限流、超时、网络错误等）。

关联参考：`.scratch/model-management/spec.md`、`.scratch/model-management/notes.md`、ADR 0045。

**Blocked by:** 01: 模型项数据契约、内置预设目录与存储无损升级

**Status:** ready-for-agent

- [ ] `agent-core` 导出 `fetchRemoteModels({ baseURL, apiKey }, { fetch?, timeoutMs? })` 与 `testModelConnection({ baseURL, apiKey, model }, { fetch?, timeoutMs? })`，沿用 `fetch` 注入 seam
- [ ] `fetchRemoteModels` 正确规范化结尾斜杠、解析 OpenAI 兼容 `{ data: [...] }` 列表并标注 `isChatModel` 供 UI 过滤非对话模型；在 401/403、404/405、超时、网络失败、非法 URL 与非法 JSON 下返回清晰中文分类错误
- [ ] `testModelConnection` 发起极简非流式对话探针且绝不自动重试，带明确超时控制；在成功与 401/403、404 模型不存在、429 限流、超时、网络中断下返回准确中文分类错误与耗时（ms）
- [ ] `desktop` 在 `providerProfiles` IPC 命名空间与 preload 暴露草稿态只读接口 `fetchModels` 与 `testConnection`，主进程侧复用 `agent-core` 探针函数，不产生任何持久化副作用，且错误消息与日志中绝不回显 `apiKey`
- [ ] `dev/browser-stub` 补齐 `fetchModels` 与 `testConnection` 模拟实现，保障纯浏览器预览可用
- [ ] `agent-core`（注入 `fetch`）与 `desktop`（IPC 边界）行为测试全绿
