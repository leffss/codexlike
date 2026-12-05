import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createGitService } from "../../src/git/git-service";

/** 临时 git repo fixture（工单 AC：`git init` + 制造变更，不 mock git） */
const repos: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "codexlike-git-"));
  repos.push(dir);
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "e2e@codexlike.local");
  git(dir, "config", "user.name", "CodexLike Test");
  writeFileSync(join(dir, "README.md"), "# 初始\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "初始提交");
  return dir;
}

afterAll(() => {
  for (const dir of repos) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("git 服务：status", () => {
  it("干净仓库：isGitRepo true、返回当前分支、无变更文件", async () => {
    const repo = makeRepo();
    const status = await createGitService(repo).status();
    expect(status.isGitRepo).toBe(true);
    expect(status.branch).toBe("main");
    expect(status.files).toEqual([]);
  });

  it("非 git 目录：isGitRepo false 且不抛错", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codexlike-nogit-"));
    repos.push(dir);
    const status = await createGitService(dir).status();
    expect(status.isGitRepo).toBe(false);
    expect(status.branch).toBeNull();
    expect(status.files).toEqual([]);
  });

  it("变更文件按类型标识：新增（untracked/staged）与删除", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "new.txt"), "新文件"); // untracked → 新增
    writeFileSync(join(repo, "gone.txt"), "将删除");
    git(repo, "add", "gone.txt");
    git(repo, "commit", "-m", "补充 gone.txt");
    git(repo, "rm", "--cached", "gone.txt"); // 暂存区删除（文件仍在磁盘）→ 删除
    writeFileSync(join(repo, "staged.txt"), "已暂存新文件");
    git(repo, "add", "staged.txt"); // staged A → 新增（须在上一条 commit 之后）

    const status = await createGitService(repo).status();
    const kinds = Object.fromEntries(status.files.map((f) => [f.path, f.kind]));
    expect(kinds["new.txt"]).toBe("added");
    expect(kinds["staged.txt"]).toBe("added");
    // rm --cached 会产生 D + ?? 双记录：同一路径只显示一条（以第一条为准 → 删除）
    expect(status.files.filter((f) => f.path === "gone.txt")).toHaveLength(1);
    expect(kinds["gone.txt"]).toBe("deleted");
  });

  it("修改与重命名：工作区修改 → modified；git mv → renamed（含 oldPath）", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "README.md"), "# 修改后\n");
    writeFileSync(join(repo, "to-rename.txt"), "内容");
    git(repo, "add", "to-rename.txt");
    git(repo, "commit", "-m", "补充 to-rename");
    git(repo, "mv", "to-rename.txt", "renamed.txt");

    const status = await createGitService(repo).status();
    const readme = status.files.find((f) => f.path === "README.md");
    expect(readme?.kind).toBe("modified");
    const renamed = status.files.find((f) => f.path === "renamed.txt");
    expect(renamed?.kind).toBe("renamed");
    expect(renamed?.oldPath).toBe("to-rename.txt");
  });

  it("工作区是 repo 子目录：只列子目录内的变更，路径相对工作区", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "sub", "inner.txt"), "初始");
    git(repo, "add", "sub");
    git(repo, "commit", "-m", "加 sub");
    writeFileSync(join(repo, "sub", "inner.txt"), "内部变更");
    writeFileSync(join(repo, "outside.txt"), "工作区外变更");

    const status = await createGitService(join(repo, "sub")).status();
    expect(status.branch).toBe("main");
    const paths = status.files.map((f) => f.path);
    expect(paths).toContain("inner.txt"); // 相对工作区（而非 repo 根的 sub/inner.txt）
    expect(paths.some((p) => p.includes("outside.txt"))).toBe(false);
  });
});

