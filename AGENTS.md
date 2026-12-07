# ai-agent

## Agent skills

### Issue tracker

Issues 以本地 markdown 文件形式跟踪，存放在 `.scratch/<feature>/` 下。见 `docs/agents/issue-tracker.md`。

### Triage labels

使用默认五角色标签：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`。见 `docs/agents/triage-labels.md`。

### Domain docs

Single-context 布局：根目录一个 `GLOSSARY.md` + `docs/adr/`。见 `docs/agents/domain.md`。

### 构建与检查

检查命令（test / e2e / dist）直接运行取退出码，不接 `| tail` 类管道（管道会吞退出码）。运行任何 Electron E2E 前先执行全仓 `pnpm build` 保证产物最新；改动 E2E 交互面（浮层/遮罩/面板结构/定位器等）后合入前实跑相关 E2E 场景或 `pnpm test:e2e:all`。

#### Worktree

新 worktree 先 `pnpm install --frozen-lockfile` 再跑任何检查。清理时若 `git worktree remove` 报 `Directory not empty`（残留 `node_modules`），用 `Remove-Item -Recurse -Force <dir>` 收尾；若报目录被占用（残留 dev server / vite），按目录路径定位并逐个终止进程后重删（勿按进程名盲杀）：
`Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'node.exe' -or $_.Name -eq 'electron.exe') -and $_.CommandLine -like '*<worktree目录>*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`

## Git 提交

每个会话只提交当前会话修改过的文件：提交前 `git status` 核对改动清单，确认每个文件都是本会话所改，再按显式路径逐个 `git add <file>`。工作区常有其他会话或手工操作留下的未提交改动，全量暂存（`git add -A` / `git add .`）会把它们混进本次提交。
