import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error real protocol peer
import { startHttpMcpFixture } from "../../../agent-core/tests/mcp/fixtures/http-mcp-server.mjs";
import { createMcpService } from "../../src/mcp/mcp-service";
import { createSqliteInputQueueStore } from "../../src/tasks/input-queue-store";
import { createSqliteTaskQueueStore } from "../../src/tasks/task-queue-store";
import { createMcpStore } from "../../src/mcp/mcp-store";
it.each(["legacy", "modern"])(
  "%s prompts are explicitly previewed and independently disabled",
  async (era) => {
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { prompts: {}, completions: {}, resources: {} },
    });
    const dir = mkdtempSync(join(tmpdir(), "mcp-prompts-"));
    const service = createMcpService({
      snapshotDir: join(dir, "snapshots"),
      store: createMcpStore({
        dir,
        safeStorage: {
          isEncryptionAvailable: async () => true,
          encryptString: async (v: string) => Buffer.from(v),
          decryptString: async (v: Buffer) => v.toString(),
        },
      }),
    });
    try {
      const server = await service.addServer({
        name: "prompts",
        type: "http",
        url: peer.url,
      });
      const page = await service.listPrompts(server.config.id, dir);
      expect(page.prompts[0]?.name).toBe("review");
      expect(
        (await service.listPrompts(server.config.id, dir, page.nextCursor))
          .prompts[0]?.name
      ).toBe("explain");
      const snapshot = await service.previewPrompt(
        server.config.id,
        "review",
        {},
        dir
      );
      expect(snapshot.kind).toBe("prompt");
      expect(
        service.resolveResourceAttachments([snapshot.ref], dir)[0]?.content
      ).toBe("[user]\nprompt fixture");
      expect(() =>
        service.resolveResourceAttachments([snapshot.ref], join(dir, "other"))
      ).toThrow(/工作区/);
      expect(
        (await service.previewPrompt(server.config.id, "review", {}, dir))
          .content
      ).toContain("prompt fixture");
      await service.setResourcesEnabled(server.config.id, false);
      expect(
        (
          await service.completeArgument(
            server.config.id,
            { type: "ref/prompt", name: "review" },
            { name: "topic", value: "a" },
            {},
            dir
          )
        ).values.length
      ).toBeGreaterThan(0);
      await service.setPromptsEnabled(server.config.id, false);
      expect(() =>
        service.resolveResourceAttachments([snapshot.ref], dir)
      ).toThrow(/禁用/);
      await expect(
        service.previewPrompt(server.config.id, "review", {}, dir)
      ).rejects.toThrow(/禁用/);
      await expect(
        service.completeArgument(
          server.config.id,
          { type: "ref/prompt", name: "review" },
          { name: "topic", value: "a" },
          {},
          dir
        )
      ).rejects.toThrow(/禁用/);
      expect(
        service.taskTools([], dir).some((t) => /prompt/.test(t.name))
      ).toBe(false);
    } finally {
      await service.shutdown();
      await peer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

it.each(["legacy", "modern"])(
  "%s prompt preview rejects unsupported and oversized content and retains immutable snapshots",
  async (era) => {
    let messages: unknown[] = [
      { role: "user", content: { type: "text", text: "original" } },
    ];
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { prompts: {} },
      promptMessages: () => messages,
    });
    const dir = mkdtempSync(join(tmpdir(), "prompt-content-"));
    const create = () =>
      createMcpService({
        snapshotDir: join(dir, "missing", "snapshots"),
        store: createMcpStore({
          dir,
          safeStorage: {
            isEncryptionAvailable: async () => true,
            encryptString: async (v: string) => Buffer.from(v),
            decryptString: async (v: Buffer) => v.toString(),
          },
        }),
      });
    let service = create();
    try {
      const server = await service.addServer({
        name: "prompts",
        type: "http",
        url: peer.url,
      });
      const pinned = await service.previewPrompt(
        server.config.id,
        "review",
        {},
        dir
      );
      const queuePath = join(dir, "queues", "tasks.db");
      let inputs = createSqliteInputQueueStore(queuePath),
        starts = createSqliteTaskQueueStore(queuePath);
      const entry = {
        text: "use selected prompt",
        mentionPaths: [],
        providerProfileId: "profile",
        model: null,
        thinkingEffort: "low" as const,
        approvalMode: "ask" as const,
        createdAt: "2026-12-12T00:00:00Z",
        mcpResourceRefs: [pinned.ref],
      };
      inputs.append("task", { ...entry, id: "input" });
      starts.append({ ...entry, taskId: "task" });
      inputs.close();
      starts.close();
      messages = [
        {
          role: "assistant",
          content: {
            type: "resource",
            resource: {
              uri: "file:///reference",
              mimeType: "text/plain",
              text: "embedded",
            },
          },
        },
      ];
      expect(
        (await service.previewPrompt(server.config.id, "review", {}, dir))
          .content
      ).toContain("embedded");
      messages = [
        {
          role: "user",
          content: { type: "image", mimeType: "image/png", data: "AA==" },
        },
      ];
      await expect(
        service.previewPrompt(server.config.id, "review", {}, dir)
      ).rejects.toThrow(/不支持/);
      messages = [
        {
          role: "user",
          content: { type: "text", text: "a".repeat(1024 * 1024 + 1) },
        },
      ];
      await expect(
        service.previewPrompt(server.config.id, "review", {}, dir)
      ).rejects.toThrow(/预算/);
      await service.shutdown();
      service = create();
      await service.startup();
      expect(service.resourceSnapshot(pinned.ref, dir).content).toBe(
        "[user]\noriginal"
      );
      inputs = createSqliteInputQueueStore(queuePath);
      starts = createSqliteTaskQueueStore(queuePath);
      try {
        for (const refs of [
          inputs.list("task")[0]!.mcpResourceRefs!,
          starts.list()[0]!.mcpResourceRefs!,
        ])
          expect(
            service.resolveResourceAttachments(refs, dir)[0]!.content
          ).toBe("[user]\noriginal");
      } finally {
        inputs.close();
        starts.close();
      }
    } finally {
      await service.shutdown();
      await peer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

it.each(["legacy", "modern"])(
  "%s cancelled and replaced prompt operations cannot return an attachable late preview",
  async (era) => {
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { prompts: {} },
      promptMessages: async () => {
        entered();
        await barrier;
        return [
          {
            role: "user",
            content: { type: "text", text: "old account content" },
          },
        ];
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "prompt-late-"));
    const service = createMcpService({
      snapshotDir: join(dir, "snapshots"),
      store: createMcpStore({
        dir,
        safeStorage: {
          isEncryptionAvailable: async () => true,
          encryptString: async (v: string) => Buffer.from(v),
          decryptString: async (v: Buffer) => v.toString(),
        },
      }),
    });
    try {
      const server = await service.addServer({
        name: "prompts",
        type: "http",
        url: peer.url,
      });
      const controller = new AbortController();
      controller.abort();
      await expect(
        service.previewPrompt(server.config.id, "review", {}, dir, {
          timeout: 2000,
          signal: controller.signal,
        })
      ).rejects.toThrow();
      expect(
        peer.requests.filter(
          (r: { rpc?: { method: string } }) => r.rpc?.method === "prompts/get"
        )
      ).toHaveLength(0);
      const pending = service.previewPrompt(
        server.config.id,
        "review",
        {},
        dir
      );
      const rejected = expect(pending).rejects.toThrow(/变化|取消|失效/);
      await started;
      await service.updateServer(server.config.id, {
        name: "replacement",
        type: "http",
        url: peer.url,
      });
      release();
      await rejected;
    } finally {
      release();
      await service.shutdown();
      await peer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

it("malformed remote prompt descriptions are rejected before reaching the picker", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    capabilities: { prompts: {} },
    promptDefinitions: [{ name: "bad", description: { malformed: true } }],
  });
  const dir = mkdtempSync(join(tmpdir(), "prompt-metadata-"));
  const service = createMcpService({
    store: createMcpStore({
      dir,
      safeStorage: {
        isEncryptionAvailable: async () => true,
        encryptString: async (v: string) => Buffer.from(v),
        decryptString: async (v: Buffer) => v.toString(),
      },
    }),
  });
  try {
    const server = await service.addServer({
      name: "prompts",
      type: "http",
      url: peer.url,
    });
    await expect(service.listPrompts(server.config.id, dir)).rejects.toThrow(
      /无效/
    );
  } finally {
    await service.shutdown();
    await peer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