describe("git 服务：diffFile（单文件新旧两侧内容）", () => {
  it("修改文件：original 为 HEAD 版本、modified 为工作区版本", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "app.ts"), "const a = 1;\n");
    git(repo, "add", "app.ts");
    git(repo, "commit", "-m", "加 app.ts");
    writeFileSync(join(repo, "app.ts"), "const a = 2;\n");

    const diff = await createGitService(repo).diffFile("app.ts");
    expect(diff.path).toBe("app.ts");
    expect(diff.original).toBe("const a = 1;\n");
    expect(diff.modified).toBe("const a = 2;\n");
  });

  it("新文件（未跟踪）：original 为空串；删除文件：modified 为空串", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "new.txt"), "全新文件");
    writeFileSync(join(repo, "bye.txt"), "将删除");
    git(repo, "add", "bye.txt");
    git(repo, "commit", "-m", "加 bye.txt");
    git(repo, "rm", "-f", "bye.txt");

    const service = createGitService(repo);
    expect((await service.diffFile("new.txt")).original).toBe("");
    expect((await service.diffFile("new.txt")).modified).toBe("全新文件");
    expect((await service.diffFile("bye.txt")).modified).toBe("");
    expect((await service.diffFile("bye.txt")).original).toBe("将删除");
  });

  it("重命名：oldPath 命中 HEAD 中的原文件内容", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "origin.ts"), "export const x = 1;\n");
    git(repo, "add", "origin.ts");
    git(repo, "commit", "-m", "加 origin");
    git(repo, "mv", "origin.ts", "moved.ts");
    writeFileSync(join(repo, "moved.ts"), "export const x = 2;\n");

    const diff = await createGitService(repo).diffFile("moved.ts", "origin.ts");
    expect(diff.original).toBe("export const x = 1;\n");
    expect(diff.modified).toBe("export const x = 2;\n");
  });

  it("路径越界拒绝；非 git 目录调用抛中文错误", async () => {
    const repo = makeRepo();
    const service = createGitService(repo);
    await expect(service.diffFile("../outside.txt")).rejects.toThrow(
      "路径越界"
    );

    const plain = mkdtempSync(join(tmpdir(), "codexlike-nogit2-"));
    repos.push(plain);
    await expect(createGitService(plain).diffFile("a.txt")).rejects.toThrow(
      "当前工作区不是 git 仓库"
    );
  });
});

describe("git 服务：createTaskBranch（类型/<slug> 任务分支）", () => {
  it("创建并切换到新分支，created=true", async () => {
    const repo = makeRepo();
    const service = createGitService(repo);
    const result = await service.createTaskBranch("feature/fix-login");
    expect(result).toEqual({ branch: "feature/fix-login", created: true });
    expect((await service.status()).branch).toBe("feature/fix-login");
  });

  it("分支已存在：切换过去并返回 created=false（可重复点击）", async () => {
    const repo = makeRepo();
    const service = createGitService(repo);
    await service.createTaskBranch("feature/fix-login");
    // 切回 main 制造「分支已存在」场景
    git(repo, "checkout", "main");
    const result = await service.createTaskBranch("feature/fix-login");
    expect(result).toEqual({ branch: "feature/fix-login", created: false });
    expect((await service.status()).branch).toBe("feature/fix-login");
  });

  it("非 git 目录：中文报错不崩溃", async () => {
    const plain = mkdtempSync(join(tmpdir(), "codexlike-nogit3-"));
    repos.push(plain);
    await expect(
      createGitService(plain).createTaskBranch("feature/x")
    ).rejects.toThrow("当前工作区不是 git 仓库");
  });
});

