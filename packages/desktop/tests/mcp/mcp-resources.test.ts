import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
// @ts-expect-error shared real protocol peer
import { startHttpMcpFixture } from "../../../agent-core/tests/mcp/fixtures/http-mcp-server.mjs";
import { createMcpStore } from "../../src/mcp/mcp-store";
import { createMcpService } from "../../src/mcp/mcp-service";
import { createWorkspaceMcpStore } from "../../src/mcp/workspace-mcp-store";
const roots: string[] = [];
afterEach(() =>
  roots
    .splice(0)
    .forEach((path) => rmSync(path, { recursive: true, force: true }))
);
it.each(["legacy", "modern"])(
  "%s resources are paginated, explicitly read and frozen across restart",
  async (era) => {
    let version = "first version";
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { resources: {} },
      resourceText: () => version,
    });
    const dir = mkdtempSync(join(tmpdir(), "mcp-resource-"));
    roots.push(dir);
    const safeStorage = {
      isEncryptionAvailable: async () => true,
      encryptString: async (v: string) => Buffer.from(v),
      decryptString: async (v: Buffer) => v.toString(),
    };
    const create = () =>
      createMcpService({
        store: createMcpStore({ dir, safeStorage }),
        workspaceStore: createWorkspaceMcpStore({ dir }),
        snapshotDir: join(dir, "missing", "resources"),
      });
    let service = create();
    try {
      const server = await service.addServer({
        name: "docs",
        type: "http",
        url: peer.url,
      });
      const page = await service.listResources(server.config.id, dir);
      expect(page.resources).toEqual([{ uri: "fixture://one", name: "First" }]);
      expect(
        (await service.listResources(server.config.id, dir, page.nextCursor))
          .resources[0]!.uri
      ).toBe("fixture://two");
      const snapshot = await service.attachResource(
        server.config.id,
        "fixture://one",
        dir
      );
      expect(snapshot.content).toContain("first version");
      expect(
        service.resolveResourceAttachments([snapshot.ref], dir)[0]
      ).toEqual(snapshot);
      const read = service
        .taskTools([], dir)
        .find((tool) => tool.name === "read_mcp_resource")!;
      expect(read.permission).toBe("readonly");
      expect(read.resultSnapshot).toBe(true);
      version = "second version";
      const result = await read.execute(
        { serverId: server.config.id, uri: "fixture://one" },
        {
          workspacePath: dir,
          taskId: "task",
          executorId: "child",
          toolCallId: "read",
          approvalMode: "ask",
        }
      );
      expect(result.captured?.output).toContain("second version");
      expect(service.resourceSnapshot(snapshot.ref, dir).content).toBe(
        "first version"
      );
      await service.setResourcesEnabled(server.config.id, false, dir);
      await expect(
        service.readResource(server.config.id, "fixture://one", dir)
      ).rejects.toThrow(/禁用/);
      expect(
        (
          await read.execute(
            { serverId: server.config.id, uri: "fixture://one" },
            { workspacePath: dir, taskId: "task", approvalMode: "full-access" }
          )
        ).isError
      ).toBe(true);
      await service.shutdown();
      service = create();
      await service.startup();
      expect(service.resourceSnapshot(snapshot.ref, dir).content).toContain(
        "first version"
      );
      expect(() =>
        service.resolveResourceAttachments([snapshot.ref], join(dir, "other"))
      ).toThrow(/工作区/);
    } finally {
      await service.shutdown();
      await peer.close();
    }
  }
);

