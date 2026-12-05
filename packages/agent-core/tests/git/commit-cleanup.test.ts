import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { createGitService } from "../../src/git/git-service";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, rmSync: vi.fn(actual.rmSync) };
});

it.each(["commit", "reject"])(
  "清理失败保留真实提交结果或原始hook拒绝（%s）",
  async (outcome) => {
    const repo = mkdtempSync(join(tmpdir(), "codexlike-cleanup-test-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    let retainedTemp: string | undefined;
    try {
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.local");
      if (outcome === "reject")
        writeFileSync(
          join(repo, ".git", "hooks", "pre-commit"),
          "#!/bin/sh\necho original-hook-rejection >&2\nexit 1\n",
          { mode: 0o755 }
        );
      writeFileSync(join(repo, "selected.txt"), "whole selected version\n");
      const service = createGitService(repo);
      const checked = await service.status();
      vi.mocked(rmSync).mockImplementation((path, options) => {
        if (basename(String(path)).startsWith("codexlike-commit-")) {
          retainedTemp = String(path);
          throw new Error("EBUSY: cleanup directory occupied");
        }
        actual.rmSync(path, options);
      });
      const pending = service.commitSelected(
        "selected",
        ["selected.txt"],
        checked
      );
      if (outcome === "reject") {
        await expect(pending).rejects.toThrow("original-hook-rejection");
        expect(() => git("rev-parse", "--verify", "HEAD")).toThrow();
        return;
      }
      const result = await pending;
      expect(result).toMatchObject({
        committed: true,
        commitHash: git("rev-parse", "HEAD"),
        warning: expect.stringContaining("EBUSY"),
      });
      expect(git("show", "HEAD:selected.txt")).toBe("whole selected version");
      expect(git("rev-list", "--count", "HEAD")).toBe("1");
      expect(git("status", "--porcelain")).toBe("");
    } finally {
      vi.mocked(rmSync).mockImplementation(actual.rmSync);
      if (retainedTemp)
        actual.rmSync(retainedTemp, { recursive: true, force: true });
      actual.rmSync(repo, { recursive: true, force: true });
    }
  }
);
