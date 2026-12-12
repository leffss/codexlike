import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createMcpManager } from "../../src/mcp/manager";
import type { McpElicitationResult } from "../../src/interaction/mcp-elicitation";

it.each(["modern", "legacy"])(
  "%s logical request retains its connection and generation through human wait and retirement",
  async (era) => {
    const root = mkdtempSync(join(tmpdir(), "mcp-logical-generation-"));
    const oldLog = join(root, "old.jsonl"),
      nextLog = join(root, "next.jsonl");
    let log = oldLog;
    const manager = createMcpManager({
      servers: () => [
        {
          id: "forms",
          name: "Forms",
          command: process.execPath,
          args: [
            fileURLToPath(
              new URL("./fixtures/elicitation-server.mjs", import.meta.url)
            ),
            era,
          ],
          env: { MCP_WIRE_LOG: log },
        },
      ],
    });
    let arrived!: () => void, answer!: (value: McpElicitationResult) => void;
    const started = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const gate = new Promise<McpElicitationResult>((resolve) => {
      answer = resolve;
    });
    const generations: number[] = [];
    try {
      await manager.connect("forms");
      const pending = manager
        .request(
          "forms",
          "tools/call",
          { name: "form", arguments: {} },
          {
            timeout: 5000,
            owner: { taskId: "task", operationId: "original", generation: 999 },
            elicit: async (input) => {
              generations.push(input.generation);
              arrived();
              return gate;
            },
          }
        )
        .catch((error: unknown) => ({ failed: String(error) }));
      await started;
      const draining = manager.retire("forms");
      log = nextLog;
      await manager.connect("forms");
      const replacement = await manager.request(
        "forms",
        "tools/call",
        { name: "form", arguments: {} },
        {
          timeout: 5000,
          owner: {
            taskId: "task",
            operationId: "replacement",
            generation: 999,
          },
          elicit: async (input) => {
            generations.push(input.generation);
            return { action: "decline" };
          },
        }
      );
      expect(replacement).toMatchObject({
        content: [{ type: "text", text: '{"action":"decline"}' }],
      });
      answer({ action: "accept", content: { name: "Alice" } });
      expect(await pending).toMatchObject({
        content: [
          {
            type: "text",
            text: '{"action":"accept","content":{"name":"Alice"}}',
          },
        ],
      });
      await draining;
      expect(generations).toEqual([0, 1]);
      const calls = (file: string) =>
        readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { requestState?: string };
              }
          )
          .filter((message) => message.method === "tools/call");
      expect(calls(oldLog)).toHaveLength(era === "modern" ? 2 : 1);
      expect(calls(nextLog)).toHaveLength(era === "modern" ? 2 : 1);
      if (era === "modern")
        expect(calls(oldLog)[1]?.params?.requestState).toBe("opaque");
    } finally {
      answer?.({ action: "cancel" });
      await manager.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
it("legacy retirement preserves the dispatched call but never sends a queued old-source call", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-queued-retirement-"));
  const oldLog = join(root, "old.jsonl"),
    nextLog = join(root, "next.jsonl");
  let log = oldLog;
  const manager = createMcpManager({
    servers: () => [
      {
        id: "forms",
        name: "Forms",
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./fixtures/elicitation-server.mjs", import.meta.url)
          ),
          "legacy",
        ],
        env: { MCP_WIRE_LOG: log },
      },
    ],
  });
  let arrived!: () => void, answer!: () => void;
  const ready = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    answer = resolve;
  });
  try {
    await manager.connect("forms");
    const first = manager.request(
      "forms",
      "tools/call",
      { name: "form" },
      {
        timeout: 5000,
        owner: { taskId: "same", operationId: "first", generation: 0 },
        elicit: async () => {
          arrived();
          await gate;
          return { action: "accept", content: { name: "Original" } };
        },
      }
    );
    await ready;
    const queued = manager
      .request(
        "forms",
        "tools/call",
        { name: "form" },
        {
          timeout: 5000,
          owner: { taskId: "same", operationId: "queued", generation: 0 },
          elicit: async () => ({ action: "decline" }),
        }
      )
      .then(
        () => "sent",
        () => "not-sent"
      );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const draining = manager.retire("forms");
    log = nextLog;
    await manager.connect("forms");
    const next = await manager.request(
      "forms",
      "tools/call",
      { name: "form" },
      {
        timeout: 5000,
        owner: { taskId: "same", operationId: "next", generation: 1 },
        elicit: async () => ({ action: "decline" }),
      }
    );
    answer();
    expect((await first).content).toEqual([
      {
        type: "text",
        text: '{"action":"accept","content":{"name":"Original"}}',
      },
    ]);
    const outcome = await queued;
    await draining;
    const calls = (path: string) =>
      readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line && JSON.parse(line).method === "tools/call");
    expect(next.resultType).toBe("complete");
    expect(calls(oldLog)).toHaveLength(1);
    expect(calls(nextLog)).toHaveLength(1);
    expect(outcome).toBe("not-sent");
  } finally {
    answer();
    await manager.close();
    rmSync(root, { recursive: true, force: true });
  }
});