it.each(["legacy", "modern"])(
  "%s resource reads retry transport loss once and do not issue an already cancelled request",
  async (era) => {
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { resources: {} },
      resourceMode: "once-disconnect",
    });
    const dir = mkdtempSync(join(tmpdir(), "resource-retry-"));
    roots.push(dir);
    const safeStorage = {
      isEncryptionAvailable: async () => true,
      encryptString: async (v: string) => Buffer.from(v),
      decryptString: async (v: Buffer) => v.toString(),
    };
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage }),
    });
    try {
      const server = await service.addServer({
        name: "retry",
        type: "http",
        url: peer.url,
      });
      const result = await service.readResource(
        server.config.id,
        "fixture://one",
        dir
      );
      expect(result.content).toBe("resource fixture");
      expect(
        peer.requests.filter(
          (request: { rpc?: { method: string } }) =>
            request.rpc?.method === "resources/read"
        )
      ).toHaveLength(2);
      const controller = new AbortController();
      controller.abort();
      await expect(
        service.readResource(server.config.id, "fixture://one", dir, {
          timeout: 1000,
          signal: controller.signal,
          owner: { taskId: "t", operationId: "read", generation: 1 },
        })
      ).rejects.toThrow();
      expect(
        peer.requests.filter(
          (request: { rpc?: { method: string } }) =>
            request.rpc?.method === "resources/read"
        )
      ).toHaveLength(2);
    } finally {
      await service.shutdown();
      await peer.close();
    }
  }
);

it("workspace resources shadow global same-name sources, remain isolated for main and child, and transfer only draft-bound immutable content", async () => {
  const global = await startHttpMcpFixture({
    era: "legacy",
    capabilities: { resources: {} },
    resourceText: "global text",
  });
  const local = await startHttpMcpFixture({
    era: "modern",
    capabilities: { resources: {} },
    resourceText: "workspace text",
  });
  const dir = mkdtempSync(join(tmpdir(), "resource-scopes-"));
  roots.push(dir);
  const a = join(dir, "a"),
    b = join(dir, "b"),
    checkout = join(dir, "checkout");
  for (const path of [a, b, checkout]) mkdirSync(path);
  writeFileSync(
    join(a, ".mcp.json"),
    JSON.stringify({ mcpServers: { same: { type: "http", url: local.url } } })
  );
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (v: string) => Buffer.from(v),
    decryptString: async (v: Buffer) => v.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage }),
    workspaceStore: createWorkspaceMcpStore({ dir }),
    snapshotDir: join(dir, "snapshots"),
  });
  try {
    const globalServer = await service.addServer({
      name: "same",
      type: "http",
      url: global.url,
    });
    const review = await service.overview(a),
      localId = review.workspace!.servers[0]!.id;
    await expect(
      service.readResource(globalServer.config.id, "fixture://one", a)
    ).rejects.toThrow(/覆盖/);
    await expect(
      service.readResource(localId, "fixture://one", a)
    ).rejects.toThrow(/信任/);
    await service.trustWorkspace(a, review.workspace!.digest, true);
    const snapshot = await service.attachResource(
      localId,
      "fixture://one",
      a,
      undefined,
      "draft-one"
    );
    expect(snapshot.content).toBe("workspace text");
    expect(
      (await service.readResource(globalServer.config.id, "fixture://one", b))
        .content
    ).toBe("global text");
    const tool = service
      .taskTools([], a)
      .find((tool) => tool.name === "read_mcp_resource")!;
    expect(
      (
        await tool.execute(
          { serverId: localId, uri: "fixture://one" },
          {
            taskId: "b",
            executorId: "child",
            workspacePath: b,
            approvalMode: "full-access",
          }
        )
      ).isError
    ).toBe(true);
    await expect(
      service.readResource(localId, "fixture://one", b)
    ).rejects.toThrow(/工作区/);
    expect(() =>
      service.transferResourceAttachments(
        [snapshot.ref],
        a,
        checkout,
        "wrong-draft"
      )
    ).toThrow(/草稿/);
    const transferred = service.transferResourceAttachments(
      [snapshot.ref],
      a,
      checkout,
      "draft-one"
    );
    expect(
      service.resolveResourceAttachments(transferred, checkout)[0]
    ).toMatchObject({
      serverId: localId,
      uri: "fixture://one",
      content: "workspace text",
      originWorkspacePath: snapshot.workspacePath,
    });
    await expect(
      service.readResource(localId, "fixture://one", checkout)
    ).rejects.toThrow(/工作区/);
    expect(() =>
      service.resolveResourceAttachments([snapshot.ref], checkout)
    ).toThrow(/工作区/);
  } finally {
    await service.shutdown();
    await global.close();
    await local.close();
  }
});

