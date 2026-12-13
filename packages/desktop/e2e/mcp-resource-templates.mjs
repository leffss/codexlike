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
const era = process.argv[2] ?? "legacy";
let version = "PINNED ORIGINAL";
const peer = await startHttpMcpFixture({
  era,
  capabilities: {
    resources: { subscribe: true, listChanged: true },
    completions: {},
  },
  resourceText: () => version,
  resourceMode: "slow",
  resourceDelayMs: 200,
  completion: async ({ argument }) => {
    await new Promise((resolve) =>
      setTimeout(resolve, argument.value === "r" ? 700 : 20)
    );
    return {
      values: [argument.value === "r" ? "stale" : "readme"],
      hasMore: false,
    };
  },
});
const unsupported = await startHttpMcpFixture({
  era,
  capabilities: { resources: {} },
});
const provider = await startMockProvider((ctx) =>
  ctx.textRound("Resource task received")
);
const homeDir = mkdtempSync(join(tmpdir(), "mcp-templates-e2e-"));
const workspace = join(homeDir, "workspace");
mkdirSync(workspace);
writeFileSync(
  join(workspace, ".mcp.json"),
  JSON.stringify({
    mcpServers: {
      docs: { type: "http", url: peer.url },
      unsupported: { type: "http", url: unsupported.url },
    },
  })
);
const until = async (predicate) => {
  const end = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("peer condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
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
  await window.getByTestId("mcp-workspace-accept").click();
  await window.getByTestId("settings-back").click();
  await window.getByTestId("mcp-resources-open").click();
  await window
    .getByTestId("mcp-resource-server")
    .selectOption({ label: "unsupported · 工作区" });
  await window.getByTestId("mcp-resource-attach").first().waitFor();
  assert(
    !unsupported.requests.some((request) =>
      [
        "subscriptions/listen",
        "resources/subscribe",
        "completion/complete",
      ].includes(request.rpc?.method)
    ),
    "unsupported UI source never requests subscriptions or completions"
  );
  await window
    .getByTestId("mcp-resource-server")
    .selectOption({ label: "docs · 工作区" });
  await window.getByTestId("mcp-resource-mode").selectOption("templates");
  await window.getByTestId("mcp-template-select").first().waitFor();
  await window.getByTestId("mcp-resource-next").click();
  await until(() =>
    peer.requests.some(
      (request) =>
        request.rpc?.method === "resources/templates/list" &&
        request.rpc.params?.cursor === "templates-next"
    )
  );
  assert(
    (await window.getByTestId("mcp-template-select").count()) === 0,
    "template pagination renders next page"
  );
  await window.getByTestId("mcp-resource-close").click();
  await window.getByTestId("mcp-resources-open").click();
  await window.getByTestId("mcp-template-select").first().click();
  await window.getByTestId("mcp-template-argument").fill("r");
  await until(() =>
    peer.requests.some(
      (request) =>
        request.rpc?.method === "completion/complete" &&
        request.rpc.params.argument.value === "r"
    )
  );
  await window.getByTestId("mcp-template-argument").fill("re");
  await window
    .getByTestId("mcp-template-completion")
    .filter({ hasText: "readme" })
    .click();
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert(
    (await window.getByTestId("mcp-template-argument").inputValue()) ===
      "readme",
    "late completion cannot replace current user input"
  );
  assert(
    (await window
      .getByTestId("mcp-template-completion")
      .filter({ hasText: "stale" })
      .count()) === 0,
    "late completion cannot overwrite current suggestions"
  );
  await window.getByTestId("mcp-template-attach").click();
  await window.getByTestId("mcp-resource-cancel").click();
  assert(
    (await window.getByTestId("mcp-resource-attached").count()) === 0,
    "cancelled template read cannot attach a snapshot"
  );
  await window.getByTestId("mcp-template-attach").click();
  await window.getByTestId("mcp-resource-attached").first().waitFor();
  assert(
    peer.requests.some(
      (request) =>
        request.rpc?.method === "resources/read" &&
        request.rpc.params.uri === "fixture://docs/readme"
    ),
    "template expansion reads selected URI"
  );
  await until(() =>
    peer.requests.some(
      (request) =>
        request.rpc?.method ===
          (era === "modern" ? "subscriptions/listen" : "resources/subscribe") &&
        (era === "modern"
          ? request.rpc.params.notifications.resourceSubscriptions?.includes(
              "fixture://docs/readme"
            )
          : request.rpc.params.uri === "fixture://docs/readme")
    )
  );
  version = "EXPLICIT NEW VERSION";
  peer.resourceUpdated("fixture://docs/readme");
  await window.getByTestId("mcp-resource-new-version").first().waitFor();
  assert(
    (await window
      .getByTestId("mcp-resource-attached")
      .first()
      .locator("pre")
      .textContent()) === "PINNED ORIGINAL",
    "notification preserves original snapshot"
  );
  assert(
    provider.seenBodies.length === 0,
    "resource updates do not request the model"
  );
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .locator("summary")
    .click();
  await window.getByTestId("mcp-resource-replace").first().click();
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .getByText("EXPLICIT NEW VERSION", { exact: true })
    .waitFor({ state: "attached" });
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .locator("summary")
    .click();
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .getByText("EXPLICIT NEW VERSION", { exact: true })
    .waitFor();
  await window.getByTestId("mcp-resources-open").click();
  await until(() => peer.listeners() > 0);
  peer.resourcesChanged();
  await window.getByTestId("mcp-resource-list-changed").waitFor();
  await window.getByTestId("mcp-resource-list-changed").click();
  await window.getByTestId("mcp-resource-close").click();
  const reads = peer.requests.filter(
    (request) => request.rpc?.method === "resources/read"
  ).length;
  await closeApp(app);
  app = undefined;
  version = "UNREQUESTED AFTER RESTART";
  launched = await launchApp({ homeDir });
  app = launched.app;
  window = launched.window;
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .locator("summary")
    .click();
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .getByText("EXPLICIT NEW VERSION", { exact: true })
    .waitFor({ timeout: 20000 });
  assert(
    peer.requests.filter((request) => request.rpc?.method === "resources/read")
      .length === reads,
    "restart uses pinned snapshot without remote reread"
  );
  assert(
    provider.seenBodies.length === 0,
    "restart and notifications never invoke model"
  );
  await window.getByTestId("composer-input").fill("Use pinned resource");
  await window.getByTestId("composer-send").click();
  await window
    .getByText("Resource task received", { exact: true })
    .first()
    .waitFor();
  const modelCalls = provider.seenBodies.length;
  await until(() => peer.listeners() > 0);
  version = "NEXT TURN VERSION";
  peer.resourceUpdated("fixture://docs/readme");
  await window.getByTestId("mcp-resource-history-update").first().waitFor();
  assert(
    provider.seenBodies.length === modelCalls,
    "history freshness never invokes model"
  );
  await window.getByTestId("mcp-resource-history-replace").first().click();
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .getByText("NEXT TURN VERSION", { exact: true })
    .waitFor({ state: "attached" });
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .locator("summary")
    .click();
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .getByText("NEXT TURN VERSION", { exact: true })
    .waitFor();
  await window
    .getByTestId("mcp-resource-message")
    .first()
    .locator("summary")
    .click();
  await window
    .getByTestId("mcp-resource-message")
    .first()
    .getByText("EXPLICIT NEW VERSION", { exact: true })
    .waitFor();
  writeFileSync(
    join(workspace, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        docs: { type: "http", url: peer.url },
        unsupported: { type: "http", url: unsupported.url },
        pending: { type: "http", url: unsupported.url },
      },
    })
  );
  const changed = await window.evaluate(
    async (path) => (await window.codexlike.mcp.overview(path)).workspace,
    workspace
  );
  assert(
    changed.trusted === false &&
      changed.servers.find((server) => server.name === "docs")?.approved ===
        true,
    "unrelated pending declaration preserves approved resource source"
  );
  await window.getByTestId("mcp-resources-open").click();
  await window.getByTestId("mcp-resource-mode").selectOption("templates");
  await window.getByTestId("mcp-template-select").first().waitFor();
  await window.getByTestId("mcp-resource-close").click();
  const listenMethod = era === "modern" ? "subscriptions/listen" : undefined;
  const streams = () =>
    peer.requests.filter((request) =>
      listenMethod
        ? request.rpc?.method === listenMethod
        : request.method === "GET"
    ).length;
  const beforeDisconnect = streams();
  peer.disconnectListeners();
  await until(() => streams() > beforeDisconnect);
  await until(() => peer.listeners() > 0);
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
  await window
    .locator('[data-testid="mcp-server-item"][data-server-name="docs"]')
    .getByTestId("mcp-manage")
    .click();
  await window
    .getByTestId("mcp-server-item")
    .filter({ hasText: "docs" })
    .getByTestId("mcp-subscriptions-toggle")
    .uncheck();
  await window
    .locator('[data-testid="mcp-server-item"][data-server-name="docs"]')
    .getByTestId("mcp-manage-close")
    .click();
  await window.getByTestId("settings-back").click();
  await until(() =>
    era === "modern"
      ? peer.listeners() === 0
      : peer.subscriptions().length === 0
  );
  assert(
    provider.seenBodies.length === modelCalls,
    "explicit resource replacement never starts a model request"
  );
  console.log(
    `MCP ${era} templates, completion races, updates, explicit replacement and restart passed`
  );
} finally {
  if (app) await closeApp(app);
  provider.server.close();
  await peer.close();
  await unsupported.close();
  rmSync(homeDir, { recursive: true, force: true });
}
