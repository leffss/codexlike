import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startOAuthFixture } from "../../agent-core/tests/mcp/fixtures/oauth-server.mjs";
import {
  assert,
  launchApp,
  closeApp,
  createProfileInSettings,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";
const peer = await startOAuthFixture({
  era: "modern",
  inputAfterAuth: "mixed",
});
const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-mixed-elicitation-"));
mkdirSync(join(homeDir, "workspace"));
const browserLog = join(homeDir, "oauth-browser.jsonl");
const browsers = () =>
  existsSync(browserLog)
    ? readFileSync(browserLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((v) => JSON.parse(v).url)
    : [];
const provider = await startMockProvider((ctx, { body }) => {
  assert(
    !body.includes("private-once") && !/oauth-\d/.test(body),
    "Neither URL capability nor OAuth token enters model context"
  );
  const request = JSON.parse(body);
  if (request.messages.at(-1)?.role === "tool")
    return ctx.textRound("Mixed operation completed");
  ctx.toolCallRound("mixed-call", "mcp_mixed_account", {});
});
let app;
try {
  const launched = await launchApp({
    homeDir,
    env: {
      CODEXLIKE_TEST_OAUTH_HTTP: "1",
      CODEXLIKE_TEST_OAUTH_BROWSER: "capture",
      CODEXLIKE_TEST_URL_BROWSER: "local",
    },
  });
  app = launched.app;
  const window = launched.window;
  await app.evaluate(({ dialog }) => {
    const original = dialog.showMessageBox.bind(dialog);
    dialog.showMessageBox = async (options) =>
      options.title === "检查 MCP 外部目标"
        ? { response: 0, checkboxChecked: false }
        : original(options);
  });
  await window.getByTestId("settings-open").click();
  await createProfileInSettings(window, {
    name: "Mock",
    baseURL: `http://127.0.0.1:${provider.port}/v1`,
    models: ["mock-model"],
  });
  await window.getByTestId("settings-category-integrations").click();
  await window.getByTestId("mcp-add-server").click();
  await window.getByTestId("mcp-form-type").selectOption("http");
  await window.getByTestId("mcp-form-name").fill("mixed");
  await window.getByTestId("mcp-form-url").fill(peer.url);
  await window.getByTestId("mcp-form-auth-mode").selectOption("oauth");
  await window
    .getByTestId("mcp-form-headers")
    .fill("X-Private=server-only-credential");
  await window.getByTestId("mcp-form-submit").click();
  const card = window
    .getByTestId("mcp-server-item")
    .filter({ has: window.getByTestId("mcp-status-mixed") });
  await card.getByText("OAuth 需要登录", { exact: false }).waitFor();
  async function nextBrowser(index) {
    const end = Date.now() + 20000;
    while (browsers().length <= index && Date.now() < end)
      await new Promise((r) => setTimeout(r, 30));
    assert(
      browsers().length > index,
      "Explicit OAuth consent opened its authorization page"
    );
    return browsers()[index];
  }
  await window.getByTestId("mcp-manage").click();
  await card.getByTestId("mcp-oauth-login").click();
  await fetch(await nextBrowser(0));
  await card
    .getByTestId("mcp-status-mixed")
    .getByText("已连接", { exact: true })
    .waitFor({ timeout: 30000 });
  await window.getByTestId("mcp-manage-close").click();
  await window.getByTestId("settings-back").click();
  peer.expire();
  await prepareDraft(window, { approvalMode: "full-access" });
  await window.getByTestId("full-access-confirm-ok").click();
  await window
    .getByTestId("composer-input")
    .fill("Run a mixed OAuth/form/URL operation");
  await window.getByTestId("composer-send").click();
  await window.getByTestId("mcp-field-allow").waitFor({ timeout: 30000 });
  await window.getByTestId("mcp-field-allow").selectOption("true");
  await window.getByTestId("mcp-elicitation-accept").click();
  await fetch(await nextBrowser(1));
  await window.getByTestId("mcp-field-value").waitFor({ timeout: 30000 });
  await window.getByTestId("mcp-field-value").fill("ordinary-value");
  await window.getByTestId("mcp-elicitation-accept").click();
  await window.getByTestId("mcp-elicitation-url").waitFor();
  const before = await window
    .getByTestId("interaction-panel")
    .getAttribute("data-interaction-id");
  assert(
    !(await window.getByTestId("mcp-url-accept").isEnabled()),
    "Full URL inspection is required before navigation"
  );
  await window.getByTestId("mcp-url-inspect").click();
  await window
    .locator(
      `[data-testid="interaction-panel"]:not([data-interaction-id="${before}"])`
    )
    .waitFor();
  await window.getByTestId("mcp-url-accept").click();
  await window
    .getByTestId("message-assistant")
    .last()
    .getByText("Mixed operation completed", { exact: true })
    .waitFor({ timeout: 30000 });
  const resumed = peer.requests.find(
    (entry) => entry.rpc?.params?.inputResponses
  );
  assert(
    resumed.rpc.params.requestState === "account-bound-state",
    "OAuth-authorized owner retained its original opaque state"
  );
  assert(
    resumed.rpc.params.inputResponses.choice.content.value ===
      "ordinary-value" &&
      resumed.rpc.params.inputResponses.external.action === "accept",
    "Form and URL answers continue the same original operation"
  );
  const external = peer.requests.find((entry) =>
    entry.path.startsWith("/external/")
  );
  assert(
    external &&
      !external.headers.authorization &&
      !external.headers["x-private"],
    "Browser target receives no MCP bearer or custom headers"
  );
  assert(
    peer.issued() === 2,
    "Only the explicitly approved reauthorization replaced the account"
  );
  for (const file of readdirSync(homeDir, { withFileTypes: true }))
    if (file.isFile())
      assert(
        !readFileSync(join(homeDir, file.name)).includes(
          Buffer.from("private-once")
        ),
        `Private target absent from ${file.name}`
      );
  assert(
    !(await window.getByTestId("interaction-history").allTextContents())
      .join(" ")
      .includes("private-once"),
    "Persisted interaction history retains only safe origin/status"
  );
  console.log(
    "[e2e] modern OAuth reauthorization -> ordinary form + private URL MRTR, exact state/answers, header separation and history privacy passed"
  );
} catch (error) {
  console.error(error);
  console.error(await app?.windows()[0]?.locator("body").innerText());
  process.exitCode = 1;
} finally {
  if (app) await closeApp(app);
  provider.server.close();
  await peer.close();
  rmSync(homeDir, { recursive: true, force: true });
}
