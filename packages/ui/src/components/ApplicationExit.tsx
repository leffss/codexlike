import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { ExitState } from "@codexlike/desktop/ipc";
import type { WorkspaceState } from "../lib/workspace-state";
import { ApplicationExitBlocked } from "../lib/application-exit-state";

/** 独立于工作台/搜索/设置页；冻结编辑后复用票03唯一保存屏障。 */
export function ApplicationExit(props: {
  state: WorkspaceState;
  children: ReactNode;
}) {
  const [exit, setExit] = useState<ExitState>({ id: "", phase: "idle" });
  const flushing = useRef(new Set<string>());
  useEffect(() => {
    const api = window.codexlike.application;
    let alive = true;
    let observed = false;
    function receive(state: ExitState) {
      if (!alive) return;
      flushSync(() => setExit(state));
      if (state.phase !== "flushing" || flushing.current.has(state.id)) return;
      flushing.current.add(state.id);
      void props.state.flush().then(
        () => api.flushed(state.id),
        (error: unknown) =>
          api.flushed(
            state.id,
            error instanceof Error ? error.message : String(error)
          )
      );
    }
    const unsubscribe = api.onExitState((state) => {
      observed = true;
      receive(state);
    });
    void api.exitState().then((state) => {
      if (!observed) receive(state);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [props.state]);
  const blocked = !["idle", "error"].includes(exit.phase);
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col" inert={blocked}>
        <ApplicationExitBlocked value={blocked}>
          {props.children}
        </ApplicationExitBlocked>
      </div>
      {blocked && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay">
          <section
            role="dialog"
            aria-modal="true"
            aria-label="退出应用"
            // 模态卡统一语汇（ADR 0028）：白卡 12px 圆角 + shadow-modal 档，无边框
            className="max-w-md rounded-xl bg-surface p-6 text-fg shadow-modal"
          >
            {exit.phase === "confirming" ? (
              <>
                <h2 className="mb-3 font-semibold">仍有未完成执行或等待回应</h2>
                <p
                  className={
                    exit.terminalSessions ? "mb-2 text-sm" : "mb-5 text-sm"
                  }
                >
                  退出将中断所有任务及子代理。已保存的历史和草稿会保留，重启不会自动继续执行。
                </p>
                {/* 终端会话硬边（ADR 0033 票07）：数据面来自 ExitState.terminalSessions
                    （主进程 request 时刻快照），>0 才渲染提示行 */}
                {exit.terminalSessions ? (
                  <p
                    data-testid="exit-terminal-note"
                    className="mb-5 text-sm text-fg-muted"
                  >
                    {exit.terminalSessions} 个终端会话将关闭。
                  </p>
                ) : null}
                <div className="flex justify-end gap-3">
                  <button
                    data-testid="exit-cancel"
                    autoFocus
                    className="rounded border border-line px-3 py-2"
                    onClick={() =>
                      void window.codexlike.application.answerExit(
                        exit.id,
                        false
                      )
                    }
                  >
                    取消退出
                  </button>
                  <button
                    data-testid="exit-confirm"
                    className="rounded bg-accent px-3 py-2 text-on-accent"
                    onClick={() =>
                      void window.codexlike.application.answerExit(
                        exit.id,
                        true
                      )
                    }
                  >
                    中断并退出
                  </button>
                </div>
              </>
            ) : (
              <p data-testid="exit-progress">
                {exit.phase === "flushing"
                  ? "正在保存工作现场…"
                  : "正在停止执行并退出…"}
              </p>
            )}
          </section>
        </div>
      )}
      {exit.phase === "error" && (
        <div
          role="alert"
          data-testid="exit-error"
          // 浮出提示同走模态档（原型 variant-d 将 exit-error 归入模态卡规则）
          className="fixed bottom-4 left-4 z-50 rounded-xl bg-surface p-4 text-fg shadow-modal"
        >
          {exit.error}
        </div>
      )}
    </>
  );
}
