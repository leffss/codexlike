import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createGitService } from "../../src/git/git-service";
const repos: string[] = [];
afterEach(() => {
  for (const repo of repos.splice(0))
    rmSync(repo, { recursive: true, force: true });
});
function fixture() {
  const repo = mkdtempSync(join(tmpdir(), "selected-diff-"));
  repos.push(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.local");
  return { repo, git };
}
it("子目录所选新增、删除、重命名 diff 使用字面路径，未选内容不进入输入", async () => {
  const { repo, git } = fixture();
  const sub = join(repo, "sub");
  mkdirSync(sub);
  writeFileSync(join(sub, "old.txt"), "rename original\n");
  writeFileSync(join(sub, "gone.txt"), "delete original\n");
  writeFileSync(join(sub, "[literal].txt"), "before\n");
  git("add", ".");
  git("commit", "-m", "base");
  git("mv", "sub/old.txt", "sub/new.txt");
  rmSync(join(sub, "gone.txt"));
  writeFileSync(join(sub, "[literal].txt"), "literal change\n");
  writeFileSync(join(sub, "added.txt"), "new selected content\n");
  writeFileSync(join(sub, "other.txt"), "SECRET_OTHER\n");
  const service = createGitService(sub);
  const checked = await service.status();
  const diff = await service.selectedDiff(
    ["new.txt", "gone.txt", "[literal].txt", "added.txt"],
    checked
  );
  expect(diff).toContain("rename from sub/old.txt");
  expect(diff).toContain("-delete original");
  expect(diff).toContain("+literal change");
  expect(diff).toContain("new selected content");
  expect(diff).not.toContain("SECRET_OTHER");
  expect(diff).not.toContain("other.txt");
}, 30_000);
it("新增二进制只提供明确二进制标识；巨大文本明确省略", async () => {
  const { repo } = fixture();
  writeFileSync(join(repo, "binary.bin"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(repo, "large.txt"), "x".repeat(100_000));
  const service = createGitService(repo);
  const checked = await service.status();
  const diff = await service.selectedDiff(["binary.bin", "large.txt"], checked);
  expect(diff).toContain("二进制");
  expect(diff).not.toContain("\0");
  expect(diff.length).toBeLessThan(30_200);
  expect(diff).toContain("省略");
}, 30_000);

it.skipIf(process.platform === "win32")(
  "新增链接只描述链接本身，不读取未选目标文件内容",
  async () => {
    const { repo } = fixture();
    writeFileSync(join(repo, "target.txt"), "SECRET_UNSELECTED_TARGET");
    symlinkSync("target.txt", join(repo, "link.txt"));
    const service = createGitService(repo);
    const diff = await service.selectedDiff(
      ["link.txt"],
      await service.status()
    );
    expect(diff).toContain("target.txt");
    expect(diff).toContain("符号链接");
    expect(diff).not.toContain("SECRET_UNSELECTED_TARGET");
  },
  30_000
);
