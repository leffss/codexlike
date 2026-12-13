import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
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
  era: process.env.MCP_HTTP_ERA ?? "legacy",
  token: "Bearer electron-http-secret",
  streaming: process.env.MCP_HTTP_SSE === "1",
});
const incompatible = await startHttpMcpFixture({
  era: "modern",
  mode: "future",
});
const provider = await startMockProvider((ctx, { index }) => {
  if (index % 2 === 1)
    ctx.toolCallRound(`http-${index}`, "mcp_remote_echo", {
      text: index === 1 ? "first" : "restarted",
    });
  else
    ctx.textRound(index === 2 ? "HTTP tool complete" : "HTTP restart complete");
});
const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-mcp-http-"));
mkdirSync(join(homeDir, "workspace"));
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
  await window.getByTestId("settings-category-integrations").click();
  await window.getByTestId("mcp-add-server").click();
  await window
    .getByTestId("mcp-form-type")
    .selectOption("http", { timeout: 5000 });
  await window.getByTestId("mcp-form-name").fill("remote");
  await window.getByTestId("mcp-form-url").fill(peer.url);
  await window
    .getByTestId("mcp-form-headers")
    .fill(
      "Authorization=Bearer electron-http-secret\nX-Replace=old\nX-Clear=old\nX-Delete=old"
    );
  await window.getByTestId("mcp-form-submit").click();
  await window
    .getByTestId("mcp-status-remote")
    .getByText("已连接")
    .waitFor({ timeout: 30000 });
  await window
    .getByTestId("mcp-protocol")
    .getByText(
      process.env.MCP_HTTP_ERA === "modern" ? "2026-07-28" : "2025-11-25",
      { exact: false }
    )
    .waitFor();
  assert(
    !JSON.stringify(
      await window.evaluate(() => window.codexlike.mcp.overview())
    ).includes("electron-http-secret"),
    "HTTP view must hide credentials"
  );
  assert(
    !readFileSync(join(homeDir, "mcp-servers.json"), "utf8").includes(
      "electron-http-secret"
    ),
    "Headers encrypted on disk"
  );
  await window.getByTestId("mcp-manage").click();
  await window.getByTestId("mcp-tool-toggle-mcp_remote_echo").uncheck();
  await window.getByText("已禁用").first().waitFor();
  await window.getByTestId("mcp-tool-toggle-mcp_remote_echo").check();
  await window.getByTestId("mcp-edit").click();
  await window.getByTestId("mcp-form-name").fill("remote");
  await window
    .getByTestId("mcp-header-action-X-Replace")
    .selectOption("replace");
  await window.getByTestId("mcp-header-value-X-Replace").fill("new");
  await window.getByTestId("mcp-header-action-X-Clear").selectOption("clear");
  await window.getByTestId("mcp-header-action-X-Delete").selectOption("remove");

  await window.getByTestId("mcp-form-submit").click();
  await window.getByTestId("mcp-server-form").waitFor({ state: "hidden" });
  await window.getByTestId("mcp-status-remote").getByText("已连接").waitFor();
  const editedInitialize = peer.requests
    .filter(
      (r) =>
        r.rpc?.method ===
        (process.env.MCP_HTTP_ERA === "modern"
          ? "server/discover"
          : "initialize")
    )
    .at(-1);
  assert(
    editedInitialize.headers["x-replace"] === "new" &&
      editedInitialize.headers["x-clear"] === "" &&
      editedInitialize.headers["x-delete"] === undefined,
    "HTTP Header edit intents reach the peer"
  );
  if (process.env.MCP_HTTP_ERA === "modern") {
    await window.getByTestId("mcp-add-server").click();
    await window.getByTestId("mcp-form-type").selectOption("http");
    await window.getByTestId("mcp-form-name").fill("incompatible");
    await window.getByTestId("mcp-form-url").fill(incompatible.url);
    await window.getByTestId("mcp-form-submit").click();
    await window
      .getByTestId("mcp-status-incompatible")
      .getByText("连接失败")
      .waitFor();
    await window.getByText("2099-01-01", { exact: false }).first().waitFor();
    assert(
      incompatible.requests.length === 1,
      "Incompatible modern peer never falls back to initialize"
    );
  }
  await window.getByTestId("settings-back").click();
  await prepareDraft(window, { approvalMode: "ask" });
  await window.getByTestId("composer-input").fill("Use HTTP tool");
  await window.getByTestId("composer-send").click();
  const panel = window.getByTestId("interaction-panel");
  await panel.waitFor({ timeout: 20000 });
  assert(peer.calls() === 0, "tool must wait for execution approval");
  await panel.getByTestId("approval-approve").click();
  await window
    .getByTestId("message-assistant")
    .last()
    .getByText("HTTP tool complete")
    .waitFor({ timeout: 20000 });
  const card = window
    .locator('[data-testid="tool-call-card"][data-tool-name="mcp_remote_echo"]')
    .first();
  await card.getByTestId("tool-call-toggle").click();
  await card
    .getByTestId("tool-call-output")
    .getByText("http echo: first")
    .waitFor();
  assert(peer.calls() === 1, "one approved remote operation");
  await closeApp(app);
  app = undefined;
  launched = await launchApp({ homeDir });
  app = launched.app;
  window = launched.window;
  await window.getByTestId("task-item").first().waitFor({ timeout: 20000 });
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
  await window
    .getByTestId("mcp-status-remote")
    .getByText("已连接")
    .waitFor({ timeout: 30000 });
  await window.getByTestId("settings-back").click();
  await window.getByTestId("task-item").first().click();
  const restored = window
    .locator('[data-testid="tool-call-card"][data-tool-name="mcp_remote_echo"]')
    .first();
  await restored.getByTestId("tool-call-toggle").click();
  await restored
    .getByTestId("tool-call-output")
    .getByText("http echo: first")
    .waitFor();
  assert(
    peer.calls() === 1 && provider.seenBodies.length === 2,
    "restart review must not replay tool or model"
  );
  await window.getByTestId("composer-input").fill("Use HTTP after restart");
  await window.getByTestId("composer-send").click();
  await window
    .getByTestId("interaction-panel")
    .getByTestId("approval-approve")
    .click({ timeout: 20000 });
  await window
    .getByTestId("message-assistant")
    .last()
    .getByText("HTTP restart complete")
    .waitFor({ timeout: 20000 });
  assert(peer.calls() === 2, "HTTP call after application restart");
  console.log(
    "[e2e] HTTP settings/edit/toggle, approval, result review and restart passed"
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (app) await closeApp(app);
  await peer.close();
  await incompatible.close();
  provider.server.close();
  rmSync(homeDir, { recursive: true, force: true });
}
