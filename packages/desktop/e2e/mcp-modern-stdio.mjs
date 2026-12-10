import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DESKTOP_DIR } from "./launch-target.mjs";
import {
  assert,
  launchApp,
  closeApp,
  createProfileInSettings,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-modern-stdio-"));
mkdirSync(join(homeDir, "workspace"));
const wireLog = join(homeDir, "stdio-wire.jsonl");
const calls = () =>
  readFileSync(wireLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((r) => r.method === "tools/call");
const fixture = resolve(
  DESKTOP_DIR,
  "../agent-core/tests/mcp/fixtures/modern-stdio-server.mjs"
);
const provider = await startMockProvider((ctx, { index }) => {
  if (index === 1)
    ctx.toolCallRound("modern-stdio", "mcp_modern_echo", {
      text: "approved modern stdio",
    });
  else ctx.textRound("Modern stdio complete");
});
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
  await window.getByTestId("mcp-form-name").fill("modern");
  await window.getByTestId("mcp-form-command").fill(process.execPath);
  await window.getByTestId("mcp-form-args").fill(fixture);
  await window.getByTestId("mcp-form-env").fill(`MCP_WIRE_LOG=${wireLog}`);
  await window.getByTestId("mcp-form-submit").click();
  await window
    .getByTestId("mcp-status-modern")
    .getByText("已连接")
    .waitFor({ timeout: 30000 });
  await window
    .getByTestId("mcp-protocol")
    .getByText("2026-07-28", { exact: false })
    .waitFor();
  await window
    .getByTestId("mcp-protocol")
    .getByText("resources", { exact: false })
    .waitFor();
  await window.getByTestId("settings-back").click();
  await prepareDraft(window, { approvalMode: "ask" });
  await window.getByTestId("composer-input").fill("Call modern stdio");
  await window.getByTestId("composer-send").click();
  const panel = window.getByTestId("interaction-panel");
  await panel.waitFor({ timeout: 20000 });
  assert(calls().length === 0, "Modern stdio waits for execution approval");
  await panel.getByTestId("approval-approve").click();
  await window
    .getByTestId("message-assistant")
    .last()
    .getByText("Modern stdio complete")
    .waitFor({ timeout: 20000 });
  const card = window
    .locator('[data-testid="tool-call-card"][data-tool-name="mcp_modern_echo"]')
    .first();
  await card.getByTestId("tool-call-toggle").click();
  await card
    .getByTestId("tool-call-output")
    .getByText("stdio echo: approved modern stdio")
    .waitFor();
  assert(calls().length === 1, "Modern stdio approved once");
  await closeApp(app);
  app = undefined;
  launched = await launchApp({ homeDir });
  app = launched.app;
  window = launched.window;
  await window.getByTestId("task-item").first().waitFor({ timeout: 20000 });
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
  await window
    .getByTestId("mcp-status-modern")
    .getByText("已连接")
    .waitFor({ timeout: 30000 });
  await window
    .getByTestId("mcp-protocol")
    .getByText("2026-07-28", { exact: false })
    .waitFor();
  await window.getByTestId("settings-back").click();
  await window.getByTestId("task-item").first().click();
  const restored = window
    .locator('[data-testid="tool-call-card"][data-tool-name="mcp_modern_echo"]')
    .first();
  await restored.getByTestId("tool-call-toggle").click();
  await restored
    .getByTestId("tool-call-output")
    .getByText("stdio echo: approved modern stdio")
    .waitFor();
  assert(
    calls().length === 1 && provider.seenBodies.length === 2,
    "Restart review never replays remote operations"
  );
  console.log(
    "[e2e] Modern stdio discovery, capabilities, approval, snapshot and restart passed"
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (app) await closeApp(app);
  provider.server.close();
  rmSync(homeDir, { recursive: true, force: true });
}
