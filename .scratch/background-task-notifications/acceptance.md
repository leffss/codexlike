# 后台任务通知组合验收（票 04）

日期：2026-12-06。分支 `codex/notification-04`，起点 `2bb4c5e628b951671c2c34f8edd072f4d4c6b6b8`（01/02/03 已合）。工作目录 `C:/Users/leffss/.codex/worktrees/notification-04/ai-agent`。当前状态：软件实现与自动化验证完成，票 04 为 ready-for-human；安装版/便携版的 Windows 原生投递仍待独立实机验证。最终有效结果见文末，早期产物已作废。

## 证据分类与隔离

- 自动化真实链路：真实 TaskManager、SQLite、输入队列/任务排队、目标编排、类型化 IPC；模型只连接本地 mock。系统外部通知动作完整替换为 recording adapter，不构造 Electron Notification，不访问用户实际数据库/provider/key。
- Electron 真实窗口：`e2e/notifications.mjs` 真实渲染器、设置页/工作台、隐藏/最小化/失焦及导航；系统通知依旧是外部动作替身。不能据此声称 Windows 实际展示、播放声音或操作中心点击成功。
- 原生 Windows 投递：尚未通过。当前用户开始菜单 `CodexLike.lnk` 指旧 `C:/Users/leffss/Desktop/codexlike-acceptance/nsis-install/CodexLike.exe`，不是本轮产物。保留该文件和原注册现场，不用本轮安装覆盖。

## 已执行的命令和结果

命令均在上述 worktree 直接运行取得退出码，无 `tail` 等管道。