describe("git 服务：明确选择提交", () => {
  it("双点前缀合法文件可检视并单独提交，不影响普通未选文件", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "..notes"), "selected notes\n");
    writeFileSync(join(repo, "ordinary.txt"), "unselected ordinary\n");
    const service = createGitService(repo);
    const checked = await service.status();
    expect(checked.files.map((file) => file.path).sort()).toEqual([
      "..notes",
      "ordinary.txt",
    ]);
    const diff = await service.selectedDiff(["..notes"], checked);
    expect(diff).toContain("selected notes");
    expect(diff).not.toContain("unselected ordinary");
    expect(
      await service.commitSelected("selected notes", ["..notes"], checked)
    ).toMatchObject({ committed: true });
    expect(git(repo, "show", "HEAD:..notes")).toBe("selected notes\n");
    expect(git(repo, "ls-tree", "--name-only", "HEAD", "ordinary.txt")).toBe(
      ""
    );
    expect(readFileSync(join(repo, "ordinary.txt"), "utf8")).toBe(
      "unselected ordinary\n"
    );
    expect((await service.status()).files.map((file) => file.path)).toEqual([
      "ordinary.txt",
    ]);
  });
  it.each(["merge", "rebase", "cherry-pick"])(
    "真实 %s 冲突阻止普通提交但保留 diff，外部中止后恢复所选提交",
    async (operation) => {
      const repo = makeRepo();
      git(repo, "switch", "-c", "feature");
      writeFileSync(join(repo, "README.md"), "feature version\n");
      git(repo, "commit", "-am", "feature");
      git(repo, "switch", "main");
      writeFileSync(join(repo, "README.md"), "main version\n");
      git(repo, "commit", "-am", "main");
      const before = git(repo, "rev-parse", "HEAD");
      expect(() => git(repo, operation, "feature")).toThrow();
      const service = createGitService(repo);
      const blocked = await service.status();
      expect(blocked.blockedReason).toContain("冲突");
      expect((await service.diffFile("README.md")).modified).toContain(
        "<<<<<<<"
      );
      expect(
        await service.commitSelected("blocked", ["README.md"], blocked)
      ).toMatchObject({ committed: false });
      git(repo, operation, "--abort");
      expect(git(repo, "rev-parse", "HEAD")).toBe(before);
      writeFileSync(join(repo, "README.md"), "reviewed after abort\n");
      const fresh = await service.status();
      expect(fresh.blockedReason).toBeUndefined();
      expect(
        await service.commitSelected("recovered", ["README.md"], fresh)
      ).toMatchObject({ committed: true });
      expect(git(repo, "show", "HEAD:README.md")).toBe(
        "reviewed after abort\n"
      );
    },
    30_000
  );

  it("提交后外部 index.lock 保持原样，成功及后置警告不会误导重试", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "README.md"), "selected\n");
    writeFileSync(
      join(repo, ".git", "hooks", "post-commit"),
      "#!/bin/sh\nprintf 'external lock' > .git/index.lock\n",
      { mode: 0o755 }
    );
    const service = createGitService(repo);
    const result = await service.commitSelected(
      "selected",
      ["README.md"],
      await service.status()
    );
    expect(result.committed).toBe(true);
    expect(result.warning).toContain("提交已创建");
    expect(readFileSync(join(repo, ".git", "index.lock"), "utf8")).toBe(
      "external lock"
    );
    expect(git(repo, "show", "HEAD:README.md")).toBe("selected\n");
  });
  it("reference-transaction prepared 正常委托 stdin，改候选会在更新 HEAD 前拒绝", async () => {
    const repo = makeRepo();
    const head = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "README.md"), "selected\n");
    writeFileSync(
      join(repo, ".git", "hooks", "reference-transaction"),
      "#!/bin/sh\ncat >> ref-input\nif test \"$1\" = prepared; then printf 'hook\\n' > other.txt; git add other.txt; fi\n",
      { mode: 0o755 }
    );
    const service = createGitService(repo);
    await expect(
      service.commitSelected("selected", ["README.md"], await service.status())
    ).rejects.toThrow();
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(repo, "ref-input"), "utf8")).toContain(
      "refs/heads/main"
    );
  });
  it("post-index-change 不在内部准备/同步额外运行，提交 hook 的 git add 仍委托原 hook", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "README.md"), "selected\n");
    writeFileSync(
      join(repo, ".git", "hooks", "post-index-change"),
      "#!/bin/sh\nprintf 'run\\n' >> index-hook-runs\n",
      { mode: 0o755 }
    );
    writeFileSync(
      join(repo, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\ngit update-index --assume-unchanged README.md\ngit update-index --no-assume-unchanged README.md\n",
      { mode: 0o755 }
    );
    const service = createGitService(repo);
    const checked = await service.status();
    rmSync(join(repo, "index-hook-runs"), { force: true });
    expect(
      await service.commitSelected("selected", ["README.md"], checked)
    ).toMatchObject({ committed: true });
    expect(readFileSync(join(repo, "index-hook-runs"), "utf8")).toBe(
      "run\nrun\n"
    );
  });
  it("提交已创建后真实 index 被 hook 改写，报告成功及警告且不覆盖", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "README.md"), "selected\n");
    writeFileSync(
      join(repo, ".git", "hooks", "post-commit"),
      "#!/bin/sh\nunset GIT_INDEX_FILE\nprintf 'post\\n' > post.txt\ngit add post.txt\nexit 1\n",
      { mode: 0o755 }
    );
    const service = createGitService(repo);
    const result = await service.commitSelected(
      "selected",
      ["README.md"],
      await service.status()
    );
    expect(result).toMatchObject({
      committed: true,
      commitHash: git(repo, "rev-parse", "HEAD").trim(),
    });
    expect(result.warning).toContain("提交已创建");
    expect(git(repo, "show", ":post.txt")).toBe("post\n");
  });
  it("正常 hooks 参数和 cwd 保留，无 HEAD 仓库也只提交明确所选", async () => {
    const repo = mkdtempSync(join(tmpdir(), "selected-unborn-"));
    repos.push(repo);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.local");
    const hooks = join(repo, "custom hooks");
    mkdirSync(hooks);
    git(repo, "config", "core.hooksPath", "custom hooks");
    for (const name of [
      "pre-commit",
      "prepare-commit-msg",
      "commit-msg",
      "post-commit",
    ]) {
      writeFileSync(
        join(hooks, name),
        `#!/bin/sh\nprintf '${name}\\n' >> hooks-ran\n${name === "commit-msg" ? 'test -f "$1" || exit 9\n' : ""}`,
        { mode: 0o755 }
      );
    }
    writeFileSync(join(repo, "new.txt"), "selected");
    writeFileSync(join(repo, "other.txt"), "other");
    git(repo, "add", "other.txt");
    const service = createGitService(repo);
    expect(
      await service.commitSelected("first", ["new.txt"], await service.status())
    ).toMatchObject({ committed: true });
    expect(git(repo, "ls-tree", "--name-only", "HEAD")).toBe("new.txt\n");
    expect(git(repo, "show", ":other.txt")).toBe("other");
    expect(readFileSync(join(repo, "hooks-ran"), "utf8")).toBe(
      "pre-commit\nprepare-commit-msg\ncommit-msg\npost-commit\n"
    );
    expect(git(repo, "config", "core.hooksPath").trim()).toBe("custom hooks");
  });
  it("hook 主动写真实 index 时停止且保留真实暂存", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "README.md"), "selected\n");
    writeFileSync(
      join(repo, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\nunset GIT_INDEX_FILE\nprintf 'external\\n' > external.txt\ngit add external.txt\n",
      { mode: 0o755 }
    );
    const service = createGitService(repo);
    const head = git(repo, "rev-parse", "HEAD");
    await expect(
      service.commitSelected("selected", ["README.md"], await service.status())
    ).rejects.toThrow();
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "show", ":external.txt")).toBe("external\n");
  });
  it.each(["pre-commit", "prepare-commit-msg", "commit-msg"])(
    "正常执行 %s，但拒绝 hook 暂存未选内容并清理临时状态",
    async (hook) => {
      const repo = makeRepo();
      writeFileSync(join(repo, "README.md"), "selected\n");

      const head = git(repo, "rev-parse", "HEAD");
      writeFileSync(
        join(repo, ".git", "hooks", hook),
        "#!/bin/sh\nprintf 'hook\\n' > other.txt\ngit add other.txt\n",
        { mode: 0o755 }
      );
      const service = createGitService(repo);
      const checked = await service.status();
      const index = readFileSync(join(repo, ".git", "index"));
      await expect(
        service.commitSelected("selected", ["README.md"], checked)
      ).rejects.toThrow();
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
      expect(readFileSync(join(repo, ".git", "index"))).toEqual(index);
      expect(readFileSync(join(repo, "other.txt"), "utf8")).toBe("hook\n");
      expect(existsSync(join(repo, ".git", "index.lock"))).toBe(false);
    }
  );
  it("hook 拒绝只执行一次；磁盘修改保留，原暂存不变", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "README.md"), "selected\n");
    writeFileSync(
      join(repo, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\nprintf 'run\\n' >> hook-runs\nexit 1\n",
      { mode: 0o755 }
    );
    const service = createGitService(repo);
    await expect(
      service.commitSelected("selected", ["README.md"], await service.status())
    ).rejects.toThrow();
    expect(readFileSync(join(repo, "hook-runs"), "utf8")).toBe("run\n");
    expect(git(repo, "show", ":README.md")).toBe("# 初始\n");
  });
  it("子目录支持新增、删除、范围内重命名及特殊文件名，拒绝跨界重命名", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "sub", "gone.txt"), "gone");
    writeFileSync(join(repo, "sub", "old.txt"), "rename");
    git(repo, "add", "sub");
    git(repo, "commit", "-m", "base");
    git(repo, "rm", "sub/gone.txt");
    git(repo, "mv", "sub/old.txt", "sub/new.txt");
    writeFileSync(join(repo, "sub", "-中文 space.txt"), "added");
    writeFileSync(join(repo, "outside.txt"), "outside");
    git(repo, "add", "outside.txt");
    const service = createGitService(join(repo, "sub"));
    const result = await service.commitSelected(
      "selected",
      ["gone.txt", "new.txt", "-中文 space.txt"],
      await service.status()
    );
    expect(result).toMatchObject({ committed: true });
    expect(git(repo, "show", "HEAD:sub/new.txt")).toBe("rename");
    expect(git(repo, "show", "HEAD:sub/-中文 space.txt")).toBe("added");
    expect(
      git(repo, "ls-tree", "--name-only", "HEAD", "sub/gone.txt", "outside.txt")
    ).toBe("");
    expect(git(repo, "show", ":outside.txt")).toBe("outside");
    git(repo, "mv", "sub/new.txt", "moved-out.txt");
    const checked = await service.status();
    expect(
      checked.files.some((file) => file.blockedReason?.includes("跨工作区"))
    ).toBe(true);
    await expect(
      service.commitSelected(
        "no",
        checked.files.map((file) => file.path),
        checked
      )
    ).rejects.toThrow();
  });
  it.each(["content", "index", "branch", "HEAD"])(
    "检视后 %s 变化会停止提交",
    async (kind) => {
      const repo = makeRepo();
      const service = createGitService(repo);
      writeFileSync(join(repo, "README.md"), "selected\n");
      const checked = await service.status();
      if (kind === "content")
        writeFileSync(join(repo, "README.md"), "new content\n");
      if (kind === "index") git(repo, "add", "README.md");
      if (kind === "branch") git(repo, "checkout", "-b", "other");
      if (kind === "HEAD")
        git(repo, "commit", "--allow-empty", "-m", "external");
      expect(
        await service.commitSelected("selected", ["README.md"], checked)
      ).toMatchObject({
        committed: false,
        invalidation: kind === "content" ? "files" : "repository",
      });
    }
  );
  it("空选择、路径越界不回退全量提交；特殊 Git 操作仍可看 diff", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "README.md"), "selected\n");
    const service = createGitService(repo);
    const checked = await service.status();
    await expect(service.commitSelected("no", [], checked)).rejects.toThrow();
    await expect(
      service.commitSelected("no", ["../escape"], checked)
    ).rejects.toThrow();
    writeFileSync(
      join(repo, ".git", "MERGE_HEAD"),
      git(repo, "rev-parse", "HEAD")
    );
    expect((await service.status()).blockedReason).toContain("merge");
    expect((await service.diffFile("README.md")).modified).toBe("selected\n");
    expect(
      await service.commitSelected("no", ["README.md"], checked)
    ).toMatchObject({ committed: false });
  });
  it("已选文件消失按文件失效停止，HEAD 与消息范围不变", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "new.txt"), "new");
    const service = createGitService(repo);
    const checked = await service.status();
    rmSync(join(repo, "new.txt"));
    expect(
      await service.commitSelected("selected", ["new.txt"], checked)
    ).toMatchObject({
      committed: false,
      invalidation: "files",
      invalidPaths: ["new.txt"],
    });
  });
  it("hook 只改所选磁盘内容也拒绝提交，保留 hook 改动与原暂存", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "README.md"), "checked\n");
    const head = git(repo, "rev-parse", "HEAD");
    writeFileSync(
      join(repo, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\nprintf 'hook changed\\n' > README.md\n",
      { mode: 0o755 }
    );
    const service = createGitService(repo);
    const checked = await service.status();
    await expect(
      service.commitSelected("selected", ["README.md"], checked)
    ).rejects.toThrow();
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "show", ":README.md")).toBe("# 初始\n");
    expect(git(repo, "diff", "--", "README.md")).toContain("+hook changed");
  });
  it("提交所选完整版本并保留未选部分暂存", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "other.txt"), "base\n");
    git(repo, "add", "other.txt");
    git(repo, "commit", "-m", "base");
    writeFileSync(join(repo, "other.txt"), "staged\n");
    writeFileSync(join(repo, "README.md"), "selected staged\n");
    git(repo, "add", "other.txt", "README.md");
    writeFileSync(join(repo, "other.txt"), "worktree\n");
    writeFileSync(join(repo, "README.md"), "selected whole\n");
    git(repo, "update-index", "--assume-unchanged", "other.txt");
    const otherEntry = git(repo, "ls-files", "--stage", "-v", "other.txt");
    const service = createGitService(repo);
    const checked = await service.status();
    const result = await service.commitSelected(
      "selected",
      ["README.md"],
      checked
    );
    expect(result.committed).toBe(true);
    expect(git(repo, "show", "HEAD:README.md")).toBe("selected whole\n");
    expect(git(repo, "show", "HEAD:other.txt")).toBe("base\n");
    expect(git(repo, "show", ":other.txt")).toBe("staged\n");
    expect(git(repo, "ls-files", "--stage", "-v", "other.txt")).toBe(
      otherEntry
    );
    git(repo, "update-index", "--no-assume-unchanged", "other.txt");
    expect(git(repo, "diff", "--", "other.txt")).toContain("+worktree");
  });
});

