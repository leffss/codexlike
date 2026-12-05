export const commitDrafts = new WeakMap<
  object,
  Map<string, { text: string; reviewedVersion: number }>
>();

export function forgetCommitDraft(taskId: string) {
  commitDrafts.get(window.codexlike)?.delete(taskId);
}
