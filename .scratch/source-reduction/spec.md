# Spec：工具调用源头减量——终端输出静默等待与 read_file 连续投影

Status: ready-for-human

决策权威来源：ADR 0042（`docs/adr/0042-tool-call-source-reduction.md`）；本文修订 ADR 0033 的终端等待语义与 ADR 0036 的 `read_file` 投影规则。词条：GLOSSARY「等待模式」「终端会话」「工具轮次」「工具结果快照」。探索事实、验收基线与符号指针见同目录 `notes.md`。

## Problem Statement

呈现层的 A/B/C（工具轮次成组、思考聚合、只看正文）已经把「已经发生的工具调用」压紧，但工具调用本身仍然密集：本机 9 个多步任务、1476 次主任务调用中，`terminal_read` 占 565 次（38.3%），其中 98.9% 带 `wait=true`，同一会话最高被读取 199 次；样本中 35.5% 的调用是同任务同参数的完全重复。`read_file` 另有 126 次调用、56 次额外读，其中大文件结果超 8 KiB 时只回灌前 12 行。

用户看到的仍是大量过程段与「已思考」，长命令（构建、测试、e2e）尤其严重：一条命令被拆成几十上百个工具轮次，正文被反复刷屏，最终答案被推得很远。根因不在呈现，而在等待语义——终端会话是持久 shell，命令结束只返回提示符、会话不退出；`terminal_read` 的 `wait=true` 在任一新增输出时就返回，而不是等命令安静下来。

## Solution

从源头减少工具轮次，默认开启、无设置开关：

- **终端等待改为「输出静默」**：`terminal_read` 看到输出后静默 2 秒才返回；等待期间完全没有输出则一直等到超时；会话真正退出时立即返回。`wait=true` 直接采用新语义，模型不需要学习新参数；需要第一段增量输出时显式使用 `output` 模式。
- **长命令保持一次调用**：会自己结束的长命令用「终端会话 + 静默等待」，保留终端面板实时输出，读取次数从几十上百次降到 1–2 次；交互式程序与常驻服务用「首段输出」模式；短命令仍用一次性 `run_terminal_command`。
- **`read_file` 大结果改为连续投影**：超过 8 KiB 时回灌模型一个连续前缀窗口（约 7 KiB 正文），而不是前 12 行逐行裁切；附「共 N 行，已显示 X–Y 行；续读用 offset」提示，完整内容仍可从工具结果快照分页补读。
- **引导模型少重复读**：`read_file` 的描述增加「未变化的同范围不要重读；大文件先 grep/offset 定位；编辑后只读改动区域」。
- 旧任务不迁移；主任务与子代理共用同一工具层；不加运行时硬预算。

## User Stories

1. As a 用户, I want 长命令不再在消息流里刷出几十张 `terminal_read` 卡, so that 最终正文更容易找到.
2. As a 用户, I want agent 等到命令输出安静下来再继续, so that 一条长命令只占一个工具轮次.
3. As a 用户, I want 等待期间终端面板仍实时显示输出, so that 我还能看到命令进展.
4. As a 用户, I want 交互式程序一出现提示就尽快返回, so that agent 能及时回答 y/n 或补充输入.
5. As a 用户, I want 完全静默的长命令让 agent 一直等到超时, so that 安静的命令不会被空读取空转.
6. As a 用户, I want 等待超时时结果明确写「会话仍在运行」, so that agent 不会把安静误判成命令结束.
7. As a 用户, I want 会话真正退出时拿到退出码, so that 失败命令的结局可见.
8. As a 用户, I want 长等待被中断时保留已经读到的输出, so that 中断不会丢掉一段进展.
9. As a 用户, I want `wait=true` 直接采用新的静默等待, so that 我不用改提示词或习惯就能减量.
10. As a 用户, I want 需要增量输出时可以显式选择 `output`, so that 交互式与流式观察不被静默等待拖慢.
11. As a 用户, I want 短命令继续用一次性执行, so that 不为 `ls` / `cat` 这类命令背会话生命周期.
12. As a 用户, I want 会结束的长命令用会话 + 静默等待, so that 既有实时输出又只有 1–2 次读取.
13. As a 用户, I want 常驻服务与 watch 用首段输出模式, so that agent 不会一直阻塞到超时.
14. As a 用户, I want `run_terminal_command` 的 120 秒上限保持不变, so that 挂死的命令不会长时间占住回合.
15. As a 用户, I want 请求的超时超过上限时结果给出改用会话的提示, so that agent 不会反复重试同一条长命令.
16. As a 用户, I want 子代理也获得同样的等待行为, so that 委派的终端工作同样安静.
17. As a 用户, I want 不新增设置开关, so that 升级后立即生效.
18. As a 用户, I want 旧任务的终端读取锚点保持原样, so that 历史记录不会因新语义错乱.
19. As a 用户, I want 大文件读取回灌连续的一段内容, so that agent 能看到足够上下文而不是 12 行碎片.
20. As a 用户, I want 大文件结果附上下一个 offset 的续读提示, so that agent 能有意识地读剩余部分.
21. As a 用户, I want `grep` / `glob` / `apply_patch` 的投影保持现状, so that 其他工具不回退.
22. As a 用户, I want agent 不重复读未变化的同一范围, so that 文件探索少走回头路.
23. As a 用户, I want agent 先用 grep / offset 定位再读, so that 读取范围更窄、调用更少.
24. As a 用户, I want 编辑后只复核改动区域, so that 补丁不会触发整文件重读.
25. As a 用户, I want 连续窗口省略的内容仍能从快照分页补读, so that 投影紧凑不损失最终细节.
26. As a 用户, I want `read_file` 结果不新增版本字段, so that 工具输出保持简单.
27. As a 用户, I want 等待模式切换不改变终端会话的创建、复用、权限与收尾规则, so that 现有终端工作流不变.
28. As a 用户, I want 等待超时、会话退出、用户中断三种结局都有明确文案, so that agent 能据此决定继续等、收尾还是换方式.
29. As a 开发者, I want 脚本化测试覆盖 `none` / `output` / `idle` / 超时 / 退出 / 中断, so that 等待语义是确定性的.
30. As a 开发者, I want 投影测试覆盖 `read_file` 超 8 KiB 与未变的 `grep` / `glob`, so that 回灌模型的文本被保护.
31. As a 开发者, I want 用真实任务抽样观察终端调用降幅, so that 模型行为是实测而不是假设.
32. As a 开发者, I want `read_file` 重复读只作观察指标, so that 软约束不被包装成硬承诺.
33. As a 开发者, I want 不做数据迁移, so that 旧任务无需重建.
34. As a 开发者, I want ADR 0042 与「等待模式」词条, so that 「输出静默 ≠ 命令结束、会话退出 ≠ 命令结束」被记录下来.
35. As a 开发者, I want 工具描述与终端策略同步改写, so that 模型知道每种模式该在什么时候用.

