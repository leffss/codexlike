import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

/**
 * 永久删除任务的确认对话框（ADR 0040）。删除只清应用内记录，磁盘上的工作区
 * 与 Worktree 保留；运行中 / 等待回应的任务由宿主拒绝，这里如实展示错误，
 * 不做「确认后自动中止」的隐式动作。
 */
export function TaskDeletionDialog(props: {
  taskId: string;
  taskTitle: string;
  onClose: () => void;
  /** 宿主确认删除成功后回调（刷新列表与回落），完成后再关闭对话框 */
  onDeleted: (taskId: string) => Promise<void>;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement;
    // 不可逆操作默认焦点落在「取消」，回车不会顺手删除。
    cancelRef.current?.focus({ preventScroll: true });
    return () => {
      // 只归还仍属于本对话框的焦点；不能覆盖关闭操作已交给其他界面的焦点。
      const active = document.activeElement;
      if (
        previous instanceof HTMLElement &&
        previous.isConnected &&
        (active === document.body ||
          (active !== null && dialog?.contains(active)))
      )
        previous.focus({ preventScroll: true });
    };
  }, []);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const removed = await window.codexlike.tasks.remove(props.taskId, true);
      if (removed !== null) await props.onDeleted(removed);
      props.onClose();
    } catch (error) {
      setError(
        `删除失败：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) props.onClose();
    } else if (event.key === "Tab") {
      event.preventDefault();
      const first = cancelRef.current;
      const last = confirmRef.current;
      const next = event.shiftKey
        ? document.activeElement === first
          ? last
          : first
        : document.activeElement === last
          ? first
          : last;
      next?.focus({ preventScroll: true });
    }
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onKeyDown={onKeyDown}
      data-testid="task-deletion-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay"
    >
      {/* 模态卡统一语汇（ADR 0028）：白卡 12px 圆角 + shadow-modal 档，无边框 */}
      <div className="w-[28rem] rounded-xl bg-surface p-5 shadow-modal">
        <h3 id={titleId} className="text-base font-medium text-fg">
          永久删除「{props.taskTitle}」？
        </h3>
        <p className="mt-2 text-sm leading-6 text-fg-muted">
          将删除该任务的全部应用内记录：对话、工具调用与结果、交互审批、子代理
          记录、终端会话记录、目标与队列条目。此操作不可撤销，也不提供回收站。
        </p>
        <p className="mt-1 text-sm leading-6 text-fg-muted">
          磁盘上的工作区目录、Worktree 与截图文件均保留，不随删除清理。
        </p>
        <p className="mt-1 text-xs leading-5 text-fg-subtle">
          如果任务正在执行或等待回应，请先停止再删除。
        </p>
        {error && (
          <p
            role="alert"
            data-testid="task-deletion-error"
            className="mt-3 text-sm text-danger-fg"
          >
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            ref={cancelRef}
            data-testid="task-deletion-cancel"
            disabled={busy}
            className="rounded border border-line px-3 py-1.5 text-sm text-fg-muted hover:border-fg-muted disabled:opacity-50"
            onClick={props.onClose}
          >
            取消
          </button>
          <button
            type="button"
            ref={confirmRef}
            data-testid="task-deletion-confirm"
            disabled={busy}
            className="rounded bg-danger-solid px-3 py-1.5 text-sm text-on-accent hover:bg-danger-solid-hover disabled:opacity-50"
            onClick={() => void confirm()}
          >
            {busy ? "删除中…" : "永久删除"}
          </button>
        </div>
      </div>
    </div>
  );
}