| 命令                                                                                                            | 退出码 | 范围/证据                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git status --short` + `git merge --ff-only codex/background-task-notifications`                                | 0      | 开始时干净，ff e31a1e9→2bb4c5e；依赖安装由编排者先执行成功                                                                                                                                                                                |
| `pnpm --filter @codexlike/agent-core run build`                                                                 | 0      | 新 worktree 首次测试前建立 Core dist；首次直接 Vitest 因 Core dist 未存在退出 1，仅环境准备失败                                                                                                                                           |
| `pnpm --filter @codexlike/desktop exec vitest run tests/lifecycle/notification-startup.test.ts`                 | 1→0    | 真正 red 为 COM argv 仍初始化 node:child_process；拆出惰性 bootstrap 后 3 条通过，后加精确反例共 10 条通过                                                                                                                                |
| `pnpm --filter @codexlike/desktop exec vitest run tests/tasks/notification-ipc.test.ts`                         | 1→0    | freeze 后旧 click 仍导航的 red；freeze/thaw/stopAndDrain 接通通知门后 11 条通过；含 close 抛错、诊断回调抛错的退出隔离                                                                                                                    |
| `pnpm --filter @codexlike/desktop exec vitest run tests/lifecycle/notification-native.test.ts`                  | 1→0    | 原生 async failed 的诊断抛错泄漏、show 抛错不清理分别先 red；隔离 reporter 与清理后共 5 条通过；这些是外部 API 替身，不是 OS 投递                                                                                                         |
| `pnpm --filter @codexlike/ui exec vitest run tests/workspace-queue-ui.test.tsx`                                 | 1→0    | 实时归档元数据、预查后删除、草稿加载期间归档分别先 red 后 green；最终查询后再次确认任务状态                                                                                                                                               |
| 同上（pending-view→freeze 专门切片）                                                                            | 1→0    | 退出确认在通知 view 等待期间发生时，原行为把 A 草稿切到 B；ApplicationExit 上下文同步冻结并消费旧导航后，取消退出也不重放。最终 24 条通过                                                                                                 |
| `pnpm --filter @codexlike/ui exec vitest run tests/settings-page-ui.test.tsx tests/workspace-queue-ui.test.tsx` | 0      | 41 条通过；设置保存失败可见且可重试，读失败不启用默认开关                                                                                                                                                                                 |
| `pnpm --filter @codexlike/desktop exec vitest run tests/build-loading.test.ts`                                  | 1→0    | 入口改惰性导入后旧测试同步检查 whenReady 失败；改为等待真实 bootstrap 的边界结果，5 条通过（未放宽超时）                                                                                                                                  |
| `pnpm build`（首次组合构建）                                                                                    | 0      | Core/desktop/UI 新鲜构建；Vite 只有既有大块与依赖注释警告                                                                                                                                                                                 |
| `pnpm --filter @codexlike/desktop run test:e2e:notifications`（扩展生命周期）                                   | 1→0    | 首轮 restart 恢复设置页却等待 settings-open；再轮断言声音未注意原场景曾关闭声音。修正场景准备与完整强杀进程树后成功。覆盖旧请求、归档/删除、真实进程重启设置/历史不补发、新事件照常发送，以及前票全部通知/队列/目标场景。原生发送始终替身 |
| `pnpm exec prettier --write <本票显式源码/测试路径>`                                                            | 0      | 仅本票文件；后续新鲜 build 正在执行                                                                                                                                                                                                       |

## 已实现的生命周期口径

Windows packaged 最早入口拒绝精确 `-Embedding` 或 `/Embedding`（忽略大小写），`app.exit(0)` 后不导入应用 bootstrap，不申请单实例锁、不注册 whenReady、不恢复任务或初始化原生 adapter。`--Embedding`/带后缀/普通/`--hidden` 不匹配。second-instance 同样先过滤该 COM 参数。打包参数实测仍待构建后补。

退出确认 freeze 禁止发送和点击；取消退出恢复之后的新事件，真正 stopAndDrain 在排空任务前关闭通知，本次原生实例最佳努力 close，清理异常不阻塞退出。没有全局 handleActivation、持久通知映射、退出后服务或用户注册项删除。旧 toast 可能令系统短暂创建 exe，但入口拒绝使它不能回工作台/恢复任务/常驻；不声称 Windows 从不创建冷启动进程。

## 原生验收边界与剩余人工步骤

平台依据已读：`C:/Users/leffss/AppData/Local/Temp/codex-notification-platform-notes-20261206.md`。Electron 45.2.3 的 Notification 构造可自动 EnsureShortcut/EnsureCLSIDRegistry，`UnregisterActivator` 不删除持久身份。NSIS 安装与 zip 共用 `com.codexlike.app` / CodexLike；当前旧快捷方式和可能的 COM 注册不能当作本轮身份，也不能为测试擅自覆盖。编排者确认保护原现场；真实原生投递若无法安全隔离，则保持 ready-for-human，不降口径。

已完整读取 computer-use SKILL.md、guidance、confirmations 与 API；工具可用，不以“无 GUI”解释缺少原生证据。本轮原生步骤未执行的具体原因是既有生产身份需要保护、尚无干净身份实机，以及缺少真实展示/听觉证据；测试范围已获授权，不把这项代理的现场保护判断写成技能强制审批。未自动修改安全/隐私设置、未使用 Win 快捷键、未混入 PowerShell UIA。

可长期复核的平台官方依据（2026-12-06 本轮重新打开核对，版本固定 45.2.3）：

- [Electron Windows activator 源码](https://raw.githubusercontent.com/electron/electron/v45.2.3/shell/browser/notifications/win/windows_toast_activator.cc)：unpackaged 路径注册时可补快捷方式及 HKCU CLSID/LocalServer32；注销当前 COM class object 不等于清除持久身份。NSIS 不属于源码所指的 MSIX packaged identity。
- [Microsoft LocalServer32](https://learn.microsoft.com/en-us/windows/win32/com/localserver32)：COM 启动会追加 `-Embedding`；这是通用 COM 标志，不是通知专属标志。入口保守拒绝，不提供可用的退出后服务。
- [Electron 45.2.3 Notification API](https://raw.githubusercontent.com/electron/electron/v45.2.3/docs/api/notification.md)：`isSupported` 只表示平台能力；全局 `handleActivation` 包含冷启动能力，本轮未接。仅保留运行期实例 click，close 是最佳努力，不能视为系统绝无残留。
- [Electron 45.2.3 通知教程](https://raw.githubusercontent.com/electron/electron/v45.2.3/docs/tutorial/notifications.md)：Windows 通知依赖开始菜单身份/ToastActivatorCLSID；教程中的 Squirrel 自动集成不能直接等同于本仓 NSIS 或 zip 已通过。
- [Electron Windows notification sender 源码](https://raw.githubusercontent.com/electron/electron/v45.2.3/shell/browser/notifications/win/windows_toast_notification.cc)：silent 映射到原生 toast audio 属性，Show 成功后发 displayed 回调；不能用其证明 banner 真正可见，也不能用 `silent: false` 证明实际可听。

待最终产物就绪后由用户在独立 Windows 用户/干净身份机器，或在明确处理原有安装与快捷方式共存后执行：

1. 分别安装本轮 NSIS 与单独解压 zip，记录 exe 路径、产物 SHA256、Electron/OS build、开始菜单目标/AUMID/CLSID；不要借用旧 exe 的身份当本轮成功。
2. 在隔离 CODEXLIKE_HOME 中配置本地 mock（不读真实 provider/key），后台任务审批/问答、普通结束、执行失败、目标完成/护栏各发一条。观察真正 banner 与操作中心内容，确认仅标题/类别。
3. 失焦、最小化、点 X 托盘驻留分别触发新事件，确认发送不唤窗；点击 banner 和操作中心旧通知，观察设置页返回当前任务、已处理请求不重放、归档只读、删除提示。
4. 默认静音；开启声音后在 Windows 允许条件下实际听到声音。由用户操作系统通知禁用/勿扰，验证不抢焦点、不反复重试；不能用 silent 参数或 show 回调代替听觉/展示证据。
5. 正常真正退出后观察通知清理及无额外通知服务；旧操作中心通知（若仍有）点击后不能进入工作台/恢复任务/常驻。参数模拟只能佐证入口拒绝，不能冒称原生 COM 路径已实测。崩溃/注销单独记录。
6. 安装/zip 分别完成后再测试共存与移动目录，记录共享身份的实际变化与限制。

最终产物路径/哈希、相关 E2E、NSIS+zip、冷启动/COM 参数 smoke、正常 commit hooks 与最终勾选状态见文末最终结果。

## 首轮构建及相关 Electron 回归（已被最终代码复核取代）

`pnpm build`（最终源码格式化后）退出 0。下列命令均基于该新鲜构建直接运行，无旧 dist：

| 命令                                                                                                                   | 退出码  | 结果                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @codexlike/desktop run test:e2e:notifications`                                                          | 0       | 前票通知/队列/目标 + 归档/删除 + 跨真实进程恢复/新事件全链；系统 adapter 替身                                                                                                                       |
| `pnpm --filter @codexlike/desktop run test:e2e:input-queue`                                                            | 0       | 连续输入队列只在最终空闲后结束                                                                                                                                                                      |
| `pnpm --filter @codexlike/desktop run test:e2e:input-queue-restart`                                                    | 0       | 重启恢复暂停/非暂停队列与后台消费                                                                                                                                                                   |
| `pnpm --filter @codexlike/desktop run test:e2e:task-queue-restart`                                                     | 0       | 应用任务排队 FIFO/中断/重启                                                                                                                                                                         |
| `pnpm --filter @codexlike/desktop run test:e2e:goal-continuation`                                                      | 0       | 目标中间回合/验证/完成后队列                                                                                                                                                                        |
| `pnpm --filter @codexlike/desktop run test:e2e:goal-budget`                                                            | 0       | 预算护栏、重启状态、显式恢复                                                                                                                                                                        |
| `pnpm --filter @codexlike/desktop run test:e2e:goal-restart`                                                           | 1→1→1→0 | 先独立复跑仍失败；原子控件快照证实 goal-changed 先于 resume IPC 回包、busy 尚未释放，不是产品按钮语义退化。补等待暂停按钮解除 busy（仍 15s 原场景预算）后原场景通过。没有修改产品目标行为或放宽超时 |
| `pnpm --filter @codexlike/desktop run test:e2e:exit`                                                                   | 0       | 3 个真实进程，取消/确认、两种退出入口、主子代理、草稿/滚动与零重放                                                                                                                                  |
| `pnpm --filter @codexlike/desktop run test:e2e:deletion`                                                               | 0       | 删除真实链与活动任务保护                                                                                                                                                                            |
| `pnpm --filter @codexlike/desktop run dist`                                                                            | 0       | Electron 45.2.3 + electron-builder 26.18.0，Windows x64 NSIS+zip；未配置签名，未安装产物                                                                                                            |
| `pnpm --filter @codexlike/desktop run test:e2e:packaged`                                                               | 0       | win-unpacked 真 exe：三种 COM 参数快速退出 0，无业务目录、未到 bootstrap；--hidden 正常初始化不显窗；second-instance COM 不唤窗/普通启动唤窗；缺失父目录冷启动/真实 UI                              |
| `Expand-Archive ...CodexLike-1.0.0-portable.zip ...zip-acceptance`                                                     | 0       | 解压实际 zip，未修改安装/快捷方式                                                                                                                                                                   |
| `CODEXLIKE_PACKAGED_EXE=<release/zip-acceptance/CodexLike.exe> pnpm --filter @codexlike/desktop run test:e2e:packaged` | 0       | 实际 zip exe 同样通过 COM/--hidden/second-instance/冷启动                                                                                                                                           |
| `7z.exe x <Setup.exe>` 与 `7z.exe x <$PLUGINSDIR/app-64.7z>`                                                           | 各 0    | 仅解包 NSIS 负载到 release/nsis-payload；不是安装验收，没有运行安装器或修改卸载项/快捷方式                                                                                                          |
| `CODEXLIKE_PACKAGED_EXE=<release/nsis-payload/CodexLike.exe> pnpm --filter @codexlike/desktop run test:e2e:packaged`   | 0       | 实际 NSIS 负载 exe 参数/隐藏/第二实例/冷启动通过                                                                                                                                                    |
| 同上 `... run test:e2e:notifications`                                                                                  | 0       | NSIS 负载真实窗口全通知链通过，但 adapter 替身，不能称为原生 OS 通知成功                                                                                                                            |

