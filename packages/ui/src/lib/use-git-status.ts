import { useCallback, useEffect, useRef, useState } from "react";
import type { GitFileChange, GitStatus } from "@codexlike/agent-core";

const EMPTY_FILES: readonly GitFileChange[] = [];

function sameStatus(previous: GitStatus | null, next: GitStatus): boolean {
  return (
    previous !== null &&
    previous.isGitRepo === next.isGitRepo &&
    previous.branch === next.branch &&
    previous.repositoryState === next.repositoryState &&
    previous.blockedReason === next.blockedReason &&
    previous.checkToken === next.checkToken &&
    previous.files.length === next.files.length &&
    next.files.every((file, index) => {
      const earlier = previous.files[index];
      return (
        file.path === earlier?.path &&
        file.kind === earlier.kind &&
        file.oldPath === earlier.oldPath &&
        file.fingerprint === earlier.fingerprint &&
        file.blockedReason === earlier.blockedReason
      );
    })
  );
}

/** git 状态读取 hook（无任务恒 null；revision 递增触发重读） */
export function useGitStatus(
  taskId: string | null,
  revision: number
): {
  status: GitStatus | null;
  files: readonly GitFileChange[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
  version: number;
} {
  const [result, setResult] = useState<{
    taskId: string | null;
    status: GitStatus | null;
    loading: boolean;
    error: string | null;
    version: number;
  }>({
    taskId,
    status: null,
    loading: taskId !== null,
    error: null,
    version: 0,
  });
  const request = useRef(0);
  const pending = useRef(false);
  const currentTask = useRef<string | null | undefined>(taskId);

  useEffect(() => {
    currentTask.current = taskId;
    return () => {
      currentTask.current = undefined;
      request.current += 1;
      pending.current = false;
    };
  }, [taskId]);

  const readStatus = useCallback(
    (quiet: boolean) => {
      // 旧任务迟到的提交回调也不能重启一轮过期刷新。
      if (currentTask.current !== taskId || (quiet && pending.current)) return;
      const generation = ++request.current;
      if (!quiet)
        setResult((previous) => ({
          taskId,
          status: previous.taskId === taskId ? previous.status : null,
          loading: taskId !== null,
          error: null,
          version: previous.version,
        }));
      if (taskId === null) return;
      pending.current = true;
      window.codexlike.git
        .status(taskId)
        .then((status) => {
          if (request.current !== generation) return;
          pending.current = false;
          setResult((previous) => {
            if (
              quiet &&
              previous.error === null &&
              sameStatus(previous.status, status)
            )
              return previous;
            return {
              taskId,
              status,
              loading: false,
              error: null,
              version: previous.version + 1,
            };
          });
        })
        .catch((err: unknown) => {
          if (request.current !== generation) return;
          pending.current = false;
          if (quiet) return;
          setResult((previous) => ({
            ...previous,
            taskId,
            status: null,
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          }));
        });
    },
    [taskId]
  );

  const refresh = useCallback(() => readStatus(false), [readStatus]);

  useEffect(() => {
    refresh();
    return () => {
      request.current += 1;
      pending.current = false;
    };
  }, [refresh, revision]);

  // 本地编辑和用户终端不会产生任务事件。窗口可见时安静重读文件清单，
  // 清单不变时保留当前 diff 版本，显式刷新仍重读同路径内容。
  useEffect(() => {
    if (taskId === null) return;
    const refreshVisible = () => {
      if (document.visibilityState === "visible") readStatus(true);
    };
    const timer = window.setInterval(refreshVisible, 5_000);
    document.addEventListener("visibilitychange", refreshVisible);
    window.addEventListener("focus", refreshVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshVisible);
      window.removeEventListener("focus", refreshVisible);
    };
  }, [taskId, readStatus]);

  const current = result.taskId === taskId;
  const status = current ? result.status : null;
  return {
    status,
    files: status?.isGitRepo === true ? status.files : EMPTY_FILES,
    loading: current ? result.loading : taskId !== null,
    error: current ? result.error : null,
    version: result.version,
    refresh,
  };
}