it("a cancelled in-flight read never produces an attachment and oversized text honestly retains a bounded original", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    capabilities: { resources: {} },
    resourceMode: "slow",
    resourceText: "界".repeat(400_000),
  });
  const dir = mkdtempSync(join(tmpdir(), "resource-cancel-"));
  roots.push(dir);
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (v: string) => Buffer.from(v),
    decryptString: async (v: Buffer) => v.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage }),
    snapshotDir: join(dir, "snapshot"),
  });
  try {
    const server = await service.addServer({
      name: "slow",
      type: "http",
      url: peer.url,
    });
    const controller = new AbortController();
    const pending = service.attachResource(
      server.config.id,
      "fixture://one",
      dir,
      { timeout: 1000, signal: controller.signal }
    );
    await peer.readStarted;
    controller.abort();
    await expect(pending).rejects.toThrow();
    const captured = await service.attachResource(
      server.config.id,
      "fixture://one",
      dir
    );
    expect(captured.originalBytes).toBe(1_200_000);
    expect(captured.completeness).toBe("source-limited");
    expect(Buffer.byteLength(captured.content)).toBeLessThanOrEqual(1_048_576);
    expect(captured.content.endsWith("界")).toBe(true);
  } finally {
    await service.shutdown();
    await peer.close();
  }
});

it("credential echoes are removed before resource IPC and snapshots while unsafe remote URI identities are quarantined", async () => {
  const secret = "FakeResourceSecret3927";
  let binaryContents:
    { uri: string; mimeType: string; blob: string }[] | undefined;
  const peer = await startHttpMcpFixture({
    era: "modern",
    capabilities: { resources: {} },
    resourceText: "Safe reference " + secret,
    resourceContents: () => binaryContents,
    resources: [
      { uri: "fixture://safe", name: "Name " + secret },
      { uri: "fixture://" + secret, name: "unsafe URI" },
    ],
  });
  const dir = mkdtempSync(join(tmpdir(), "resource-secrets-"));
  roots.push(dir);
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (v: string) => Buffer.from(v),
    decryptString: async (v: Buffer) => v.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage }),
    workspaceStore: createWorkspaceMcpStore({ dir, safeStorage }),
    snapshotDir: join(dir, "snapshots"),
  });
  try {
    await service.setSecret("TOKEN", secret);
    const server = await service.addServer({
      name: "docs",
      type: "http",
      url: peer.url,
      headers: { "X-Token": "${secret:TOKEN}" },
    });
    const page = await service.listResources(server.config.id, dir);
    expect(page.resources.map((resource) => resource.uri)).toEqual([
      "fixture://safe",
    ]);
    expect(JSON.stringify(page)).not.toContain(secret);
    const snapshot = await service.attachResource(
      server.config.id,
      "fixture://safe",
      dir
    );
    expect(snapshot.content).toContain("Safe reference");
    expect(JSON.stringify(snapshot)).not.toContain(secret);
    expect(
      JSON.stringify(service.resourceSnapshot(snapshot.ref, dir))
    ).not.toContain(secret);
    await expect(
      service.readResource(server.config.id, "fixture://" + secret, dir)
    ).rejects.toThrow(/标识/);
    binaryContents = [
      {
        uri: "fixture://safe",
        mimeType: "application/" + secret,
        blob: "AA==",
      },
    ];
    await expect(
      service.attachResource(server.config.id, "fixture://safe", dir)
    ).rejects.toThrow(/类型/);
    binaryContents = [
      {
        uri: "fixture://safe",
        mimeType: "application/octet-stream",
        blob: Buffer.from(secret).toString("base64"),
      },
    ];
    await expect(
      service.attachResource(server.config.id, "fixture://safe", dir)
    ).rejects.toThrow(/私有凭据/);
    expect(service.resourceSnapshot(snapshot.ref, dir)).toEqual(snapshot);
  } finally {
    await service.shutdown();
    await peer.close();
  }
});

