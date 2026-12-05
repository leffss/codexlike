# 01: 终端等待模式核心

**What to build:** `terminal_read` 从「有新输出就返回」升级为三种等待模式：`none`（立即取当前增量，默认）、`output`（有新输出即返回）、`idle`（看到输出后静默 2 秒返回；等待期间完全没有输出则等到超时；会话退出立即返回）。`wait=true` 直接等同 `idle`，模型现有调用立即采用新语义；需要首段增量时显式用 `output`。`output` 默认 10 秒 / 上限 60 秒，`idle` 默认 60 秒 / 上限 10 分钟。超时返回已累积输出、等待时长与「会话仍在运行」；会话真正退出返回输出与退出码。一条长命令从此只需 1–2 次读取，而不是几十上百次。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `terminal_read` 接受 `waitFor: none | output | idle`；`none` 立即返回；`output` 在出现新输出时返回；`idle` 在「观察到输出后静默 2 秒」时返回
- [ ] `idle` 在等待期间完全没有输出时一直等到超时，不立即返回；已退出会话无论哪种模式都立即返回
- [ ] `wait=true` 等同 `waitFor: "idle"`；同时出现时 `waitFor` 优先；`wait=false` 且无 `waitFor` 等同 `none`
- [ ] `output` 默认超时 10 秒、上限 60 秒；`idle` 默认超时 60 秒、上限 10 分钟；超时结果含累积输出、等待时长与「会话仍在运行」
- [ ] 会话退出时结果含输出与退出码；中断保留已读输出不在本票范围（见 02）
- [ ] 工具级测试覆盖 `none` / `output` / `idle` / 超时 / 退出 / `wait` 与 `waitFor` 优先级；既有 `wait=true` 立即返回与 60 秒夹紧测试按新语义迁移
- [ ] agent-core 终端相关测试全绿；不改 UI、不做数据迁移
