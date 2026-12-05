import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createTaskManager,
  createSqliteTaskStore,
} from "@codexlike/agent-core/node";
import type { GitStatus } from "@codexlike/agent-core";
import { registerGitHandlers } from "../../src/git/git-ipc";
import { createWorktreeAdmission } from "../../src/git/worktree-admission";
import { createProfileStore } from "../../src/profiles/profile-store";
import { IPC } from "../../src/shared/ipc";

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => unknown) =>
      handlers.set(name, fn),
  },
}));
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  handlers.clear();
});
async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  return handlers.get(channel)!({}, ...args);
}
function setup(admission = createWorktreeAdmission()) {
  const workspace = mkdtempSync(join(tmpdir(), "selected-ipc-"));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.local");
  writeFileSync(join(workspace, "a.txt"), "base");
  git("add", "a.txt");
  git("commit", "-m", "base");
  writeFileSync(join(workspace, "a.txt"), "selected");
  const persistence = createSqliteTaskStore(":memory:");
  cleanups.push(() => persistence.close());
  const manager = createTaskManager({ persistence });
  const task = manager.create({ workspacePath: workspace });
  const other = manager.create({ workspacePath: workspace });
  const profiles = createProfileStore({
    dir: join(workspace, "profiles"),
    safeStorage: {
      isEncryptionAvailable: async () => true,
      encryptString: async (text) => Buffer.from(text),
      decryptString: async (bytes) => bytes.toString(),
    },
  });
  registerGitHandlers({ manager, profiles, admission });
  return { task, other, workspace, git, profiles, manager, admission };
}
it("IPC 只接受宿主为此任务发出的检查凭证与明确范围，真实提交复核文件", async () => {
  const { task, other, workspace, git } = setup();
  const checked = (await invoke(IPC.git.status, task.id)) as GitStatus;
  await expect(
    invoke(IPC.git.commit, "missing", "msg", ["a.txt"], checked.checkToken)
  ).rejects.toThrow("任务不存在");
  await expect(
    invoke(IPC.git.commit, task.id, "msg", [], checked.checkToken)
  ).rejects.toThrow("明确选择");
  await expect(
    invoke(IPC.git.commit, other.id, "msg", ["a.txt"], checked.checkToken)
  ).rejects.toThrow("检查状态");
  await expect(
    invoke(IPC.git.commit, task.id, "msg", ["a.txt"], { ...checked })
  ).rejects.toThrow("检查状态");
  await expect(
    invoke(IPC.git.commit, task.id, "msg", ["../escape"], checked.checkToken)
  ).rejects.toThrow();
  writeFileSync(join(workspace, "a.txt"), "changed after check");
  expect(
    await invoke(IPC.git.commit, task.id, "msg", ["a.txt"], checked.checkToken)
  ).toMatchObject({ committed: false, invalidation: "files" });
  const current = (await invoke(IPC.git.status, task.id)) as GitStatus;
  expect(
    await invoke(IPC.git.commit, task.id, "msg", ["a.txt"], current.checkToken)
  ).toMatchObject({ committed: true });
  expect(git("show", "HEAD:a.txt")).toBe("changed after check");
  await expect(
    invoke(IPC.git.commitMessage, task.id, "profile")
  ).rejects.toThrow("明确选择");
}, 30_000);

it("unchanged refresh reuses task check token and successful commit retires it", async () => {
  const { task } = setup();
  const first = (await invoke(IPC.git.status, task.id)) as GitStatus;
  const second = (await invoke(IPC.git.status, task.id)) as GitStatus;
  expect(second.checkToken).toBe(first.checkToken);
  expect(
    await invoke(
      IPC.git.commit,
      task.id,
      "selected",
      ["a.txt"],
      first.checkToken
    )
  ).toMatchObject({ committed: true });
  await expect(
    invoke(IPC.git.commit, task.id, "again", ["a.txt"], first.checkToken)
  ).rejects.toThrow("检查状态");
}, 30_000);

