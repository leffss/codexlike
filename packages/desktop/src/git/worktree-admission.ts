import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Desktop-only coordination. Git-dir identifies one worktree, not its common-dir.
 * Prepare identities asynchronously; all final admission decisions are synchronous.
 */
export function createWorktreeAdmission() {
  const identities = new Map<string, string | null>();
  const commits = new Map<string, Promise<void>>();
  let running: () => string[] = () => [];
  const listeners = new Set<() => void>();
  const workspaceKey = (path: string) =>
    process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
  const identity = (workspace: string) =>
    identities.get(workspaceKey(workspace)) ?? null;
  async function prepare(workspace: string) {
    let key: string | null = null;
    try {
      const { stdout } = await exec(
        "git",
        ["-C", workspace, "rev-parse", "--absolute-git-dir"],
        { windowsHide: true }
      );
      const path = await realpath(stdout.trim());
      key = process.platform === "win32" ? path.toLowerCase() : path;
    } catch {
      /* Non-Git workspaces remain executable. */
    }
    identities.set(workspaceKey(workspace), key);
  }
  function blocked(workspace: string): boolean {
    const key = identity(workspace);
    return key !== null && commits.has(key);
  }
  function reason(workspace: string): string | null {
    const key = identity(workspace);
    if (!key) return null;
    if (commits.has(key)) return "同一 Git 工作树正在提交，请等待提交结束";
    if (running().some((path) => identity(path) === key))
      return "同一 Git 工作树有任务正在执行或等待用户回应，请等待任务结束";
    return null;
  }
  async function refresh(workspace: string) {
    await Promise.all([...new Set([workspace, ...running()])].map(prepare));
  }
  return {
    prepare,
    refresh,
    blocked,
    reason,
    setRunningWorkspaces(source: () => string[]) {
      running = source;
    },
    onRelease(listener: () => void) {
      listeners.add(listener);
    },
    async acquireCommit(workspace: string): Promise<() => void> {
      await refresh(workspace);
      // Executions must prepare before occupying their slot, so a newly active
      // task is also represented even if it started while the above awaited Git.
      const error = reason(workspace);
      if (error) throw new Error(error);
      const key = identity(workspace);
      if (!key) throw new Error("工作区不是 Git 工作树");
      let release!: () => void;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      commits.set(key, done);
      return () => {
        if (commits.get(key) !== done) return;
        commits.delete(key);
        release();
        for (const listener of listeners) listener();
      };
    },
    async wait(workspace: string, signal: AbortSignal): Promise<void> {
      for (;;) {
        signal.throwIfAborted();
        const key = identity(workspace);
        const owner = key ? commits.get(key) : undefined;
        if (!owner) return;
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          void owner.then(() => {
            signal.removeEventListener("abort", abort);
            resolve();
          });
        });
      }
    },
  };
}
export type WorktreeAdmission = ReturnType<typeof createWorktreeAdmission>;
