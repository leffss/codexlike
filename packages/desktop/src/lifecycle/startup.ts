/**
 * 主进程启动状态协调器（ADR 0046，GLOSSARY「启动加载页」）：
 * 管理单一启动状态机：`booting`（服务装配与 IPC 注册进行中）→ `ready`
 * （全部业务 IPC 与运行时已就绪）或 `failed`（核心初始化致命失败）。
 * 终态不可逆；渲染层经先订阅后查询握手拿到一致终态，消除建窗提前后的竞态。
 */

export type StartupState =
  | { phase: "booting" }
  | { phase: "ready" }
  | { phase: "failed"; error: string };

export interface StartupCoordinator {
  /** 当前启动状态快照 */
  state(): StartupState;
  /** 切至 ready 终态；仅 booting 态生效并返回 true */
  markReady(): boolean;
  /** 切至 failed 终态并附可读错误原因；仅 booting 态生效并返回 true */
  markFailed(error: unknown): boolean;
  /** 订阅后续状态变化；返回取消订阅函数 */
  subscribe(listener: (state: StartupState) => void): () => void;
}

const FALLBACK_STARTUP_ERROR = "应用启动初始化失败";

function formatStartupError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message || error.name
      : typeof error === "string"
        ? error
        : error == null
          ? ""
          : String(error);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : FALLBACK_STARTUP_ERROR;
}

export function createStartupCoordinator(): StartupCoordinator {
  let current: StartupState = { phase: "booting" };
  const listeners = new Set<(state: StartupState) => void>();

  function snapshot(): StartupState {
    return { ...current };
  }

  function transition(next: StartupState): boolean {
    if (current.phase !== "booting") return false;
    current = next;
    for (const listener of [...listeners]) {
      listener(snapshot());
    }
    return true;
  }

  return {
    state: snapshot,
    markReady() {
      return transition({ phase: "ready" });
    },
    markFailed(error) {
      return transition({ phase: "failed", error: formatStartupError(error) });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
