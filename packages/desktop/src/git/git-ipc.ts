import { createHmac, randomBytes } from "node:crypto";
import {
  taskBranchName,
  createLanguageModelFromProfile,
  generateCommitMessage,
  settleTaskUsage,
  createGitService,
  type TaskManager,
  type TaskRecord,
  type GitStatus,
} from "@codexlike/agent-core/node";

import { ipcMain, type IpcMainInvokeEvent } from "electron";

import type { ProfileStore } from "../profiles/profile-store";
import { IPC } from "../shared/ipc";
import type { WorktreeAdmission } from "./worktree-admission";

/**
 * 改动面板 + git 集成的 IPC 指令（工单 05）。
 * git 逻辑在 agent-core 的 git 服务（真实 git repo 测试覆盖），
 * 这里只做：任务 → 工作区的接线、输入校验、错误中文化。
 */
export function registerGitHandlers(options: {
  manager: TaskManager;
  profiles: ProfileStore;
  admission?: WorktreeAdmission;
}): void {
  const { manager, profiles } = options;
  // Self-contained authenticated baseline: polling never evicts a live selection,
  // and the host retains no history of full repository snapshots.
  const signingKey = randomBytes(32);
  const epochs = new Map<string, number>();
  function sign(payload: string): string {
    return createHmac("sha256", signingKey).update(payload).digest("base64url");
  }
  function issueCheck(
    taskId: string,
    workspacePath: string,
    status: GitStatus
  ): string {
    const { checkToken: _unused, ...baseline } = status;
    const payload = Buffer.from(
      JSON.stringify({
        taskId,
        workspacePath,
        epoch: epochs.get(taskId) ?? 0,
        status: baseline,
      })
    ).toString("base64url");
    return `${payload}.${sign(payload)}`;
  }
  function readCheck(
    token: unknown,
    taskId: string,
    workspacePath: string
  ): { status: GitStatus } | undefined {
    if (typeof token !== "string") return undefined;
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra || sign(payload) !== signature)
      return undefined;
    try {
      const checked = JSON.parse(
        Buffer.from(payload, "base64url").toString("utf8")
      ) as {
        taskId: string;
        workspacePath: string;
        epoch: number;
        status: GitStatus;
      };
      return checked.taskId === taskId &&
        checked.workspacePath === workspacePath &&
        checked.epoch === (epochs.get(taskId) ?? 0)
        ? checked
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** IPC 边界不信任渲染进程：taskId 必须对应存在的任务 */
  function findTask(taskId: unknown): TaskRecord {
    if (typeof taskId !== "string") {
      throw new Error("git：taskId 必须是字符串");
    }
    const records = manager.list();
    for (const id of epochs.keys())
      if (!records.some((task) => task.id === id)) epochs.delete(id);
    const record = records.find(
      (candidate: TaskRecord) => candidate.id === taskId
    );
    if (record === undefined) {
      throw new Error("任务不存在或已损坏");
    }
    return record;
  }

  ipcMain.handle(
    IPC.git.status,
    async (_e: IpcMainInvokeEvent, taskId: unknown) => {
      const record = findTask(taskId);
      try {
        const status = await createGitService(record.workspacePath).status();
        await options.admission?.refresh(record.workspacePath);
        if (status.checkToken)
          status.checkToken = issueCheck(
            record.id,
            record.workspacePath,
            status
          );
        return {
          ...status,
          blockedReason:
            status.blockedReason ??
            options.admission?.reason(record.workspacePath) ??
            undefined,
        };
      } catch (error) {
        throw new Error(
          `读取 git 状态失败：${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
    }
  );

  ipcMain.handle(
    IPC.git.diff,
    async (
      _e: IpcMainInvokeEvent,
      taskId: unknown,
      path: unknown,
      oldPath: unknown
    ) => {
      const record = findTask(taskId);
      if (typeof path !== "string" || path === "") {
        throw new Error("git diff：文件路径不合法");
      }
      if (oldPath !== undefined && typeof oldPath !== "string") {
        throw new Error("git diff：原路径不合法");
      }
      try {
        return await createGitService(record.workspacePath).diffFile(
          path,
          oldPath
        );
      } catch (error) {
        throw new Error(
          `读取文件改动失败：${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
    }
  );

  ipcMain.handle(
    IPC.git.createBranch,
    async (_e: IpcMainInvokeEvent, taskId: unknown) => {
      const record = findTask(taskId);
      // 分支名由任务名生成（类型/<slug>，中文剥除+长度上限，sanitize 在 agent-core 纯函数）
      try {
        return await createGitService(record.workspacePath).createTaskBranch(
          taskBranchName(record.title)
        );
      } catch (error) {
        throw new Error(
          `创建分支失败：${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
    }
  );

  ipcMain.handle(
    IPC.git.commitMessage,
    async (
      _e: IpcMainInvokeEvent,
      taskId: unknown,
      profileId: unknown,
      paths: unknown,
      checkToken: unknown
    ) => {
      const record = findTask(taskId);
      if (
        !Array.isArray(paths) ||
        !paths.length ||
        paths.some((path) => typeof path !== "string")
      )
        throw new Error("必须明确选择文件");
      const checked = readCheck(checkToken, record.id, record.workspacePath);
      if (!checked) throw new Error("检查状态已过期，请刷新后重新选择");
      const git = createGitService(record.workspacePath);
      const selectedDiff = await git.selectedDiff(paths, checked.status);
      if (typeof profileId !== "string" || !profileId)
        throw new Error("生成提交消息需要先选择模型（Provider Profile）");
      const profile = (await profiles.list()).find(
        (item) => item.id === profileId
      );
      if (!profile)
        throw new Error("所选 Provider Profile 不存在，请重新选择模型");
      const { message } = await generateCommitMessage({
        model: createLanguageModelFromProfile(profile),
        selectedDiff,
        onUsage: (usage) =>
          void settleTaskUsage(
            usage,
            (delta) => manager.addUsage(record.id, delta),
            "main"
          ),
      });
      // A model request may outlive edits on disk. Keep usage, reject its stale draft.
      await git.selectedDiff(paths, checked.status);
      return message;
    }
  );

  ipcMain.handle(
    IPC.git.commit,
    async (
      _e: IpcMainInvokeEvent,
      taskId: unknown,
      message: unknown,
      paths: unknown,
      checkToken: unknown
    ) => {
      const record = findTask(taskId);
      if (typeof message !== "string" || message.trim() === "") {
        throw new Error("提交消息不能为空");
      }
      if (
        !Array.isArray(paths) ||
        !paths.length ||
        paths.some((path) => typeof path !== "string")
      )
        throw new Error("必须明确选择文件");
      const checked = readCheck(checkToken, record.id, record.workspacePath);
      if (!checked) throw new Error("检查状态已过期，请刷新后重新选择");
      const release = await options.admission?.acquireCommit(
        record.workspacePath
      );
      try {
        const result = await createGitService(
          record.workspacePath
        ).commitSelected(message, paths, checked.status);
        if (result.committed)
          epochs.set(record.id, (epochs.get(record.id) ?? 0) + 1);
        return result;
      } catch (error) {
        const current = await createGitService(record.workspacePath)
          .status()
          .catch(() => null);
        const reason = `提交失败：${error instanceof Error ? error.message : String(error)}`;
        if (
          current &&
          current.repositoryState !== checked.status.repositoryState
        )
          return {
            committed: false,
            commitHash: null,
            reason,
            invalidation: "repository",
          };
        const invalidPaths = current
          ? paths.filter(
              (path) =>
                current.files.find((file) => file.path === path)
                  ?.fingerprint !==
                checked.status.files.find((file) => file.path === path)
                  ?.fingerprint
            )
          : [];
        if (invalidPaths.length)
          return {
            committed: false,
            commitHash: null,
            reason,
            invalidation: "files",
            invalidPaths,
          };
        throw new Error(
          `提交失败：${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      } finally {
        release?.();
      }
    }
  );
}
