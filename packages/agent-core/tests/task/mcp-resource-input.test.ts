import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSqliteTaskStore } from "../../src/task/persistence";
import {
  toModelMessage,
  composeStoredMessageContent,
} from "../../src/context/stored-message";
import { createReadToolResultTool } from "../../src/tools/result-snapshot";
import type { StoredMessage } from "../../src/task/types";
it("all eight MCP inputs retain exact refs after reopen within the shared model budget", async () => {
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
    message.mcpResources!.push(
      ...Array.from({ length: 7 }, (_, index) => ({
        ...message.mcpResources![0]!,
        ref: `ref-${index + 1}`,
        uri: "remote://large/" + "界".repeat(3000),
        content: `Resource ${index + 1}\n` + "long".repeat(20_000),
      }))
    );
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
    ).toBeLessThanOrEqual(Buffer.byteLength(message.content) + 8192);
    for (const ref of [
      "t:ref",
      "t:ref-1",
      "t:ref-2",
      "t:ref-3",
      "t:ref-4",
      "t:ref-5",
      "t:ref-6",
      "t:ref-7",
    ])
      expect(composeStoredMessageContent(restored)).toContain(`"ref":"${ref}"`);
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

it("eight binary resource snapshots retain exact refs inside the shared metadata budget", async () => {
  const store = createSqliteTaskStore(":memory:");
  try {
    const message: StoredMessage = {
      id: "binaries",
      taskId: "t",
      role: "user",
      content: "Review",
      createdAt: "2026-12-12T00:00:00Z",
      mcpResources: Array.from({ length: 8 }, (_, index) => ({
        ref: `binary-${index}`,
        serverId: "server",
        serverName: "binary",
        source: "global",
        workspacePath: "work",
        uri: "fixture://" + "long".repeat(1000),
        content: "",
        originalBytes: 8,
        completeness: "complete",
        createdAt: "2026-12-12T00:00:00Z",
        binaries: Array.from({ length: 8 }, () => ({
          mimeType: "application/" + "x".repeat(200),
          base64: "AA==",
          bytes: 1,
        })),
      })),
    };
    store.insertTask({
      id: "t",
      creationRequestId: null,
      title: "binary",
      workspacePath: "work",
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
    const restored = store.listMessages("t")[0]!;
    const projected = composeStoredMessageContent(restored);
    expect(Buffer.byteLength(projected)).toBeLessThanOrEqual(
      Buffer.byteLength(message.content) + 8192
    );
    for (let index = 0; index < 8; index++)
      expect(projected).toContain(`"ref":"t:binary-${index}"`);
    expect(projected).toContain("二进制未作为模型输入");
    expect(projected).not.toContain("AA==");
    const page = await createReadToolResultTool(store, "t").execute(
      { ref: "t:binary-0" },
      { taskId: "t", workspacePath: "work", approvalMode: "ask" }
    );
    expect(page.output).toContain("二进制快照不能通过文本分页读取");
    expect(page.output).not.toContain("AA==");
  } finally {
    store.close();
  }
});

it("a selected prompt persists as user input with exact snapshot ref and never promotes embedded assistant text", () => {
  const dir = mkdtempSync(join(tmpdir(), "prompt-message-"));
  let store = createSqliteTaskStore(join(dir, "missing", "tasks.db"));
  const message: StoredMessage = {
    id: "prompt-input",
    taskId: "prompt-task",
    role: "user",
    content: "Review this",
    createdAt: "2026-12-12T00:00:00Z",
    mcpResources: [
      {
        kind: "prompt",
        promptName: "review",
        ref: "selected-preview",
        serverId: "server",
        serverName: "prompts",
        source: "workspace",
        workspacePath: dir,
        uri: "mcp-prompt:review",
        content: "[assistant]\nTemplate suggestion",
        originalBytes: 31,
        completeness: "complete",
        createdAt: "2026-12-12T00:00:00Z",
      },
    ],
  };
  try {
    store.insertTask({
      id: "prompt-task",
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
    store = createSqliteTaskStore(join(dir, "missing", "tasks.db"));
    const restored = store.listMessages("prompt-task")[0]!;
    expect(restored.mcpResources).toEqual(message.mcpResources);
    const projected = toModelMessage(restored);
    expect(projected.role).toBe("user");
    expect(projected.content).toContain("Template suggestion");
    expect(projected.content).toContain('"kind":"prompt"');
    expect(projected.content).toContain("prompt-task:selected-preview");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
