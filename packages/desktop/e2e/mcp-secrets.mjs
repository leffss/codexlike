import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startHttpMcpFixture } from "../../agent-core/tests/mcp/fixtures/http-mcp-server.mjs";
import {
  assert,
  launchApp,
  closeApp,
  createProfileInSettings,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";
const tokens = ["workspace-a-private-fixture", "workspace-b-private-fixture"];
const peers = await Promise.all(
  tokens.map((token) =>
    startHttpMcpFixture({
      token: `Bearer ${token}`,
      era: process.env.MCP_HTTP_ERA ?? "legacy",
    })
  )
);
const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-mcp-secrets-"));
const paths = [join(homeDir, "a"), join(homeDir, "b")];
const fixture = fileURLToPath(
  new URL(
    "../../agent-core/tests/mcp/fixtures/fake-mcp-server.mjs",
    import.meta.url
  )
);
for (const [i, path] of paths.entries()) {
  mkdirSync(path);
  writeFileSync(
    join(path, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        remote: {
          type: "http",
          url: `\${MCP_SECRET_URL_${i}}`,
          headers: {
            Authorization: "Bearer ${secret:TOKEN}",
            "X-Literal": "compatible",
          },
        },
        local: {
          command: "${MCP_SECRET_NODE}",
          args: [
            fixture,
            "credential-proof",
            join(path, "proof"),
            createHash("sha256").update(tokens[i]).digest("hex"),
          ],
          env: { TEST_SYNTHETIC_CREDENTIAL: "${secret:TOKEN}" },
        },
      },
    })
  );
}
const provider = await startMockProvider((ctx, { body }) => {
  const request = JSON.parse(body);
  assert(
    !tokens.some((token) => body.includes(token)),
    "private credentials never enter model requests"
  );
  const tools = request.messages.filter((message) => message.role === "tool");
  if (!tools.length)
    ctx.toolCallRound("remote", "mcp_remote_echo", {
      text: "remote scope proof",
    });
  else if (!tools.some((message) => message.tool_call_id === "local"))
    ctx.toolCallRound("local", "mcp_local_echo", { text: "stdio scope proof" });
  else ctx.textRound("private workspace calls complete");
});
let app;
const env = {
  MCP_SECRET_NODE: process.execPath,
  MCP_SECRET_URL_0: peers[0].url,
  MCP_SECRET_URL_1: peers[1].url,
};
async function settings(window) {
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
}
async function save(window, name, value) {
  await window.getByTestId("mcp-secret-name").fill(name);
  await window.getByTestId("mcp-secret-value").fill(value);
  await window.getByTestId("mcp-secret-save").click();
  await window.waitForFunction(
    () =>
      document.querySelector('[data-testid="mcp-secret-value"]')?.value === ""
  );
  await window
    .getByTestId("mcp-secret-row")
    .filter({ hasText: name })
    .waitFor();
}
async function send(window) {
  await window.getByTestId("settings-back").click();
  await window.getByTestId("composer-input").fill("Use both workspace tools");
  await window.getByTestId("composer-send").click();
  await window
    .getByTestId("message-assistant")
    .last()
    .getByText("private workspace calls complete", { exact: true })
    .waitFor({ timeout: 30000 });
}
try {
  let launched = await launchApp({ homeDir, workspaceDir: paths[0], env });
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
  for (const i of [0, 1]) {
    if (i === 1) {
      await closeApp(app);
      app = undefined;
      launched = await launchApp({ homeDir, workspaceDir: paths[i], env });
      app = launched.app;
      window = launched.window;
      if (await window.getByTestId("settings-back").count())
        await window.getByTestId("settings-back").click();
    }
    await prepareDraft(window, { approvalMode: "full-access" });
    await window.getByTestId("full-access-confirm-ok").click();
    await settings(window);
    await window.getByTestId("mcp-secret-scope").selectOption("workspace");
    await window
      .getByText("缺少工作区私有凭据引用 secret:TOKEN", { exact: false })
      .first()
      .waitFor();
    assert(
      await window.getByTestId("mcp-workspace-accept").isDisabled(),
      "missing secret blocks trust"
    );
    assert(
      peers[i].requests.length === 0,
      "missing secret cannot contact remote"
    );
    if (i === 0) {
      await window.getByTestId("mcp-secret-scope").selectOption("global");
      await save(window, "TOKEN", "global-do-not-fallback");
      await window.getByTestId("mcp-secret-scope").selectOption("workspace");
      await save(window, "TOKEN", "temporary-fake-secret");
      await window.getByTestId("mcp-secret-edit").click();
      await save(window, "TOKEN", tokens[i]);
      await window.getByTestId("mcp-secret-delete").click();
      await window
        .getByText("缺少工作区私有凭据引用 secret:TOKEN", { exact: false })
        .first()
        .waitFor();
      assert(
        await window.getByTestId("mcp-workspace-accept").isDisabled(),
        "delete cannot fall back to global secret"
      );
    }
    await save(window, "TOKEN", tokens[i]);
    const view = await window.evaluate(
      (path) => window.codexlike.mcp.overview(path),
      paths[i]
    );
    assert(
      !tokens.some((token) => JSON.stringify(view).includes(token)),
      "ordinary IPC returns declarations without resolved credentials"
    );
    assert(
      !(await window.getByTestId("mcp-secrets").textContent()).includes(
        tokens[i]
      ),
      "settings never displays saved secret"
    );
    await window.getByTestId("mcp-workspace-accept").click();
    await window
      .locator('[data-testid="mcp-server-item"][data-server-name="remote"]')
      .getByText("已连接", { exact: true })
      .waitFor({ timeout: 30000 });
    await window
      .locator('[data-testid="mcp-server-item"][data-server-name="local"]')
      .getByText("已连接", { exact: true })
      .waitFor({ timeout: 30000 });
    assert(
      existsSync(join(paths[i], "proof")),
      "stdio received correct workspace private credential"
    );
    await send(window);
    assert(peers[i].calls() === 1, "authenticated HTTP tool used exactly once");
    assert(
      peers[i].requests
        .filter((r) => r.rpc?.method === "tools/call")
        .every(
          (r) =>
            r.headers.authorization === `Bearer ${tokens[i]}` &&
            r.headers["x-literal"] === "compatible"
        ),
      "HTTP receives scoped secret and literal Header"
    );
  }
  await closeApp(app);
  app = undefined;
  rmSync(join(paths[0], "proof"));
  const launchedAgain = await launchApp({
    homeDir,
    workspaceDir: paths[0],
    env,
  });
  app = launchedAgain.app;
  const windowAgain = launchedAgain.window;
  if (await windowAgain.getByTestId("settings-back").count())
    await windowAgain.getByTestId("settings-back").click();
  await prepareDraft(windowAgain, { approvalMode: "full-access" });
  await windowAgain.getByTestId("full-access-confirm-ok").click();
  await settings(windowAgain);
  await windowAgain.getByText("已信任当前内容", { exact: true }).waitFor();
  assert(
    existsSync(join(paths[0], "proof")),
    "same fake credential restored through real DPAPI after restart"
  );
  for (const filename of readdirSync(join(homeDir, "mcp-secrets")))
    assert(
      !tokens.some((token) =>
        readFileSync(join(homeDir, "mcp-secrets", filename), "utf8").includes(
          token
        )
      ),
      "private file contains encrypted values only"
    );
  for (const path of paths)
    assert(
      readFileSync(join(path, ".mcp.json"), "utf8").includes("${secret:TOKEN}"),
      "shared declaration remains unchanged"
    );
  console.log(
    "PASS private MCP secrets: initial missing, CRUD, no global fallback, A/B isolation, authenticated HTTP + stdio calls, encrypted restart"
  );
} finally {
  if (app) await closeApp(app);
  await Promise.all(peers.map((peer) => peer.close()));
  await new Promise((resolve) => provider.server.close(resolve));
  rmSync(homeDir, { recursive: true, force: true });
}