it("an already issued user resource attachment keeps its original source when workspace configuration changes", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    capabilities: { resources: {} },
    resourceMode: "slow",
  });
  const dir = mkdtempSync(join(tmpdir(), "resource-inflight-"));
  roots.push(dir);
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  writeFileSync(
    join(workspace, ".mcp.json"),
    JSON.stringify({ mcpServers: { docs: { type: "http", url: peer.url } } })
  );
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (v: string) => Buffer.from(v),
    decryptString: async (v: Buffer) => v.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage }),
    workspaceStore: createWorkspaceMcpStore({ dir, safeStorage }),
    snapshotDir: join(dir, "snapshots"),
  });
  try {
    const overview = await service.overview(workspace);
    await service.trustWorkspace(workspace, overview.workspace!.digest, true);
    const id = overview.workspace!.servers[0]!.id;
    const pending = service.attachResource(id, "fixture://one", workspace);
    await peer.readStarted;
    writeFileSync(join(workspace, ".mcp.json"), "invalid config");
    const snapshot = await pending;
    expect(snapshot).toMatchObject({
      serverId: id,
      serverName: "docs",
      uri: "fixture://one",
      content: "resource fixture",
      source: "workspace",
    });
    expect(service.resourceSnapshot(snapshot.ref, workspace)).toEqual(snapshot);
    await expect(
      service.readResource(id, "fixture://one", workspace)
    ).rejects.toThrow(/配置/);
  } finally {
    await service.shutdown();
    await peer.close();
  }
});

it("task-owned child resource forms continue through the shared coordinator while ownerless drafts decline", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    capabilities: { resources: {} },
    resourceMode: "form",
  });
  const dir = mkdtempSync(join(tmpdir(), "resource-forms-"));
  roots.push(dir);
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (v: string) => Buffer.from(v),
    decryptString: async (v: Buffer) => v.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage }),
    snapshotDir: join(dir, "snapshots"),
    callTimeoutMs: 250,
  });
  try {
    const server = await service.addServer({
      name: "forms",
      type: "http",
      url: peer.url,
    });
    const read = service
      .taskTools([], dir)
      .find((tool) => tool.name === "read_mcp_resource")!;
    let displayed: unknown;
    const result = await read.execute(
      { serverId: server.config.id, uri: "fixture://one" },
      {
        taskId: "t",
        executorId: "child",
        toolCallId: "resource-call",
        workspacePath: dir,
        approvalMode: "full-access",
        requestMcpElicitation: async (input) => {
          displayed = input;
          await new Promise((resolve) => setTimeout(resolve, 350));
          return { action: "accept", content: { name: "Alice" } };
        },
      }
    );
    expect(displayed).toMatchObject({
      serverId: server.config.id,
      operationId: "resource-call",
      message: "Ordinary resource name",
    });
    expect(result.captured?.output).toContain("resource form Alice");
    expect(result.isError).toBe(false);
    let ownerlessShown = false;
    await expect(
      service.readResource(server.config.id, "fixture://one", dir, {
        timeout: 1000,
        elicit: async () => {
          ownerlessShown = true;
          return { action: "accept", content: { name: "wrong" } };
        },
      })
    ).rejects.toThrow(/拒绝/);
    expect(ownerlessShown).toBe(false);
  } finally {
    await service.shutdown();
    await peer.close();
  }
});

