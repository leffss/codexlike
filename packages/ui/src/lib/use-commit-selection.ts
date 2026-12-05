import { useReducer } from "react";
import type { GitStatus } from "@codexlike/agent-core";

type Selection = {
  paths: string[];
  status: GitStatus | null;
  version: number;
  notice: string | null;
};
// Renderer lifetime only: survives panel/settings unmount, never written to storage.
const sessions = new WeakMap<object, Map<string, Selection>>();
export function forgetCommitSelection(taskId: string) {
  sessions.get(window.codexlike)?.delete(taskId);
}

export function useCommitSelection(
  taskId: string | null,
  status: GitStatus | null,
  loading: boolean
) {
  const [, render] = useReducer((value: number) => value + 1, 0);
  const bridge = typeof window === "undefined" ? undefined : window.codexlike;
  let tasks = bridge ? sessions.get(bridge) : undefined;
  if (!tasks) {
    tasks = new Map();
    if (bridge) sessions.set(bridge, tasks);
  }
  let selection = taskId ? tasks.get(taskId) : undefined;
  if (!selection) {
    selection = { paths: [], status: null, version: 0, notice: null };
    if (taskId) tasks.set(taskId, selection);
  }
  if (status && !loading && selection.status !== status) {
    const previous = selection.status;
    const repositoryChanged =
      previous !== null &&
      (previous.repositoryState !== status.repositoryState ||
        previous.branch !== status.branch ||
        previous.isGitRepo !== status.isGitRepo);
    const invalid = repositoryChanged
      ? selection.paths
      : selection.paths.filter((path) => {
          const next = status.files.find((file) => file.path === path);
          const old = previous?.files.find((file) => file.path === path);
          return (
            !next ||
            next.fingerprint !== old?.fingerprint ||
            next.kind !== old?.kind ||
            next.oldPath !== old?.oldPath ||
            Boolean(next.blockedReason)
          );
        });
    if (invalid.length) {
      selection.paths = selection.paths.filter(
        (path) => !invalid.includes(path)
      );
      selection.version += 1;
      selection.notice = repositoryChanged
        ? "仓库状态已变化，已清空选择，请重新检查"
        : `文件已变化，已取消勾选：${invalid.join("、")}`;
    }
    selection.status = status;
  }
  const current = selection;
  function change(paths: string[], notice: string | null = null) {
    current.paths = paths;
    current.version += 1;
    current.notice = notice;
    render();
  }
  return {
    paths: current.paths,
    checkToken:
      !loading && status === current.status ? (status?.checkToken ?? "") : "",
    version: current.version,
    notice: current.notice,
    toggle(path: string, checked: boolean) {
      change(
        checked
          ? [...current.paths, path]
          : current.paths.filter((item) => item !== path)
      );
    },
    selectAll() {
      change(
        current.paths.length
          ? []
          : (status?.files ?? [])
              .filter((file) => !file.blockedReason)
              .map((file) => file.path)
      );
    },
    invalidate(paths?: string[]) {
      change(
        paths ? current.paths.filter((path) => !paths.includes(path)) : [],
        "检查状态已变化，请重新检查选择"
      );
    },
    clear() {
      change([]);
    },
  };
}
