import type { GitChangeKind } from "@codexlike/agent-core";

export const CHANGE_KIND_LABELS: Record<GitChangeKind, string> = {
  added: "新增",
  modified: "修改",
  deleted: "删除",
  renamed: "重命名",
};

/** D 语言：状态徽章去描边，语义靠淡底 + 前景色（增绿/改蓝/删红/重命名紫） */
export const CHANGE_KIND_CLASSES: Record<GitChangeKind, string> = {
  added: "bg-ok-bg text-ok-fg",
  modified: "bg-info-bg text-info-fg",
  deleted: "bg-danger-bg text-danger-fg",
  renamed: "bg-worktree-bg text-worktree-fg",
};
