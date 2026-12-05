# 03: 终端描述与长命令路由

**What to build:** 让模型用对等待模式。改写 `terminal_read` 与 `spawn_terminal` 的工具描述、以及注入 system prompt 的终端使用策略：短命令用 `run_terminal_command`；会自己结束的长命令用会话 + `terminal_read waitFor:"idle"`；交互式程序、watch、常驻服务用会话 + `output`。`run_terminal_command` 的 `timeoutMs` 超过 120 秒上限被夹紧时，在结果里追加「超过上限的有限命令请改用会话 + `waitFor:"idle"`」；未超限不出现该提示。

**Blocked by:** 01（终端等待模式核心）

**Status:** ready-for-agent

- [ ] `terminal_read` 描述说明 `none` / `output` / `idle` 三种模式及适用场景
- [ ] `spawn_terminal` 描述补充「初始命令若会自己结束，可用 `terminal_read waitFor:"idle"` 等它安静」
- [ ] 终端使用策略改写为：短命令 `run_terminal_command`；有限长命令会话 + `idle`；交互/流式 `output`
- [ ] `run_terminal_command` 的 `timeoutMs` 被 120 秒上限夹紧时结果追加改用会话的提示；未超限不出现
- [ ] 文案测试覆盖描述、策略与夹紧提示；既有终端行为测试不回退
- [ ] 子代理与主任务拿到同一份策略（共用工具层，不另写一套）