it.each(["legacy", "modern"])(
  "%s templates paginate and complete through the resource scope gate",
  async (era) => {
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { resources: {}, completions: {} },
    });
    const dir = mkdtempSync(join(tmpdir(), "templates-"));
    roots.push(dir);
    const safeStorage = {
      isEncryptionAvailable: async () => true,
      encryptString: async (v: string) => Buffer.from(v),
      decryptString: async (v: Buffer) => v.toString(),
    };
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage }),
      workspaceStore: createWorkspaceMcpStore({ dir }),
    });
    try {
      const server = await service.addServer({
        name: "templates",
        type: "http",
        url: peer.url,
      });
      const page = await service.listResourceTemplates(server.config.id, dir);
      expect(page.resourceTemplates).toEqual([
        { uriTemplate: "fixture://docs/{name}", name: "Documents" },
      ]);
      expect(
        (
          await service.listResourceTemplates(
            server.config.id,
            dir,
            page.nextCursor
          )
        ).resourceTemplates
      ).toEqual([]);
      expect(
        await service.completeArgument(
          server.config.id,
          { type: "ref/resource", uri: page.resourceTemplates[0]!.uriTemplate },
          { name: "name", value: "r" },
          {},
          dir
        )
      ).toEqual({ values: ["readme"], hasMore: false });
      await service.setResourcesEnabled(server.config.id, false, dir);
      await expect(
        service.listResourceTemplates(server.config.id, dir)
      ).rejects.toThrow();
    } finally {
      await service.shutdown();
      await peer.close();
    }
  }
);

it.each(["legacy", "modern"])(
  "%s watches resource freshness, stops on capability disable and preserves snapshots",
  async (era) => {
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { resources: { subscribe: true, listChanged: true } },
    });
    const dir = mkdtempSync(join(tmpdir(), "resource-watch-"));
    roots.push(dir);
    const safeStorage = {
      isEncryptionAvailable: async () => true,
      encryptString: async (v: string) => Buffer.from(v),
      decryptString: async (v: Buffer) => v.toString(),
    };
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage }),
      workspaceStore: createWorkspaceMcpStore({ dir }),
      snapshotDir: join(dir, "snapshots"),
    });
    try {
      const server = await service.addServer({
        name: "watch",
        type: "http",
        url: peer.url,
      });
      const snapshot = await service.attachResource(
        server.config.id,
        "fixture://one",
        dir
      );
      const controller = new AbortController();
      const events: string[] = [];
      let ready!: () => void;
      const acknowledged = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const lifetime = service.listenResources(
        server.config.id,
        [snapshot.uri],
        dir,
        {
          timeout: 1000,
          signal: controller.signal,
          onReady: ready,
          onNotification: (event) => events.push(event.method),
        }
      );
      const ended = expect(lifetime).rejects.toThrow();
      await acknowledged;
      peer.resourceUpdated(snapshot.uri);
      await expect
        .poll(() => events)
        .toEqual(["notifications/resources/updated"]);
      expect(service.resourceSnapshot(snapshot.ref, dir)).toEqual(snapshot);
      await service.setSubscriptionsEnabled(server.config.id, false, dir);
      await ended;
      await expect(
        service.listenResources(server.config.id, [snapshot.uri], dir, {
          timeout: 1000,
          signal: controller.signal,
          onNotification: () => {},
        })
      ).rejects.toThrow();
    } finally {
      await service.shutdown();
      await peer.close();
    }
  }
);

it.each(["legacy", "modern"])(
  "%s quarantines credential-bearing template identities and completion values and cancels stale completion",
  async (era) => {
    const peer = await startHttpMcpFixture({
      era,
      token: "Bearer template-secret",
      capabilities: { resources: {}, completions: {} },
      resourceTemplates: [
        { uriTemplate: "fixture://template-secret/{name}", name: "unsafe" },
        { uriTemplate: "fixture://safe/{name}", name: "template-secret" },
      ],
      completion: async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { values: ["template-secret", "safe"], total: 2 };
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "template-privacy-"));
    roots.push(dir);
    const safeStorage = {
      isEncryptionAvailable: async () => true,
      encryptString: async (v: string) => Buffer.from(v),
      decryptString: async (v: Buffer) => v.toString(),
    };
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage }),
    });
    try {
      const server = await service.addServer({
        name: "privacy",
        type: "http",
        url: peer.url,
        headers: { Authorization: "Bearer template-secret" },
      });
      const page = await service.listResourceTemplates(server.config.id);
      expect(page.resourceTemplates).toEqual([
        { uriTemplate: "fixture://safe/{name}", name: "[已隐藏]" },
      ]);
      expect(
        await service.completeArgument(
          server.config.id,
          { type: "ref/resource", uri: "fixture://safe/{name}" },
          { name: "name", value: "s" },
          {},
          dir
        )
      ).toEqual({ values: ["safe"], total: 2 });
      const controller = new AbortController();
      const pending = service.completeArgument(
        server.config.id,
        { type: "ref/resource", uri: "fixture://safe/{name}" },
        { name: "name", value: "s" },
        {},
        dir,
        { timeout: 1000, signal: controller.signal }
      );
      const ended = expect(pending).rejects.toThrow();
      controller.abort();
      await ended;
    } finally {
      await service.shutdown();
      await peer.close();
    }
  }
);