it.each(["branch", "head", "index"])(
  "IPC stops stale %s repository baseline without discarding work",
  async (change) => {
    const { task, workspace, git } = setup();
    const checked = (await invoke(IPC.git.status, task.id)) as GitStatus;
    if (change === "branch") git("switch", "-c", "other");
    if (change === "head") git("commit", "--allow-empty", "-m", "external");
    if (change === "index") git("add", "a.txt");
    const head = git("rev-parse", "HEAD");
    expect(
      await invoke(
        IPC.git.commit,
        task.id,
        "stale",
        ["a.txt"],
        checked.checkToken
      )
    ).toMatchObject({ committed: false, invalidation: "repository" });
    expect(git("rev-parse", "HEAD")).toBe(head);
    writeFileSync(
      join(workspace, "still-usable.txt"),
      "external remains writable"
    );
  },
  30_000
);
it("同树任务执行时宿主拒绝提交，结束后解除保护", async () => {
  const { task, admission, workspace, git } = setup();
  admission.setRunningWorkspaces(() => [workspace]);
  const status = (await invoke(IPC.git.status, task.id)) as GitStatus;
  expect(status.blockedReason).toContain("正在执行");
  await expect(
    invoke(IPC.git.commit, task.id, "msg", ["a.txt"], status.checkToken)
  ).rejects.toThrow("正在执行");
  expect(git("log", "-1", "--format=%s").trim()).toBe("base");
  admission.setRunningWorkspaces(() => []);
  expect(
    await invoke(IPC.git.commit, task.id, "msg", ["a.txt"], status.checkToken)
  ).toMatchObject({ committed: true });
}, 30_000);

it("生成输入来自宿主复核的所选 diff，拒绝空范围和过期内容并真实入账", async () => {
  const { task, workspace, profiles, manager } = setup();
  writeFileSync(join(workspace, "unselected.txt"), "SECRET_UNSELECTED_DIFF");
  manager.appendUserMessage(task.id, { content: "SECRET_TASK_HISTORY" });
  const bodies: string[] = [];
  let hold = false;
  let release!: () => void;
  let received!: () => void;
  const pendingReceived = new Promise<void>((resolve) => {
    received = resolve;
  });
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      bodies.push(body);
      res.setHeader("content-type", "application/json");
      const respond = () =>
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: "更新所选内容" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
          })
        );
      if (hold) {
        release = respond;
        received();
      } else respond();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  const profile = await profiles.create({
    name: "local",
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "local-only",
    models: ["mock"],
  });
  const checked = (await invoke(IPC.git.status, task.id)) as GitStatus;
  await expect(
    invoke(IPC.git.commitMessage, task.id, profile.id, [], checked.checkToken)
  ).rejects.toThrow("明确选择");
  await expect(
    invoke(IPC.git.commitMessage, task.id, profile.id, ["a.txt"], "forged")
  ).rejects.toThrow("检查状态");
  expect(
    await invoke(
      IPC.git.commitMessage,
      task.id,
      profile.id,
      ["a.txt"],
      checked.checkToken
    )
  ).toBe("更新所选内容");
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("selected");
  expect(bodies[0]).not.toContain("SECRET_UNSELECTED_DIFF");
  expect(bodies[0]).not.toContain("unselected.txt");
  expect(bodies[0]).not.toContain("SECRET_TASK_HISTORY");
  expect(
    manager.list().find((record) => record.id === task.id)?.mainInputTokens
  ).toBe(7);
  writeFileSync(join(workspace, "a.txt"), "stale change");
  await expect(
    invoke(
      IPC.git.commitMessage,
      task.id,
      profile.id,
      ["a.txt"],
      checked.checkToken
    )
  ).rejects.toThrow("变化");
  expect(bodies).toHaveLength(1);
  const fresh = (await invoke(IPC.git.status, task.id)) as GitStatus;
  hold = true;
  const pending = invoke(
    IPC.git.commitMessage,
    task.id,
    profile.id,
    ["a.txt"],
    fresh.checkToken
  );
  await pendingReceived;
  writeFileSync(join(workspace, "a.txt"), "changed during model request");
  release();
  await expect(pending).rejects.toThrow("变化");
  expect(
    manager.list().find((record) => record.id === task.id)?.mainInputTokens
  ).toBe(14);
  expect(bodies).toHaveLength(2);
}, 30_000);
