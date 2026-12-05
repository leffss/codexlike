import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
  openSync,
  closeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { simpleGit } from "simple-git";
import type { GitFileChange, GitStatus, GitCommitResult } from "./git-service";
import { resolveInWorkspace } from "../tools/workspace";

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
function indexHash(path: string): string {
  return existsSync(path) ? hash(readFileSync(path)) : "absent";
}
export function fingerprint(workspace: string, file: GitFileChange): string {
  if (file.blockedReason) return hash(JSON.stringify(file));
  resolveInWorkspace(workspace, file.path);
  const path = resolve(workspace, file.path);
  try {
    const stat = lstatSync(path);
    return hash(
      Buffer.concat([
        Buffer.from(`${file.kind}:${file.oldPath ?? ""}:${stat.mode}:`),
        stat.isSymbolicLink()
          ? Buffer.from(readlinkSync(path))
          : stat.isFile()
            ? readFileSync(path)
            : Buffer.from("directory"),
      ])
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return hash(`missing:${file.kind}:${file.oldPath ?? ""}`);
    throw error;
  }
}
export async function checkedState(
  workspace: string
): Promise<Partial<GitStatus>> {
  const git = simpleGit(workspace);
  const index = resolve(
    workspace,
    (await git.raw(["rev-parse", "--git-path", "index"])).trim()
  );
  const head = await git
    .raw(["rev-parse", "--verify", "HEAD"])
    .catch(() => "unborn");
  const branch = await git
    .raw(["symbolic-ref", "-q", "HEAD"])
    .catch(() => "detached");
  let blockedReason: string | undefined;
  for (const name of [
    "MERGE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "CHERRY_PICK_HEAD",
  ]) {
    if (
      existsSync(
        resolve(
          workspace,
          (await git.raw(["rev-parse", "--git-path", name])).trim()
        )
      )
    )
      blockedReason =
        "正在进行 merge、rebase 或 cherry-pick，请使用外部 Git 工具处理";
  }
  if ((await git.raw(["ls-files", "-u"])).trim())
    blockedReason = "存在未解决冲突，请使用外部 Git 工具处理";
  return {
    checkToken: randomUUID(),
    repositoryState: hash(`${head}:${branch}:${indexHash(index)}`),
    ...(blockedReason ? { blockedReason } : {}),
  };
}

const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;

/** A private candidate index keeps unrelated staging out of hooks and the commit.
 * The final commit-msg gate rejects hooks changing the inspected candidate.
 * Only our own files/locks are cleaned; hook worktree writes are never rolled back. */
export async function commitSelection(
  workspace: string,
  message: string,
  paths: string[],
  checked: GitStatus,
  status: () => Promise<GitStatus>
): Promise<GitCommitResult> {
  if (!message.trim()) throw new Error("提交消息不能为空");
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.some((p) => typeof p !== "string" || !p || p.includes("\0")) ||
    new Set(paths).size !== paths.length
  )
    throw new Error("必须明确选择文件");
  const current = await status();
  if (!current.isGitRepo) throw new Error("当前工作区不是 git 仓库");
  if (current.blockedReason)
    return {
      committed: false,
      commitHash: null,
      reason: current.blockedReason,
    };
  if (
    !checked.repositoryState ||
    checked.repositoryState !== current.repositoryState
  )
    return {
      committed: false,
      commitHash: null,
      reason: "分支、HEAD 或暂存区已变化，请重新检查",
      invalidation: "repository",
    };
  for (const path of paths) {
    resolveInWorkspace(workspace, path);
    if (!checked.files.some((file) => file.path === path))
      throw new Error("文件不在已检查范围内");
  }
  const missing = paths.filter(
    (path) => !current.files.some((file) => file.path === path)
  );
  if (missing.length)
    return {
      committed: false,
      commitHash: null,
      reason: "已选文件已消失，请重新检查",
      invalidation: "files",
      invalidPaths: missing,
    };
  const selected = paths.map((path) => {
    const file = current.files.find((file) => file.path === path);
    if (!file || file.blockedReason)
      throw new Error(file?.blockedReason ?? "文件不在工作区可提交范围内");
    resolveInWorkspace(workspace, path);
    if (file.oldPath) resolveInWorkspace(workspace, file.oldPath);
    return file;
  });
  const invalidPaths = selected
    .filter(
      (file) =>
        !file.fingerprint ||
        file.fingerprint !==
          checked.files.find((old) => old.path === file.path)?.fingerprint
    )
    .map((file) => file.path);
  if (invalidPaths.length)
    return {
      committed: false,
      commitHash: null,
      reason: "已选文件已变化，请重新检查",
      invalidation: "files",
      invalidPaths,
    };
  const git = simpleGit(workspace);
  const root = (await git.raw(["rev-parse", "--show-toplevel"])).trim();
  const prefix = (await git.raw(["rev-parse", "--show-prefix"])).trim();
  const repoPaths = selected
    .flatMap((file) => [file.path, ...(file.oldPath ? [file.oldPath] : [])])
    .map((path) => `${prefix}${path}`);
  const realIndex = resolve(
    workspace,
    (await git.raw(["rev-parse", "--git-path", "index"])).trim()
  );
  const beforeIndex = indexHash(realIndex);
  const beforeHead = (
    await git.raw(["rev-parse", "--verify", "HEAD"]).catch(() => "")
  ).trim();
  const beforeBranch = (
    await git.raw(["symbolic-ref", "-q", "HEAD"]).catch(() => "")
  ).trim();
  const beforeIndexObject = existsSync(realIndex)
    ? (await git.raw(["hash-object", "--no-filters", realIndex])).trim()
    : "absent";
  const temp = mkdtempSync(join(tmpdir(), "codexlike-commit-"));
  const candidate = join(temp, "index");
  const preparationHooks = join(temp, "preparation-hooks");
  mkdirSync(preparationHooks);
  // Preparing our private index is not a user commit: do not run additional
  // post-index-change hooks for these internal copies. The commit delegates all
  // normal hooks below; no repository/user configuration is changed.
  const prepare = [
    "-c",
    `core.hooksPath=${preparationHooks.replace(/\\/g, "/")}`,
  ];
  const pathFile = join(temp, "paths");
  writeFileSync(pathFile, `${repoPaths.join("\0")}\0`);
  const isolated = simpleGit({
    baseDir: root,
    allowEnvironment: ["GIT_INDEX_FILE", "GIT_LITERAL_PATHSPECS"],
    unsafe: { allowUnsafeHooksPath: true },
  })
    .env("GIT_INDEX_FILE", candidate)
    .env("GIT_LITERAL_PATHSPECS", "1");
  let committedHash: string | null = null;
  let warning: string | undefined;
  let result: GitCommitResult | undefined;
  try {
    await isolated.raw([
      ...prepare,
      ...(beforeHead ? ["read-tree", beforeHead] : ["read-tree", "--empty"]),
    ]);
    await isolated.raw([
      ...prepare,
      "add",
      "-A",
      `--pathspec-from-file=${pathFile}`,
      "--pathspec-file-nul",
    ]);
    const tree = (await isolated.raw([...prepare, "write-tree"])).trim();
    const hooks = join(temp, "hooks");
    mkdirSync(hooks);
    const configured = (
      await git.raw(["config", "--path", "core.hooksPath"]).catch(() => "")
    ).trim();
    const original = configured
      ? isAbsolute(configured)
        ? configured
        : resolve(root, configured)
      : resolve(
          workspace,
          (await git.raw(["rev-parse", "--git-path", "hooks"])).trim()
        );
    for (const name of [
      "pre-commit",
      "prepare-commit-msg",
      "commit-msg",
      "post-commit",
      "post-rewrite",
      "reference-transaction",
      "post-index-change",
    ]) {
      const hook = join(original, name).replace(/\\/g, "/");
      const checkTree = `actual=$(git -c core.hooksPath=${quote(preparationHooks.replace(/\\/g, "/"))} write-tree) || exit $?\nif test "$actual" != ${quote(tree)}; then\n echo 'Git hook changed inspected commit contents; please review again' >&2\n exit 1\nfi\n`;
      const checkRepository = `current_head=$(git rev-parse --verify HEAD 2>/dev/null || :)\ncurrent_branch=$(git symbolic-ref -q HEAD || :)\ncurrent_index=absent\nif test -f ${quote(realIndex.replace(/\\/g, "/"))}; then current_index=$(git hash-object --no-filters ${quote(realIndex.replace(/\\/g, "/"))}) || exit $?; fi\nif test "$current_head" != ${quote(beforeHead)} || test "$current_branch" != ${quote(beforeBranch)} || test "$current_index" != ${quote(beforeIndexObject)}; then echo 'Git repository changed during hooks; please review again' >&2; exit 1; fi\n`;
      const prepareConfig = `-c core.hooksPath=${quote(preparationHooks.replace(/\\/g, "/"))}`;
      writeFileSync(
        join(hooks, name),
        `#!/bin/sh\nif test -x ${quote(hook)}; then\n  ${quote(hook)} "$@"\n  result=$?\n  if test "$result" != 0; then echo "Git hook failed: ${name}" >&2; exit "$result"; fi\nfi\n${name === "commit-msg" ? `${checkRepository}${checkTree}git ${prepareConfig} read-tree ${beforeHead ? quote(beforeHead) : "--empty"} || exit $?\ngit ${prepareConfig} add -A --pathspec-from-file=${quote(pathFile.replace(/\\/g, "/"))} --pathspec-file-nul || exit $?\n${checkTree}` : name === "reference-transaction" ? `if test "$1" = prepared; then\n${checkRepository}${checkTree}fi\n` : ""}`,
        { mode: 0o755 }
      );
    }
    let failure: unknown;
    try {
      await isolated.raw([
        "-c",
        `core.hooksPath=${hooks.replace(/\\/g, "/")}`,
        "commit",
        "-m",
        message,
      ]);
    } catch (error) {
      failure = error;
    }
    const after = (
      await git.raw(["rev-parse", "--verify", "HEAD"]).catch(() => "")
    ).trim();
    if (!after || after === beforeHead) {
      if (failure) throw failure;
      result = {
        committed: false,
        commitHash: null,
        reason: "没有可提交的变更",
      };
      return result;
    }
    committedHash = after;
    if (failure) warning = `提交已创建，但后续处理失败：${String(failure)}`;
    const actualTree = (await git.raw(["rev-parse", `${after}^{tree}`])).trim();
    if (actualTree !== tree)
      warning =
        "HEAD 已变化，实际提交内容与检查候选不同，请检查仓库，不要重复提交";
    // Git's lock protocol protects the real index while a copy updates selected paths.
    const lock = `${realIndex}.lock`;
    let owned = false;
    try {
      const fd = openSync(lock, "wx");
      closeSync(fd);
      owned = true;
      if (indexHash(realIndex) !== beforeIndex)
        throw new Error("真实暂存区已被外部修改，未覆盖暂存区");
      copyFileSync(existsSync(realIndex) ? realIndex : candidate, lock);
      const sync = simpleGit({
        baseDir: root,
        allowEnvironment: ["GIT_INDEX_FILE", "GIT_LITERAL_PATHSPECS"],
        unsafe: { allowUnsafeHooksPath: true },
      })
        .env("GIT_INDEX_FILE", lock)
        .env("GIT_LITERAL_PATHSPECS", "1");
      await sync.raw([
        ...prepare,
        "reset",
        "-q",
        after,
        `--pathspec-from-file=${pathFile}`,
        "--pathspec-file-nul",
      ]);
      if (indexHash(realIndex) !== beforeIndex)
        throw new Error("真实暂存区已被外部修改，未覆盖暂存区");
      renameSync(lock, realIndex);
      owned = false;
    } catch (error) {
      warning = `提交已创建，暂存区同步未完成：${String(error)}`;
    } finally {
      if (owned) rmSync(lock, { force: true });
    }
    result = {
      committed: true,
      commitHash: committedHash,
      ...(warning ? { warning } : {}),
    };
    return result;
  } catch (error) {
    if (committedHash) {
      result = {
        committed: true,
        commitHash: committedHash,
        warning: `提交已创建，但后续处理失败：${String(error)}`,
      };
      return result;
    }
    throw error;
  } finally {
    try {
      rmSync(temp, { recursive: true, force: true });
    } catch (error) {
      // Cleanup can fail on Windows after HEAD has already advanced. Preserve
      // the successful result and hash so callers never offer a blind retry.
      // If the operation threw, retain that original failure as well.
      if (result)
        result.warning = [
          result.warning,
          `${result.committed ? "提交已创建，" : ""}临时状态清理未完成：${String(error)}`,
        ]
          .filter(Boolean)
          .join("；");
    }
  }
}