没有运行 `test:e2e:all`：本票按交互面实跑上述相关专项（all 中原有 window-controls 的原生 PowerShell UIA 拖窗未执行；不会与 computer-use 混用）。新通知专项已由前票接入 all；默认集成测试会由最终 commit hooks 再运行。

通知专项的闭窗分支进一步使用真实 `win.close()` 触发正常托盘驻留，再发生新请求；隔离 fixture 预置 `residencyHintShown: true`，避免首次驻留的旧功能原生气泡。该轮 dev/zip 曾复跑通过；最终代码的有效证据见文末。

## 首轮产物身份（已作废；Windows 11 家庭版 中文版 10.0.26300 / build 26300）

产物都在 worktree `packages/desktop/release/` 下；编排者另行复制最终产物到 integration 的 ignored `release-notifications/`，本 checkout 保留。以下早期 SHA256 仅供审计，不是最终交付物：

| 文件                                | SHA256                                                             |
| ----------------------------------- | ------------------------------------------------------------------ |
| `CodexLike-1.0.0-portable.zip`      | `06C261785BF88F37C839F1C32F855BE081A958BEB795D61FC2BA5522D935DF9C` |
| `CodexLike-Setup-1.0.0.exe`         | `31AD87AE54FCE0D98C8587CFBF985F98838C9B806D5D9C8E06273038C642FF34` |
| `win-unpacked/resources/app.asar`   | `FECF375BE06C40C03942BA5570FBCAF2C06CD159705EDFA1CCE6B233F1788EA4` |
| `zip-acceptance/resources/app.asar` | 同上（实际 zip 解压后核对）                                        |
| `nsis-payload/resources/app.asar`   | 同上（实际 NSIS 负载解包后核对）                                   |
| `packages/desktop/dist/main.cjs`    | `1A0CC60A5BB1B40805D1CC1B976B09AA99B0C1ABD682E765DD97E4E90149BD93` |
| `packages/ui/dist/index.html`       | `48CD214AD49EA32510A5BE041E47B30D9320A34D90F735D9EE67A97CD8CBFFA9` |

