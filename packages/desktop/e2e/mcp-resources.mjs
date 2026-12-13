import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttpMcpFixture } from "../../agent-core/tests/mcp/fixtures/http-mcp-server.mjs";
import {
  assert,
  launchApp,
  closeApp,
  createProfileInSettings,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";
const peer = await startHttpMcpFixture({
  era: process.argv[2] ?? process.env.MCP_HTTP_ERA ?? "legacy",
  capabilities: { resources: {} },
  resourceMode: "slow",
  resourceDelayMs: 1000,
  resourceText:
    "ORIGINAL RESOURCE VERSION\n" + "long resource content ".repeat(2000),
});
let serverId = "";
const provider = await startMockProvider((ctx, { body }) => {
  const request = JSON.parse(body);
  const lastUser = request.messages
    .filter((message) => message.role === "user")
    .at(-1);
  if (JSON.stringify(lastUser?.content).includes("Disabled resources")) {
    assert(
      !(request.tools ?? []).some((tool) =>
        ["list_mcp_resources", "read_mcp_resource"].includes(tool.function.name)
      ),
      "disabled scoped capability is absent from model inventory"
    );
    ctx.textRound("Resources disabled");
    return;
  }
  const child = request.messages.some(
    (message) =>
      message.role === "system" &&
      JSON.stringify(message.content).includes("CodexLike 的子代理")
  );
  const agent =
    child ||
    request.messages.some(
      (message) =>
        message.role === "user" &&
        JSON.stringify(message.content).includes("Agent resource")
    );
  const toolMessages = request.messages.filter(
    (message) => message.role === "tool"
  );
  if (agent) {
    if (!toolMessages.some((message) => message.tool_call_id === "discover")) {
      ctx.toolCallRound("discover", "list_mcp_resources", {});
      return;
    }
    if (
      !toolMessages.some((message) => message.tool_call_id === "resource-read")
    ) {
      ctx.toolCallRound("resource-read", "read_mcp_resource", {
        serverId,
        uri: "fixture://one",
      });
      return;
    }
    const read = toolMessages.find(
      (message) => message.tool_call_id === "resource-read"
    );
    assert(
      JSON.stringify(read.content).includes("ORIGINAL RESOURCE VERSION"),
      "main and child read scoped resource"
    );
    const rawRead =
      typeof read.content === "string"
        ? read.content
        : JSON.stringify(read.content);
    const snapshotRef = rawRead.match(
      /read_tool_result\(\{"ref":"([^"]+)"/
    )?.[1];
    assert(
      snapshotRef,
      "resource text projection carries original-result snapshot reference"
    );
    if (
      !toolMessages.some(
        (message) => message.tool_call_id === "resource-snapshot"
      )
    ) {
      ctx.toolCallRound("resource-snapshot", "read_tool_result", {
        ref: snapshotRef,
        offset: 8192,
      });
      return;
    }
    const snapshotPage = JSON.parse(
      toolMessages.find(
        (message) => message.tool_call_id === "resource-snapshot"
      ).content
    );
    assert(
      snapshotPage.ref === snapshotRef &&
        snapshotPage.text.includes("long resource content"),
      "main and child can reread only their original snapshot pages"
    );
    if (
      !child &&
      !toolMessages.some((message) => message.tool_call_id === "delegate")
    ) {
      ctx.toolCallRound("delegate", "spawn_subagent", {
        task: "Agent resource: discover and read the MCP text resource",
      });
      return;
    }
    ctx.textRound(
      child ? "Resource child complete" : "Resource agents complete"
    );
    return;
  }
  assert(
    JSON.stringify(request.messages).includes("ORIGINAL RESOURCE VERSION"),
    "explicit send includes selected resource snapshot"
  );
  const input = request.messages.find(
    (message) =>
      message.role === "user" &&
      typeof message.content === "string" &&
      message.content.includes("ORIGINAL RESOURCE VERSION")
  );
  const ref = input.content.match(/"ref":"([^"]+)"/)?.[1];
  if (!toolMessages.length && ref) {
    ctx.toolCallRound("input-snapshot", "read_tool_result", {
      ref,
      offset: 8192,
    });
    return;
  }
  ctx.textRound("Resources received");
});
const homeDir = mkdtempSync(join(tmpdir(), "mcp-resources-e2e-"));
mkdirSync(join(homeDir, "workspace"));
writeFileSync(
  join(homeDir, "workspace", ".mcp.json"),
  JSON.stringify({ mcpServers: { docs: { type: "http", url: peer.url } } })
);
let app;
try {
  let launched = await launchApp({ homeDir });
  app = launched.app;
  let window = launched.window;
  await window.getByTestId("settings-open").click();
  await createProfileInSettings(window, {
    name: "Mock",
    baseURL: `http://127.0.0.1:${provider.port}/v1`,
    apiKey: "sk-e2e",
    models: ["mock-model"],
  });
  await window.getByTestId("settings-back").click();
  await prepareDraft(window);
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
  assert(
    peer.requests.length === 0,
    "untrusted workspace resources never connect before first-message trust"
  );
  await window.getByTestId("mcp-workspace-accept").click();
  serverId = await window.evaluate(
    async (path) =>
      (await window.codexlike.mcp.overview(path)).servers.find(
        (server) => server.source === "workspace"
      ).config.id,
    join(homeDir, "workspace")
  );
  await window.getByTestId("settings-back").click();
  const isolated = await window.evaluate(
    async ({ id, path }) => {
      try {
        await window.codexlike.mcp.resources(
          { workspacePath: path },
          id,
          undefined,
          crypto.randomUUID()
        );
        return false;
      } catch {
        return true;
      }
    },
    { id: serverId, path: join(homeDir, "other") }
  );
  assert(
    isolated,
    "workspace resource server cannot be discovered from another workspace"
  );
  await window.getByTestId("mcp-resources-open").click();
  await window
    .getByTestId("mcp-resource-server")
    .selectOption({ label: "docs · 工作区" });
  await window.getByTestId("mcp-resource-attach").first().click();
  await window.getByTestId("mcp-resource-cancel").click();
  assert(
    (await window.getByTestId("mcp-resource-attached").count()) === 0,
    "cancelled UI resource read cannot add late input"
  );
  assert(
    provider.seenBodies.length === 0,
    "cancelled selection never calls model"
  );
  const cancelledReads = peer.requests.filter(
    (request) => request.rpc?.method === "resources/read"
  ).length;
  await window.getByTestId("mcp-resource-attach").first().click();
  await window.getByTestId("mcp-resource-attached").first().waitFor();
  assert(
    provider.seenBodies.length === 0,
    "attaching before first message must never call model"
  );
  await closeApp(app);
  app = undefined;
  launched = await launchApp({ homeDir });
  app = launched.app;
  window = launched.window;
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .waitFor({ timeout: 20000 });
  assert(
    provider.seenBodies.length === 0,
    "restart restores unsent resource selection without model calls"
  );
  await window.getByTestId("mcp-resources-open").click();
  await window.getByTestId("mcp-resource-next").click();
  await window.getByText("Second", { exact: true }).first().waitFor();
  await window.getByTestId("mcp-resource-close").click();
  await window.getByTestId("composer-input").fill("Review resource");
  await window.getByTestId("composer-send").click();
  await window
    .getByText("Resources received", { exact: true })
    .first()
    .waitFor({ timeout: 20000 });
  await window
    .getByTestId("mcp-resource-message")
    .first()
    .locator("summary")
    .click();
  await window
    .getByTestId("mcp-resource-message")
    .first()
    .getByText("ORIGINAL RESOURCE VERSION", { exact: false })
    .first()
    .waitFor();
  await window.getByTestId("composer-input").fill("Agent resource");
  await window.getByTestId("composer-send").click();
  await window
    .getByText("Resource agents complete", { exact: true })
    .first()
    .waitFor({ timeout: 60000 });
  assert(
    (await window.getByTestId("interaction-panel").count()) === 0,
    "readonly resource operations do not ask for execution approval"
  );
  assert(
    peer.requests.filter((request) => request.rpc?.method === "resources/read")
      .length ===
      cancelledReads + 3,
    "snapshot paging never rereads remote text"
  );
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
  await window.getByTestId("mcp-manage").click();
  await window.getByTestId("mcp-resources-toggle").uncheck();
  await window.getByTestId("mcp-manage-close").click();
  await window.getByTestId("settings-back").click();
  const denied = await window.evaluate(async (id) => {
    const task = (await window.codexlike.tasks.list())[0];
    try {
      await window.codexlike.mcp.resources(
        { taskId: task.id },
        id,
        undefined,
        crypto.randomUUID()
      );
      return false;
    } catch (error) {
      return String(error).includes("禁用");
    }
  }, serverId);
  assert(denied, "renderer cannot bypass scoped resource disable");
  await window.getByTestId("composer-input").fill("Disabled resources");
  await window.getByTestId("composer-send").click();
  await window
    .getByText("Resources disabled", { exact: true })
    .first()
    .waitFor({ timeout: 20000 });
  const reads = peer.requests.filter(
    (r) => r.rpc?.method === "resources/read"
  ).length;
  await closeApp(app);
  app = undefined;
  launched = await launchApp({ homeDir });
  app = launched.app;
  window = launched.window;
  await window.getByTestId("task-item").first().click();
  await window
    .getByTestId("mcp-resource-message")
    .first()
    .locator("summary")
    .click();
  await window
    .getByTestId("mcp-resource-message")
    .first()
    .getByText("ORIGINAL RESOURCE VERSION", { exact: false })
    .first()
    .waitFor();
  assert(
    peer.requests.filter((r) => r.rpc?.method === "resources/read").length ===
      reads,
    "restart review uses immutable local snapshot"
  );
  console.log("MCP resource input and restart passed");
} finally {
  if (app) await closeApp(app);
  provider.server.close();
  await peer.close();
  rmSync(homeDir, { recursive: true, force: true });
}
