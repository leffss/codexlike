import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttpMcpFixture } from "../../agent-core/tests/mcp/fixtures/http-mcp-server.mjs";
import {
  assert,
  launchApp,
  closeApp,
  createProfileInSettings,
  startMockProvider,
} from "./helpers.mjs";
const era = process.argv[2] ?? "legacy";
let version = "PROMPT ORIGINAL";
let holdPreview = false;
const pendingPreviews = [];
const peer = await startHttpMcpFixture({
  era,
  capabilities: { prompts: {}, completions: {} },
  promptMessages: async () => {
    const captured = version;
    if (holdPreview)
      await new Promise((resolve) => pendingPreviews.push(resolve));
    return [{ role: "user", content: { type: "text", text: captured } }];
  },
  completion: async ({ argument }) => {
    await new Promise((r) => setTimeout(r, argument.value === "r" ? 600 : 20));
    return { values: [argument.value === "r" ? "stale" : "ready"] };
  },
});
const provider = await startMockProvider((ctx) =>
  ctx.textRound("Prompt received")
);
const homeDir = mkdtempSync(join(tmpdir(), "mcp-prompts-e2e-")),
  workspace = join(homeDir, "workspace");
mkdirSync(workspace);
writeFileSync(
  join(workspace, ".mcp.json"),
  JSON.stringify({ mcpServers: { prompts: { type: "http", url: peer.url } } })
);
let app;
async function checkPicker(window, context) {
  const trigger = window.getByTestId("mcp-resources-open");
  await trigger.click();
  const panel = window.getByTestId("mcp-resource-picker");
  await panel.waitFor();
  const button = await trigger.boundingBox();
  const box = await panel.boundingBox();
  const gap = Math.min(
    Math.abs(box.y - button.y - button.height),
    Math.abs(button.y - box.y - box.height)
  );
  assert(
    gap <= 12 &&
      Math.abs(box.x - button.x) <= 1 &&
      (await panel.evaluate((el) => {
        const { x, y } = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(x + 20, y + 20));
      })),
    `${context} MCP picker must be visible beside trigger: ${JSON.stringify({ button, box })}`
  );
}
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
  await window.getByTestId("new-task").click();
  assert(
    await window.getByTestId("mcp-resources-open").isEnabled(),
    "MCP opens before choosing a workspace"
  );
  await checkPicker(window, "default draft");
  await window
    .getByTestId("mcp-resource-picker")
    .getByText("请先选择工作区", { exact: false })
    .waitFor();
  await window.getByTestId("mcp-resource-close").click();
  await window.getByTestId("draft-select-workspace").click();
  await window.getByTestId("composer-input").fill("KEEP DRAFT");
  await checkPicker(window, "draft");
  await window.getByTestId("mcp-prompts-open").click();
  assert(
    (await window
      .getByTestId("mcp-prompt-server")
      .locator("option")
      .count()) === 1,
    "untrusted workspace exposes no prompt sources"
  );
  await window.getByTestId("mcp-prompt-cancel").click();
  assert(
    (await window.getByTestId("composer-input").inputValue()) === "KEEP DRAFT",
    "cancel preserves original draft"
  );
  assert(
    !peer.requests.some(
      (r) => r.rpc?.method === "prompts/list" || r.rpc?.method === "prompts/get"
    ),
    "untrusted browsing never requests prompts"
  );
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
  await window.getByTestId("mcp-workspace-accept").click();
  await window.getByTestId("settings-back").click();
  await window.getByTestId("mcp-resources-open").click();
  await window.getByTestId("mcp-prompts-open").click();
  await window
    .getByTestId("mcp-prompt-server")
    .selectOption({ label: "prompts · 工作区" });
  await window.getByTestId("mcp-prompt-select").first().waitFor();
  const picker = window.getByTestId("mcp-resource-picker");
  const search = picker.getByRole("searchbox", { name: "搜索当前页" });
  await search.fill("no-such-prompt-in-fixture");
  await picker.getByText("当前页没有匹配项", { exact: true }).waitFor();
  await search.clear();
  await window.getByTestId("mcp-prompt-select").first().waitFor();
  assert(
    !peer.requests.some((r) => r.rpc?.method === "prompts/get"),
    "listing never fetches template content"
  );
  await window.getByTestId("mcp-prompt-next").click();
  await window.getByTestId("mcp-prompt-select").first().click();
  await window.getByTestId("mcp-prompt-argument").fill("r");
  const until = Date.now() + 5000;
  while (
    !peer.requests.some(
      (r) =>
        r.rpc?.method === "completion/complete" &&
        r.rpc.params.argument.value === "r"
    )
  ) {
    if (Date.now() > until) throw new Error("completion request timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
  await window.getByTestId("mcp-prompt-argument").fill("re");
  await window
    .getByTestId("mcp-prompt-completion")
    .filter({ hasText: "ready" })
    .click();
  await new Promise((r) => setTimeout(r, 650));
  assert(
    (await window.getByTestId("mcp-prompt-argument").inputValue()) === "ready",
    "late completion cannot rewrite current arguments"
  );
  holdPreview = true;
  await window.getByTestId("mcp-prompt-preview").click();
  const previewDeadline = Date.now() + 5000;
  while (!pendingPreviews.length) {
    if (Date.now() > previewDeadline)
      throw new Error("preview request timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await window
    .getByTestId("mcp-prompt-argument")
    .fill("ready after cancelled preview");
  assert(
    !(await window.getByTestId("mcp-prompt-preview").isDisabled()),
    "editing arguments cancels old preview and enables the next explicit preview"
  );
  holdPreview = false;
  pendingPreviews.splice(0).forEach((resolve) => resolve());
  await window.getByTestId("mcp-prompt-preview").click();
  await window.getByTestId("mcp-prompt-content").waitFor();
  assert(
    (await window.getByTestId("mcp-prompt-content").textContent()).includes(
      "PROMPT ORIGINAL"
    ),
    "preview contains original"
  );
  await window.getByTestId("mcp-prompt-cancel").click();
  assert(
    (await window.getByTestId("composer-input").inputValue()) === "KEEP DRAFT",
    "preview cancellation leaves original draft untouched"
  );
  await window.getByTestId("composer-input").fill("");
  assert(
    provider.seenBodies.length === 0,
    "cancel in initial draft starts no model request"
  );
  await window.getByTestId("mcp-resources-open").click();
  await window.getByTestId("mcp-prompts-open").click();
  await window
    .getByTestId("mcp-prompt-server")
    .selectOption({ label: "prompts · 工作区" });
  await window.getByTestId("mcp-prompt-select").first().click();
  await window.getByTestId("mcp-prompt-preview").click();
  await window.getByText("请填写必填参数", { exact: true }).first().waitFor();
  await window.getByTestId("mcp-prompt-argument").fill("ready");
  await window.getByTestId("mcp-prompt-preview").click();
  await window.getByTestId("mcp-prompt-content").waitFor();
  await window.getByTestId("mcp-prompt-confirm").click();
  assert(
    provider.seenBodies.length === 0,
    "confirm attachment does not invoke model"
  );
  version = "REMOTE CHANGED";
  assert(
    (await window.getByTestId("composer-input").inputValue()) ===
      "使用所选 MCP 提示模板",
    "confirming a prompt fills an empty draft so it can be explicitly sent"
  );
  await window.getByTestId("composer-send").click();
  await window.getByText("Prompt received", { exact: true }).first().waitFor();
  assert(
    JSON.stringify(provider.seenBodies).includes("PROMPT ORIGINAL"),
    "explicit send consumes fixed preview"
  );
  assert(
    !JSON.stringify(provider.seenBodies).includes("REMOTE CHANGED"),
    "no refetch on send"
  );
  const modelCalls = provider.seenBodies.length;
  await window.getByTestId("composer-input").fill("KEEP EXISTING");
  await checkPicker(window, "existing");
  await window.getByTestId("mcp-prompts-open").click();
  await window
    .getByTestId("mcp-prompt-server")
    .selectOption({ label: "prompts · 工作区" });
  await window.getByTestId("mcp-prompt-select").first().click();
  await window.getByTestId("mcp-prompt-argument").fill("ready");
  await window.getByTestId("mcp-prompt-preview").click();
  await window.getByTestId("mcp-prompt-content").waitFor();
  await window.getByTestId("mcp-prompt-confirm").click();
  assert(
    (await window.getByTestId("composer-input").inputValue()) ===
      "KEEP EXISTING",
    "confirm never overwrites existing task draft"
  );
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .locator("summary")
    .click();
  await window.getByTestId("mcp-resource-remove").first().click();
  assert(
    provider.seenBodies.length === modelCalls,
    "existing task preview/confirm never starts a model"
  );
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
  await window.getByTestId("mcp-manage").click();
  await window.getByTestId("mcp-prompts-toggle").uncheck();
  await window.getByTestId("mcp-manage-close").click();
  await window.getByTestId("settings-back").click();
  await window.getByTestId("mcp-resources-open").click();
  await window.getByTestId("mcp-prompts-open").click();
  await window
    .getByTestId("mcp-prompt-server")
    .locator("option")
    .filter({ hasText: "prompts · 工作区" })
    .waitFor({ state: "detached" });
  assert(
    (await window
      .getByTestId("mcp-prompt-server")
      .locator("option")
      .count()) === 1,
    "disabled prompt source is unavailable in task picker"
  );
  await window.getByTestId("mcp-prompt-cancel").click();
  const previewReads = peer.requests.filter(
    (r) => r.rpc?.method === "prompts/get"
  ).length;
  await closeApp(app);
  app = null;
  launched = await launchApp({ homeDir });
  app = launched.app;
  window = launched.window;
  await window.getByTestId("mcp-resource-message").first().waitFor();
  assert(
    (
      await window.getByTestId("mcp-resource-message").first().textContent()
    ).includes("PROMPT ORIGINAL"),
    "restart shows saved prompt content"
  );
  assert(
    peer.requests.filter((r) => r.rpc?.method === "prompts/get").length ===
      previewReads,
    "restart never refetches saved prompt"
  );
  assert(
    !peer.requests.some(
      (r) =>
        r.rpc?.method === "resources/read" ||
        r.rpc?.method === "resources/subscribe"
    ),
    "prompt snapshots never use resource read/subscription interfaces"
  );
  console.log(
    `MCP ${era} prompt initial draft/list/page/completion/preview/cancel/send/restart passed`
  );
} finally {
  pendingPreviews.splice(0).forEach((resolve) => resolve());
  if (app) await closeApp(app);
  provider.server.close();
  await peer.close();
  rmSync(homeDir, { recursive: true, force: true });
}