describe("git 服务：commitAll（一键提交全部变更）", () => {
  it("提交 untracked + 修改，返回哈希，提交后 status 干净", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "new.txt"), "新文件");
    writeFileSync(join(repo, "README.md"), "# 改\n");
    const service = createGitService(repo);

    const result = await service.commitAll("添加 new.txt 并修改 README");
    expect(result.committed).toBe(true);
    expect(result.commitHash).toMatch(/^[0-9a-f]{7,40}$/);
    const head = git(repo, "log", "-1", "--pretty=%H");
    expect(result.commitHash).toBe(head.trim());
    expect((await service.status()).files).toEqual([]);
    expect(git(repo, "log", "-1", "--pretty=%s").trim()).toBe(
      "添加 new.txt 并修改 README"
    );
  });

  it("没有可提交的变更：committed=false 且有中文原因，不抛错", async () => {
    const repo = makeRepo();
    const result = await createGitService(repo).commitAll("空提交");
    expect(result.committed).toBe(false);
    expect(result.commitHash).toBeNull();
    expect(result.reason).toContain("没有可提交的变更");
  });

  it("提交落在当前分支（如 feature/* 任务分支）", async () => {
    const repo = makeRepo();
    const service = createGitService(repo);
    await service.createTaskBranch("feature/task-one");
    writeFileSync(join(repo, "work.txt"), "工作成果");
    await service.commitAll("任务分支上的提交");
    expect(git(repo, "branch", "--contains", "HEAD").trim()).toBe(
      "* feature/task-one"
    );
  });
});