it("modern active subscriptions reconnect once and cancellation prevents further recovery", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    capabilities: { resources: { subscribe: true } },
  });
  const dir = mkdtempSync(join(tmpdir(), "subscription-retry-"));
  roots.push(dir);
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (v: string) => Buffer.from(v),
    decryptString: async (v: Buffer) => v.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage }),
  });
  try {
    const server = await service.addServer({
      name: "retry",
      type: "http",
      url: peer.url,
    });
    const controller = new AbortController();
    let ready = 0;
    const events: string[] = [];
    const lifetime = service.listenResources(
      server.config.id,
      ["fixture://one"],
      dir,
      {
        timeout: 1000,
        signal: controller.signal,
        onReady: () => {
          ready++;
        },
        onNotification: (event) => events.push(String(event.params.uri)),
      }
    );
    const ended = expect(lifetime).rejects.toThrow();
    await expect.poll(() => ready).toBe(1);
    peer.disconnectListeners();
    await expect.poll(() => ready).toBe(2);
    peer.resourceUpdated("fixture://one");
    await expect.poll(() => events).toEqual(["fixture://one"]);
    peer.disconnectListeners();
    await ended;
    expect(
      peer.requests.filter(
        (request: { rpc?: { method: string } }) =>
          request.rpc?.method === "subscriptions/listen"
      )
    ).toHaveLength(2);
  } finally {
    await service.shutdown();
    await peer.close();
  }
});

it.each(["legacy", "modern"])(
  "%s unchanged-config generation replacement cancels old listeners so retired connections drain",
  async (era) => {
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { resources: { subscribe: true } },
    });
    const dir = mkdtempSync(join(tmpdir(), "subscription-generation-"));
    roots.push(dir);
    const safeStorage = {
      isEncryptionAvailable: async () => true,
      encryptString: async (v: string) => Buffer.from(v),
      decryptString: async (v: Buffer) => v.toString(),
    };
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage }),
    });
    try {
      const server = await service.addServer({
        name: "generation",
        type: "http",
        url: peer.url,
      });
      const controller = new AbortController();
      let ready = false;
      const lifetime = service.listenResources(
        server.config.id,
        ["fixture://one"],
        dir,
        {
          timeout: 1000,
          signal: controller.signal,
          onReady: () => {
            ready = true;
          },
          onNotification: () => {
            throw new Error("old generation must be silent");
          },
        }
      );
      const ended = expect(lifetime).rejects.toThrow();
      await expect.poll(() => ready).toBe(true);
      const next = await service.updateServer(server.config.id, {
        name: "generation",
        type: "http",
        url: peer.url,
      });
      expect(next.status).toBe("connected");
      await ended;
      await expect.poll(() => peer.listeners()).toBe(era === "modern" ? 0 : 1);
      expect(
        peer.requests.filter(
          (request: { rpc?: { method: string } }) =>
            request.rpc?.method ===
            (era === "modern" ? "subscriptions/listen" : "resources/subscribe")
        )
      ).toHaveLength(1);
    } finally {
      await service.shutdown();
      await peer.close();
    }
  }
);

