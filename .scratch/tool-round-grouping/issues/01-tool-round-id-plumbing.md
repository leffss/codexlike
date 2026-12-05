# 01: 工具轮次 id 贯通

**What to build:** 让「工具轮次」成为可持久化、可恢复的数据契约。agent 每进入一个工具轮次（一次模型响应发出的一批工具调用）生成一个稳定 id，同一轮的所有工具调用共享、跨轮不同；该 id 随 `tool-call` / `tool-result` 事件到达渲染层，并随工具调用记录落库。旧库自动新增可空列，旧行保持空值；恢复时把 id 映射进工具调用消息段。本票不改变任何可见 UI，只打通「生成 → 事件 → 持久化 → 恢复」链路。

**Blocked by:** None (can start immediately)

**Status:** done

- [x] agent 循环为每个工具轮次生成稳定 id；同一轮的多张工具卡 id 相同，相邻轮次 id 不同
- [x] `tool-call` 与 `tool-result` 事件携带该 id，渲染层落段时可保留
- [x] SQLite `tool_calls` 自动新增可空列；新记录写入、读出往返保留 id
- [x] 旧行读出为空值，不推断、不回填；旧库升级无需手工迁移
- [x] `initialTranscript` 把记录 id 映射进工具调用段；旧记录段上为空
- [x] agent-core 与 UI 相关单测全绿；本票合入后现有界面与分组行为不变

## Comments

- 2026-12-05 实现 `0810aa7`，合入 `99b8436`；最终集成分支 HEAD `2cf5dc4`。事件契约、SQLite 往返/旧库 ALTER、恢复映射均有单测覆盖；合并后 agent-core 844、UI 958 用例通过。