## Implementation Decisions

- **终端等待接口**：`terminal_read` 新增 `waitFor`，取值为 `none`（立即返回，默认）、`output`（有新输出即返回）、`idle`（看到输出后静默 2 秒返回；等待期间完全没有输出则等到超时；会话退出立即返回）。`wait:true` 作为 `idle` 的兼容别名；`waitFor` 显式出现时优先于 `wait`；`wait:false` 且无 `waitFor` 等同 `none`。
- **超时口径**：`output` 默认 10 秒、上限 60 秒；`idle` 默认 60 秒、上限 10 分钟；`none` 忽略超时。超时返回已累积输出、等待时长与「会话仍在运行」状态；会话真正退出时返回输出与退出码；已退出会话无论模式立即返回。
- **静默判定**：`idle` 只在「本轮等待期间观察到过输出」后启动 2 秒静默计时；若一开始就没有任何输出，不立即返回，而是等到超时。输出包括 shell 提示符、ANSI 控制序列等 PTY 数据；静默是启发式信号，不承诺精确的命令完成检测。
- **中断语义**：长等待被用户中断时，返回中断前已累积的输出与中断标记，不丢弃已读水位；会话继续运行，后续可再次读取。
- **终端路由**：短命令继续用一次性 `run_terminal_command`（阻塞到进程退出，一条命令一次调用）；会自己结束的长命令用 `spawn_terminal` + `terminal_read waitFor:"idle"`；交互式程序、watch、常驻服务用会话 + `output`。`run_terminal_command` 的 120 秒上限不提高；`timeoutMs` 被上限夹紧时，结果追加提示「超过上限的有限命令请改用会话 + `waitFor:"idle"`」。
- **描述与策略**：`terminal_read` 描述改为三模式说明；`spawn_terminal` 描述补充「初始命令若会自己结束，可用 `idle` 等它安静」；`TERMINAL_USAGE_POLICY` 把「长命令追进展带 `wait=true` 一次等待」改写为「有限长命令用 `idle` 等到静默；交互/流式用 `output`；短命令用 `run_terminal_command`」。
- **read_file 投影**：仅对 `read_file` 特判。超过 8 KiB 投影预算时，在预算内保留连续前缀窗口（约 7 KiB 正文），按完整行与 UTF-8 字符边界截取；附「共 N 行，已显示 X–Y 行；续读用 offset」提示。完整内容仍保存到工具结果快照，`read_tool_result` 分页规则不变。`grep` / `glob` / `apply_patch` 的投影与 `TOOL_RESULT_TEXT_BUDGET` 不变。
- **read_file 引导**：`read_file` 描述增加「同一文件同一范围已读过且内容未变不要重读；大文件先用 grep / offset 定位；编辑后只读改动区域，不整文件重读」。不新增 `version` 字段，不做机械读取缓存。
- **作用范围与默认**：主任务与子代理共用同一工具层；默认开启、无设置开关；不迁移旧数据，旧任务的 `terminal_read` 锚点呈现不变；不改消息流 UI、终端面板 UI 或工具卡结构。
- **文档**：ADR 0042 记录两项决策与取舍；ADR 0033 / 0036 标注部分修订；GLOSSARY 增「等待模式」并补充「终端会话」的「命令结束 ≠ 会话退出」边界。

