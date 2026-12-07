/**
 * 主窗口显窗与延迟最大化恢复器（ADR 0025 / ADR 0046）：
 * 由「开机启动」（--hidden）托盘装配前的第二实例唤出路径与 `createTrayResidency`
 * 共享同一实例——Electron 的 `maximize()` 会强制显示窗口，驻留期间不能恢复，
 * 因此在首次从隐藏态显窗时补最大化一次，消费后无论由谁再次显窗都不重复最大化。
 */

export interface WindowRevealerTarget {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
  restore(): void;
  maximize(): void;
  show(): void;
  focus(): void;
}

export interface WindowRevealer {
  /** 恢复（如最小化）、显示并聚焦主窗口；首次隐藏态显窗按需补全最大化 */
  show(): void;
}

export function createWindowRevealer(options: {
  window: WindowRevealerTarget;
  pendingMaximize?: boolean;
}): WindowRevealer {
  const { window: win } = options;
  let pendingMaximize = options.pendingMaximize === true;

  return {
    show() {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      if (pendingMaximize && !win.isVisible()) {
        // maximize() 自带显示（不聚焦），一步完成补恢复后聚焦
        pendingMaximize = false;
        win.maximize();
        win.focus();
        return;
      }
      pendingMaximize = false;
      win.show();
      win.focus();
    },
  };
}
