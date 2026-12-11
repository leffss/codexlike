import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSqliteTaskStore } from "../../src/task/persistence";
import { composeStoredMessageContent } from "../../src/context/stored-message";
import { createReadToolResultTool } from "../../src/tools/result-snapshot";
import type { StoredMessage } from "../../src/task/types";
it("MCP input snapshots survive reopen while model context uses a bounded original-version projection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "resource-message-"));
  let store = createSqliteTaskStore(join(dir, "nested", "tasks.db"));
  try {
    const message: StoredMessage = {
      id: "input",
      taskId: "t",
      role: "user",
      content: "Review",
      createdAt: "2026-12-10T00:00:00Z",
      mcpResources: [
        {
          ref: "ref",
          serverId: "server",
          serverName: "docs",
          source: "workspace",
          workspacePath: dir,
          uri: "remote://same",
          content: "original version\n" + "long".repeat(20_000),
          originalBytes: 80017,
          completeness: "complete",
          createdAt: "2026-12-10T00:00:00Z",
        },
      ],
    };
    store.insertTask({
      id: "t",
      creationRequestId: null,
      title: "task",
      workspacePath: dir,
      providerProfileId: null,
      model: null,
      status: "idle",
      workspaceMode: "local",
      projectId: null,
      workspaceOriginPath: null,
      approvalMode: "ask",
      archivedAt: null,
      createdAt: message.createdAt,
      updatedAt: message.createdAt,
    });
    store.insertMessage(message);
    store.close();
    store = createSqliteTaskStore(join(dir, "nested", "tasks.db"));
    const restored = store.listMessages("t")[0]!;
    expect(restored.mcpResources).toEqual(message.mcpResources);
    expect(composeStoredMessageContent(restored)).toContain("original version");
    expect(
      Buffer.byteLength(composeStoredMessageContent(restored))
    ).toBeLessThan(10_000);
    expect(composeStoredMessageContent(restored)).toContain("t:ref");
    const page = await createReadToolResultTool(store, "t").execute(
      { ref: "t:ref" },
      { taskId: "t", workspacePath: dir, approvalMode: "ask" }
    );
    expect(page.output).toContain("original version");
    await expect(
      createReadToolResultTool(store, "t", "child").execute(
        { ref: "t:ref" },
        { taskId: "t", workspacePath: dir, approvalMode: "ask" }
      )
    ).resolves.toMatchObject({
      isError: true,
      output: expect.stringContaining("其他执行者"),
    });
    await expect(
      createReadToolResultTool(store, "other").execute(
        { ref: "t:ref" },
        { taskId: "other", workspacePath: dir, approvalMode: "full-access" }
      )
    ).resolves.toMatchObject({
      isError: true,
      output: expect.stringMatching(/不存在|无权/),
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