## Testing Decisions

- 好测试只断言外部可见行为：`terminal_read` 的工具结果文本与状态、`read_file` 回灌模型的最终文本；不断言 `readWithWait` 的分片循环、`projectToolResult` 的私有分支或管理器内部字段。
- **终端工具缝（复用现有）**：`terminal-sessions` 的工具级测试（fake 管理器）+ 终端会话管理器测试（fake PTY）。覆盖：`none` 立即返回；`output` 首段输出即返回；`idle` 看到输出后静默 2 秒返回；`idle` 完全无输出等到超时；会话退出立即返回；`wait=true` 等同 `idle`；`waitFor` 优先于 `wait`；`output` / `idle` 的默认值与上限；超时文案含「会话仍在运行」；退出文案含退出码；中断保留已读输出。现有 `wait=true` 立即返回的测试与 60 秒夹紧测试按新语义更新。
- **投影缝（复用现有）**：工具结果投影预算测试 + `read_file` 预算测试。覆盖：超过 8 KiB 的 `read_file` 回灌连续行窗口而非前 12 行；提示包含总行数、已显示行范围与下一个 offset；连续窗口在 UTF-8 字符边界截取；`grep` / `glob` / `apply_patch` 的投影不变；快照仍保存完整内容且 `read_tool_result` 可分页。
- 不新建测试 harness，不新增 e2e 场景：本次不改 UI 交互面；真实任务抽样属于验收观察，不是自动化测试。
- **验收口径**：终端硬指标——脚本化场景覆盖持续输出后静默、完全静默、会话退出、`output` / `none`、中断保留输出；真实任务抽样（test / build / dev server 启动）单命令 `terminal_read` ≤2 次，主任务工具调用总数相对基线下降 ≥25%；护栏为任务成功率不降、总耗时不变差。`read_file` 观察指标——脚本断言连续投影窗口；真实任务观察「同范围、无编辑」重复读下降 20%，不作硬门禁。

## Out of Scope

- 命令完成的精确检测（shell 集成 / OSC 133 / 哨兵包裹）与 `waitFor:"exit"`：会话退出不等于命令结束，本期不做。
- 提高 `run_terminal_command` 的单命令超时上限；长命令仍走会话。
- 运行时硬护栏：连续读取 N 次强制切换模式、每任务工具调用预算、重复调用自动合并。
- `read_file` 的机械读取缓存、`version` 字段、按 mtime/hash 的未变化提示。
- `grep` / `glob` / `apply_patch` 的投影改造与全局 8 KiB 预算调整。
- 消息流 UI、终端面板 UI、工具卡结构、`terminal_read` 锚点规则（ADR 0033 / 0041 维持）。
- 降低 `update_plan` 频次、shell 命令批处理、`read_file` 之外的重复调用治理。
- 旧数据回填、迁移或按时间戳推断行为。
- 真实模型的自动化 A/B 框架；验收采用脚本化确定性测试 + 人工真实任务抽样。

## Further Notes

- 基线、符号指针与已知风险见 `.scratch/source-reduction/notes.md`；统计脚本为同目录 `stats.mjs` 与 `readfile-stats.mjs`。
- 2026-12-05：实现与脚本化验收完成（集成分支 `integration/source-reduction`，tip `cfae22e`）；票 01–04 已关单，票 05 的真实任务抽样待人工，见 `acceptance.md` §3。
- 关键基线：`terminal_read` 565/1476（38.3%），98.9% 带 `wait=true`，35.5% 完全重复；单会话最高 199 次读取；`read_file` 126 次、56 次额外读、投影截断仅 4.8%。上界估算：终端读取折叠到每会话 1 次，调用总数 1476 → 935（−36.7%）；终端密集任务 65 → 6（−91%）。
- 已知风险：2 秒静默窗口可能在构建正常停顿时提前返回，结果必须明确「仍在运行」；`wait=true` 语义变更是破坏性变更，交互场景最多多等 2 秒；`read_file` 的引导是软约束，调用数下降不保证。
- 实施顺序建议：先终端等待（含描述/策略与既有测试迁移），再 `read_file` 连续投影（含描述引导）；两者共用 ADR 0042，可独立验收。
- 验收时用同一统计脚本复测新跑任务，记录单命令读取数、主任务总调用数与 `read_file` 重复读观察值。