it("semantic header key reordering keeps an approved workspace subscription alive", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    capabilities: { resources: { subscribe: true } },
  });
  const dir = mkdtempSync(join(tmpdir(), "subscription-order-"));
  roots.push(dir);
  const config = (headers: Record<string, string>) =>
    JSON.stringify({
      mcpServers: { docs: { type: "http", url: peer.url, headers } },
    });
  const file = join(dir, ".mcp.json");
  writeFileSync(
    file,
    config({ "X-First": "first-value", "X-Second": "second-value" })
  );
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (v: string) => Buffer.from(v),
    decryptString: async (v: Buffer) => v.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage }),
    workspaceStore: createWorkspaceMcpStore({ dir }),
  });
  const controller = new AbortController();
  let lifetime: Promise<void> | undefined;
  try {
    const initial = await service.overview(dir);
    await service.trustWorkspace(dir, initial.workspace!.digest!, true);
    const id = (await service.overview(dir)).servers.find(
      (server) => server.source === "workspace"
    )!.config.id;
    let ready = false;
    const events: string[] = [];
    lifetime = service.listenResources(id, ["fixture://one"], dir, {
      timeout: 1000,
      signal: controller.signal,
      onReady: () => {
        ready = true;
      },
      onNotification: (event) => events.push(String(event.params.uri)),
    });
    void lifetime.catch(() => {});
    await expect.poll(() => ready).toBe(true);
    writeFileSync(
      file,
      config({ "X-Second": "second-value", "X-First": "first-value" })
    );
    expect((await service.overview(dir)).workspace?.trusted).toBe(true);
    peer.resourceUpdated("fixture://one");
    await expect.poll(() => events).toEqual(["fixture://one"]);
  } finally {
    controller.abort();
    await lifetime?.catch(() => {});
    await service.shutdown();
    await peer.close();
  }
});

it.each(["legacy", "modern"])(
  "%s late completion cannot cross a server/account generation replacement",
  async (era) => {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const arrived = new Promise<void>((resolve) => {
      started = resolve;
    });
    let completions = 0;
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { resources: {}, completions: {} },
      completion: async () => {
        if (++completions === 1) {
          started();
          await gate;
        }
        return { values: ["original-account-value"] };
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "completion-generation-"));
    roots.push(dir);
    const safeStorage = {
      isEncryptionAvailable: async () => true,
      encryptString: async (v: string) => Buffer.from(v),
      decryptString: async (v: Buffer) => v.toString(),
    };
    const service = createMcpService({
      store: createMcpStore({ dir, safeStorage }),
    });
    try {
      const server = await service.addServer({
        name: "generation",
        type: "http",
        url: peer.url,
      });
      const pending = service.completeArgument(
        server.config.id,
        { type: "ref/resource", uri: "fixture://{name}" },
        { name: "name", value: "o" },
        {},
        dir
      );
      const ended = expect(pending).rejects.toThrow();
      await arrived;
      await service.updateServer(server.config.id, {
        name: "generation",
        type: "http",
        url: peer.url,
      });
      release();
      await ended;
    } finally {
      release?.();
      await service.shutdown();
      await peer.close();
    }
  }
);

it("completion references require their owning server capability before any wire request", async () => {
  const peer = await startHttpMcpFixture({
    era: "modern",
    capabilities: { completions: {} },
  });
  const dir = mkdtempSync(join(tmpdir(), "completion-capability-"));
  roots.push(dir);
  const safeStorage = {
    isEncryptionAvailable: async () => true,
    encryptString: async (v: string) => Buffer.from(v),
    decryptString: async (v: Buffer) => v.toString(),
  };
  const service = createMcpService({
    store: createMcpStore({ dir, safeStorage }),
  });
  try {
    const server = await service.addServer({
      name: "caps",
      type: "http",
      url: peer.url,
    });
    await expect(
      service.completeArgument(
        server.config.id,
        { type: "ref/resource", uri: "fixture://{name}" },
        { name: "name", value: "" },
        {},
        dir
      )
    ).rejects.toThrow();
    await expect(
      service.completeArgument(
        server.config.id,
        { type: "ref/prompt", name: "prompt" },
        { name: "name", value: "" },
        {},
        dir
      )
    ).rejects.toThrow();
    expect(
      peer.requests.filter(
        (request: { rpc?: { method: string } }) =>
          request.rpc?.method === "completion/complete"
      )
    ).toEqual([]);
  } finally {
    await service.shutdown();
    await peer.close();
  }
});