NSIS 与 zip 的 asar 相同只证明应用代码身份一致，不证明两种安装/身份情况下原生通知均能实际投递。没有删除、覆盖既有用户快捷方式或注册项。

补充：真实 `win.close()` 驻留分支的最终通知专项在开发产物与 `release/zip-acceptance/CodexLike.exe` 上复跑均退出 0，未发送任何原生系统通知。`notification-ipc.test.ts` 后续新增真实 IPC/实际磁盘 + 单次外部 `renameSync` 故障注入，验证旧声音偏好保留、同入口重试成功，共 12 条通过；没有 mock 内部设置存储。旧“新进程恢复”测试名已改为“重新装配读取”，真正跨进程证据由 Electron 专项提供。

只读现场复核：当前开始菜单 `CodexLike.lnk` 仍指向 `C:/Users/leffss/Desktop/codexlike-acceptance/nsis-install/CodexLike.exe`，SHA256 为 `8293B9525B3BED6EF407B75FA06FC03E0657E44F71870EED2D323ACBDC9239D6`。本轮没有运行安装器/原生 Notification 构造，没有修改该快捷方式或 COM/卸载注册项。

## 首次正常提交 hooks 发现与修复（未提交成功）

`git commit -m "fix(desktop): isolate notification navigation and activation lifecycle"` 首轮退出 1：ADR/定位器/lint/lint-staged/typecheck 通过；Core 66 文件、907 通过/1 跳过；desktop 88 文件中 87 通过，790 通过/1 跳过/1 失败。失败是既有 `live-task-ipc` 的“准备失败不改变上一轮现场”断言：新增整个 TaskRecord 会把独立变动的 `updatedAt` 带入 TaskView。保留原断言，将新字段收窄成导航实际需要的 `archivedAt`，不再携带整条元数据。定向 `live-task-ipc + notification-ipc` 17 条及 UI 24 条通过。正常提交 hooks 重试中。

