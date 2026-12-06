# 勾选文件提交：最终审查修复

完整审查基线：`f09b250`；修复前集成提交：`a9f3669`，修复提交：`c184460`，合入后：`607be20`。本轮只处理以下两项已确认发现；两轴独立复核通过后关闭 05 与规格。

## Standards

- **P3 / Duplicated Code**：`task-ipc.ts` 的 `deliverMessage` 在忙时入输入队列、异步准备后重路由、全局任务排队及提交占用分支，四次重复构造同一发送参数快照。
- **修复**：参数全部确定后构造一个 `QueueEnqueueInput`，由四处分支复用；保留 await、准入判断与执行占位顺序，不增加转发 helper 或镜像实现测试。
- **验证**：使用既有宿主准入、输入队列、任务排队和目标回归，以及真实 Electron goal-continuation / input-queue-pause；实际结果见下节。

## Spec

- **P2 / User Story 7**：`GitService.status` 给每个文件计算 fingerprint，继而调用工作区路径校验。`rel.startsWith("..")` 将合法 `..notes` 当作父目录逃逸，导致它与 `ordinary.txt` 同时存在时整个 status 失败。
- **修复**：仅拒绝完整父目录段（`..` 或 `..` 后跟本机目录分隔符）及跨盘绝对 relative；现有 realpath 与最近存在祖先解析继续阻止链接逃逸。
- **TDD**：已批准的真实 GitService seam 新增 status → selectedDiff → commitSelected 回归。初次运行 exit 1，明确在 status 报 `..notes` 路径越界。修复后另一次运行暴露测试误把现有选中 diff 当 unified diff，按实际公开格式校正内容断言后 exit 0。独立预期仍检查两文件可见、所选内容可检视、未选内容缺席、实际 HEAD 仅包含所选文件、普通文件磁盘及剩余状态保持。
- **Electron**：现有 changes 完整 fixture 文件名改为 `..notes`，覆盖合法名前缀的实际模型写盘、列表、diff、消息生成、失效复核、选中提交及重启闭环。

## 实际验证

所有命令直接读取退出码，无吞退出码管道；重型检查串行执行。

| 检查                                                                                                                                                                                      | 实际结果                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 新增 GitService 合法文件名定向回归                                                                                                                                                        | 修复前 exit 1（路径越界）；修复后 exit 0（1 passed）           |
| core：commit-cleanup / git-service / selected-diff / workspace，`--maxWorkers=1`                                                                                                          | exit 0，50 passed + 1 既有 Windows 文件 symlink skip，87.13 秒 |
| desktop：selected-commit-ipc / task-queue-ipc / input-queue-ipc / input-queue / task-queue / goal-controls-ipc / goal-continuation-ipc / goal-start-ipc / live-task-ipc，`--maxWorkers=1` | exit 0，116 passed，92.34 秒                                   |
| `pnpm typecheck`                                                                                                                                                                          | exit 0                                                         |
| `pnpm lint`                                                                                                                                                                               | exit 0，8 个既有 react-refresh warnings                        |
| `pnpm build`（产品源码冻结后）                                                                                                                                                            | exit 0，core / desktop / UI 统一构建                           |
| Electron `test:e2e:changes`（`..notes` fixture）                                                                                                                                          | exit 0，含选中范围、实际提交/原暂存、存活终端及重启            |

| Electron `test:e2e:goal-continuation` | exit 0，多轮判定/续跑/队列互锁与重启 |
| Electron `test:e2e:input-queue-pause` | exit 0，停止/插话/恢复/清空 |

提交使用仓库正常 pre-commit，不跳过检查。实际提交退出码与 hooks 全量检查结果随提交报告返回父代理。

## 已知边界

不扩大本票至其他路径策略或调度重构。外部写入仍不受跨进程事务保护；Windows 文件 symlink 的既有 EPERM skip 如实保留，不据此宣称 POSIX 链接验证完成。changes 收尾仍有既有 ConPTY `AttachConsole failed` 非致命日志；同树保护的拒绝日志为测试预期。三个 Electron 场景均有调试器断开提示，全部进程 exit 0。未运行全部 Electron 套件或打包发行检查。

## 独立复核与关闭（2026-12-06）

- Standards 原审查代理确认：原 P3 已解决；`sendSnapshot: QueueEnqueueInput` 由四分支复用，准入、等待与同步占位顺序保持一致。增量六文件新增硬性违反 0、基线 smell 0。
- Spec 原审查代理确认：原 P2 已解决，修复增量无明确规格偏差。直接导入当前源码在临时真实仓库再次验证 `..notes` 与普通文件均能加载，所选 diff／实际 HEAD 仅含 `..notes`，未选普通文件磁盘保留；`..`、`../escape.txt` 仍被拒绝。快照字段与调用位置保持。
- 修复正常 hooks 全通过：core 907 passed + 1 skip，desktop 731 passed + 1 skip，UI 968 passed；类型、lint、ADR、定位检查及 desktop／UI 构建均 exit 0。

两轴均无未解决发现；05 与规格已据此关单。