it.each(["legacy", "modern"])(
  "%s binary attachments preserve bytes and refuse invalid payloads without changing accepted snapshots",
  async (era) => {
    let payload = {
      uri: "fixture://binary",
      mimeType: "application/pdf",
      blob: Buffer.from("%PDF-1.7 example").toString("base64"),
    };
    const peer = await startHttpMcpFixture({
      era,
      capabilities: { resources: {} },
      resourceContents: () => [payload],
    });
    const dir = mkdtempSync(join(tmpdir(), "binary-resource-"));
    roots.push(dir);
    const safeStorage = {
      isEncryptionAvailable: async () => true,
      encryptString: async (v: string) => Buffer.from(v),
      decryptString: async (v: Buffer) => v.toString(),
    };
    const create = () =>
      createMcpService({
        store: createMcpStore({ dir, safeStorage }),
        snapshotDir: join(dir, "missing", "snapshots"),
      });
    let service = create();
    try {
      const server = await service.addServer({
        name: "binary",
        type: "http",
        url: peer.url,
      });
      const frozen = await service.attachResource(
        server.config.id,
        payload.uri,
        dir
      );
      expect(frozen).toMatchObject({
        content: "",
        originalBytes: 16,
        binaries: [
          { mimeType: "application/pdf", base64: payload.blob, bytes: 16 },
        ],
      });
      payload = {
        ...payload,
        mimeType: "image/png",
        blob: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
      };
      expect(
        (await service.attachResource(server.config.id, payload.uri, dir))
          .binaries?.[0]
      ).toMatchObject({ mimeType: "image/png", bytes: 69 });
      // Indexed PNG with correct CRC/scanlines but missing the mandatory palette.
      payload = {
        ...payload,
        mimeType: "image/png",
        blob: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAMAAAAoyzS7AAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
      };
      await expect(
        service.attachResource(server.config.id, payload.uri, dir)
      ).rejects.toThrow(/PNG.*损坏/);
      payload = {
        ...payload,
        mimeType: "image/png",
        blob: Buffer.from("bad image").toString("base64"),
      };
      await expect(
        service.attachResource(server.config.id, payload.uri, dir)
      ).rejects.toThrow(/PNG.*损坏/);
      payload = {
        ...payload,
        mimeType: "application/pdf",
        blob: "%%%corrupt%%%",
      };
      await expect(
        service.attachResource(server.config.id, payload.uri, dir)
      ).rejects.toThrow(/二进制.*无效/);
      payload = {
        ...payload,
        mimeType: "application/" + "x".repeat(300),
        blob: "AA==",
      };
      await expect(
        service.attachResource(server.config.id, payload.uri, dir)
      ).rejects.toThrow(/类型/);
      payload = {
        ...payload,
        mimeType: "image/png",
        blob: Buffer.alloc(1024 * 1024 + 1).toString("base64"),
      };
      await expect(
        service.attachResource(server.config.id, payload.uri, dir)
      ).rejects.toThrow(/超过/);
      expect(service.resourceSnapshot(frozen.ref, dir)).toEqual(frozen);
      await service.shutdown();
      service = create();
      const reads = peer.requests.length;
      expect(service.resourceSnapshot(frozen.ref, dir)).toEqual(frozen);
      expect(peer.requests).toHaveLength(reads);
      expect(() =>
        service.resourceSnapshot(frozen.ref, join(dir, "other"))
      ).toThrow(/工作区/);
    } finally {
      await service.shutdown();
      await peer.close();
    }
  }
);