以上首轮 release 产物的身份与 E2E 成绩保留作审计，但 TaskView 字段收窄后必须重建再做最终专项/打包检查；最终有效产物 SHA 以后面的最终结果节为准，不能把旧压缩产物误作最终版本。

## 自动批准审核拒绝的可选清理

自动批准审核在执行前拒绝了一个可选清理命令，仅返回 `blocked by policy`，没有更具体理由。原动作是对本票生成的三个解包目录先 `Resolve-Path`、核验直接父目录为本 checkout 的 `packages/desktop/release`，然后逐个 `Remove-Item -LiteralPath <绝对路径> -Recurse -Force`。整个命令未执行，没有删除其中任何目录，也未换工具重删：

- `C:/Users/leffss/.codex/worktrees/notification-04/ai-agent/packages/desktop/release/zip-acceptance`
- `C:/Users/leffss/.codex/worktrees/notification-04/ai-agent/packages/desktop/release/nsis-extraction`
- `C:/Users/leffss/.codex/worktrees/notification-04/ai-agent/packages/desktop/release/nsis-payload`

三者都在本票 checkout 内，不是独立 Temp 目录；原 zip、Setup.exe 和 win-unpacked 不属于这次拟删除目标。后续清理应保留/避开这些被拒目标，不绕过审核；构建、验证和提交继续，不请求额外批准。

编排者已确认：因三个被拒删除目标位于 04 checkout 内，最终也不执行 `git worktree remove` 或使用其他工具间接删除整个 04 worktree；该 checkout 连同三个目录一并保留，不移动或重删这些目标。Setup.exe 与 portable.zip 的只读/复制不在被拒删除范围内，编排者将另行保存最终产物。

