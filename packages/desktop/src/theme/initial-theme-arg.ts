import type { ThemeName } from "./theme-settings-store";

/**
 * 主进程 → 预加载脚本的同步首帧主题透传（ADR 0046）：
 * 通过 BrowserWindow `webPreferences.additionalArguments` 传入，不修改入口文档 URL，
 * 避免破坏 `window/navigation-policy.ts` 的 `isEntry()` 判定。
 */
export const INITIAL_THEME_ARG_PREFIX = "--codexlike-initial-theme=";

export function formatInitialThemeArg(theme: ThemeName | null): string | null {
  return theme === "light" || theme === "dark"
    ? `${INITIAL_THEME_ARG_PREFIX}${theme}`
    : null;
}

export function parseInitialThemeArg(
  argv: readonly string[]
): ThemeName | null {
  for (let i = argv.length - 1; i >= 0; i -= 1) {
    const arg = argv[i];
    if (arg === undefined || !arg.startsWith(INITIAL_THEME_ARG_PREFIX))
      continue;
    const value = arg.slice(INITIAL_THEME_ARG_PREFIX.length);
    if (value === "light" || value === "dark") return value;
  }
  return null;
}