第二轮正常提交 hooks：ADR/定位器/lint/typecheck 与 Core 907 通过/1 跳过；desktop 790 通过/1 跳过，但无关的 `tests/git/selected-commit-ipc.test.ts` 生成用例遇本地 mock 的 fetch `bad port`。未改测试或放宽超时，先独立运行 `pnpm --filter @codexlike/desktop exec vitest run tests/git/selected-commit-ipc.test.ts`，退出 0、7 条通过；之后再正常提交重试。该失败与通知逻辑无关，保留实测记录。

第三轮正常提交 hooks 的 Core 默认测试遇 4 条真实 git hook 5 秒超时（commit-cleanup 1、git-service 3）；同轮 NSIS 压缩已在运行，未盲杀、未放宽测试超时。打包最终退出 0 后，将这两个文件独立复跑并再串行执行正常 hooks；后续重型构建/全测不再并行。此轮没有产品逻辑新失败。

压缩结束后的独立复核：`pnpm --filter @codexlike/agent-core exec vitest run tests/git/commit-cleanup.test.ts tests/git/git-service.test.ts` 退出 0，2 文件/40 条通过，未修改测试超时或产品代码。之后正常 hooks 串行重试；没有与新的构建/压缩并行运行。

## 最终有效结果（代码 8c273f7；集成 2686264）

本节取代上文早期构建/产物成绩。最终代码正常提交 hooks 已退出 0：ADR、E2E locator、lint、lint-staged、typecheck 全通过；Core 907 通过/1 跳过，desktop 791 通过/1 跳过，UI 975 通过，最后 desktop/UI build 均通过。没有跳过 hook、放宽超时或并行运行重型检查。收尾仅修改本票的四个 Markdown 文件，文档提交也使用正常 hooks；本节不提前声称尚未结束的文档 hook 结果。

最终代码的源文件最新 mtime：desktop 2026-12-06T08:52:25.052Z、UI 08:53:19.642Z；hook 后 main/preload 09:03:59Z、UI 09:04:19Z，均新于源码。只读 asar.extractFile 哈希核对：最终包内 main/preload 与 hook 产物相同，包外 ui-dist/index.html 与 UI dist 相同。没有依赖旧源码或旧解包目录的成绩。

### 最终新鲜构建专项

命令均直接取退出码，串行运行；模型使用本地 mock，原生通知 adapter 完整替换。

| 命令（desktop 包 script）         | 退出码 | 覆盖                                                                                                                                                             |
| --------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| test:e2e:notifications            | 0      | 前台/其他任务、设置页、隐藏/最小化/失焦、主子请求合并、旧请求、归档/删除、进程重启偏好/历史不补发/新事件、队列/失败/Stop、目标完成/护栏、真实 win.close 托盘驻留 |
| test:e2e:input-queue              | 0      | 连续输入队列最终空闲                                                                                                                                             |
| test:e2e:input-queue-restart      | 0      | 队列暂停、进程重启及后台消费                                                                                                                                     |
| test:e2e:task-queue-restart       | 0      | 应用任务队列 FIFO、中断、重启                                                                                                                                    |
| test:e2e:goal-continuation        | 0      | 目标验证/续跑/完成后队列与重启记录                                                                                                                               |
| test:e2e:goal-budget              | 1→0    | 首次恢复按钮矩阵瞬态失败，随后诊断矩阵已是预期；独立原命令重跑通过，未改代码/测试/超时                                                                           |
| test:e2e:goal-restart             | 0      | 强杀恢复暂停、原文/标记、显式恢复                                                                                                                                |
| test:e2e:exit                     | 0      | 三真实进程、取消/确认、主子代理、草稿/滚动、异常恢复、零重放                                                                                                     |
| test:e2e:deletion                 | 0      | 删除真实链及活动任务保护                                                                                                                                         |
| test:e2e:packaged（win-unpacked） | 0      | 三种 COM 参数模拟快速退出 0，无应用数据/bootstrap；hidden、第二实例、冷启动与真实 UI                                                                             |

每行完整调用为 pnpm --filter @codexlike/desktop run <script>。未运行 test:e2e:all，范围选择与上文一致；不把专项成绩写成全量 E2E。

### 最终实际双压缩产物复核

本轮最终 dist 已退出 0，压缩先于最终正常 code hook 结束。随后验证其 main/preload/UI 与 hook 最终构建字节身份完全相同。没有重复打包或与全测并行压缩。

保留旧 zip-acceptance、nsis-extraction、nsis-payload 原样；对最终 zip 使用 Expand-Archive 到 final-zip-acceptance，退出 0；7-Zip 25.01 对最终 Setup.exe 解包到 final-nsis-extraction，再解 app-64.7z 到 final-nsis-payload，两步各退出 0。仅解包，没有运行安装器。

分别设置 CODEXLIKE_PACKAGED_EXE 为 release/final-zip-acceptance/CodexLike.exe、release/final-nsis-payload/CodexLike.exe，依次执行 test:e2e:packaged 与 test:e2e:notifications，四次均退出 0。两份真实 exe 都覆盖 COM 参数模拟、hidden、第二实例、冷启动，以及全部通知真实窗口链。adapter 始终替身，不是原生投递或真实 COM 证据。

| 文件                                    | SHA256                                                           |
| --------------------------------------- | ---------------------------------------------------------------- |
| CodexLike-1.0.0-portable.zip            | AC6B9D76395D7D79B00AC8F8A646B0014E941794C62F6DA264C97DEEB49740C5 |
| CodexLike-Setup-1.0.0.exe               | 0427DF5E247DE38D509E1085501EE004A7333D2335986467CEFD47A2DE81E45A |
| CodexLike-Setup-1.0.0.exe.blockmap      | 1C748CE3C41F4E52B626EDA2EA405F8AF403185C6ECD747CA144246360C49770 |
| win-unpacked/resources/app.asar         | 05179E7578203E82E8EED0DC9F8D0E1C058FF4EAA33359C85B77E72F8A26490D |
| final-zip-acceptance/resources/app.asar | 同上（实际最终 zip）                                             |
| final-nsis-payload/resources/app.asar   | 同上（实际最终 NSIS 负载）                                       |
| packages/desktop/dist/main.cjs          | ABD99CAF5B2E7B54B3C33E16D21D8B7E528AF9347267505467E64F684FA010FD |
| packages/desktop/dist/preload.cjs       | 4C39D82E241427F45F28541C512ABD61914F722D6579C1675DADD9B36E411C18 |
| packages/ui/dist/index.html             | 834C07274F2A3FED6EC97695D3970EB53356E96561D0B1692BE8EF8C75AC50EC |

来源均在本 checkout packages/desktop/release/；编排者已将最终 zip、Setup.exe、blockmap 复制到稳定交付路径 C:/Users/leffss/Desktop/ai-agent/packages/desktop/release-notifications-20261206/，复制后分别核对上述 SHA256 一致。最终 release asar 身份与旧解包目录 FECF375B… 不同，旧目录仅保留审计，不得拿来验收最终版本。

### 最终独立代码审查

编排者在 baseline 67285335 → reviewed code HEAD 2686264 的集成分支上启动两个新上下文只读审查，返回结果：

- Standards：0 项明确规范违反，0 项值得处理的结构问题；failure/goalCompleted 短分支具有不同语义，不要求机械抽取。
- Spec：0 项代码缺陷，0 项越界；唯一未完成范围是安装版/便携版的原生 Windows 实机验收。

### 状态与清理边界

票 04 的软件验收条目及“据实记录未完成原生范围”已勾选；Windows 安装版/便携版原生验收项仍未勾选，票与父规格为 ready-for-human，未冒称整票 done。剩余人工步骤按前述六项执行，保护既有 CodexLike.lnk 与注册现场；本轮没有原生 Notification 构造、安装覆盖或系统设置修改。

编排者反馈：01–03 的 git worktree remove 均返回 Directory not empty，Git 已注销，磁盘依赖/构建残留保留。01 对已核验绝对路径的递归残留清理另被自动审核拒绝，仅有 blocked by policy，未执行；02/03 未尝试递归补删。04 保留注册 checkout 及三个先前被拒删除的子目录，未移动、删除、间接重试或删除整个 checkout。以上不影响已提交代码、审查或最终交付物。
