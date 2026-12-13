import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readdirSync,
} from "node:fs";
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

const peers = await Promise.all(
  [0, 1, 2].map(() =>
    startHttpMcpFixture({ era: process.env.MCP_HTTP_ERA ?? "legacy" })
  )
);
const [globalPeer, aPeer, bPeer] = peers;
const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-mcp-workspace-"));
const a = join(homeDir, "a"),
  b = join(homeDir, "b");
for (const path of [a, b]) mkdirSync(path);
const write = (path, url) =>
  writeFileSync(
    join(path, ".mcp.json"),
    JSON.stringify({ mcpServers: { same: { type: "http", url } } })
  );
write(a, aPeer.url);
write(b, bPeer.url);
const lifecycle = join(homeDir, "stdio-lifecycle");
mkdirSync(lifecycle);
writeFileSync(
  join(a, "server.mjs"),
  `import ${JSON.stringify(new URL(`../../agent-core/tests/mcp/fixtures/${process.env.MCP_STDIO_ERA === "modern" ? "modern-stdio-server.mjs" : "fake-mcp-server.mjs"}`, import.meta.url).href)};`
);
writeFileSync(
  join(a, ".mcp.json"),
  JSON.stringify({
    mcpServers: {
      same: { type: "http", url: aPeer.url },
      localstdio: {
        command: process.execPath,
        args: ["server.mjs"],
        env: { FAKE_MCP_LIFECYCLE_DIR: lifecycle },
      },
    },
  })
);
let expectedAvailable = false;
let expectedStdio = false;
const provider = await startMockProvider((ctx, { body }) => {
  const request = JSON.parse(body);
  const available = (request.tools ?? []).some(
    (tool) => tool.function.name === "mcp_same_echo"
  );
  assert(
    available === expectedAvailable,
    "model inventory must follow actual workspace trust"
  );
  const hasStdio = (request.tools ?? []).some(
    (tool) => tool.function.name === "mcp_localstdio_echo"
  );
  assert(
    hasStdio === expectedStdio,
    "workspace stdio tools cannot leak across directories"
  );
  const child = request.messages.some(
    (message) =>
      message.role === "system" &&
      JSON.stringify(message.content).includes("CodexLike 的子代理")
  );
  if (!expectedAvailable) {
    ctx.textRound("workspace blocked");
    return;
  }
  const toolMessages = request.messages.filter(
    (message) => message.role === "tool"
  );
  if (!toolMessages.length) {
    ctx.toolCallRound(child ? "child-echo" : "main-echo", "mcp_same_echo", {
      text: child ? "child" : "main",
    });
    return;
  }
  if (
    child &&
    hasStdio &&
    !toolMessages.some((message) => message.tool_call_id === "child-stdio")
  ) {
    ctx.toolCallRound("child-stdio", "mcp_localstdio_echo", {
      text: "relative cwd child",
    });
    return;
  }
  if (
    !child &&
    !toolMessages.some((message) => message.tool_call_id === "delegate")
  ) {
    ctx.toolCallRound("delegate", "spawn_subagent", {
      task: "Use the workspace MCP echo tool",
    });
    return;
  }
  ctx.textRound(
    child ? "workspace child complete" : "workspace trusted complete"
  );
});
let app;
async function openSettings(window) {
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
}
async function send(window, text, answer) {
  await window.getByTestId("composer-input").fill(text);
  await window.getByTestId("composer-send").click();
  await window
    .getByTestId("message-assistant")
    .last()
    .getByText(answer, { exact: true })
    .waitFor({ timeout: 30000 });
}
try {
  let launched = await launchApp({ homeDir, workspaceDir: a });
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
  await window.getByTestId("mcp-form-type").selectOption("http");
  await window.getByTestId("mcp-form-name").fill("same");
  await window.getByTestId("mcp-form-url").fill(globalPeer.url);
  await window.getByTestId("mcp-form-submit").click();
  await window
    .getByTestId("mcp-status-same")
    .getByText("已连接")
    .waitFor({ timeout: 30000 });
  await window.getByTestId("settings-back").click();
  await prepareDraft(window, { approvalMode: "full-access" });
  await window.getByTestId("full-access-confirm-ok").click();
  await openSettings(window);
  await window.getByTestId("mcp-workspace-preview").waitFor();
  assert(
    aPeer.requests.length === 0,
    "initial workspace discovery must not connect before first-message trust"
  );
  assert(
    readdirSync(lifecycle).length === 0,
    "untrusted stdio process must not start"
  );
  await window.getByTestId("mcp-workspace-reject").click();
  await window.getByTestId("settings-back").click();
  await send(window, "untrusted A", "workspace blocked");
  assert(
    aPeer.requests.length === 0 && globalPeer.calls() === 0,
    "full-access and global same name cannot bypass workspace trust"
  );
  await openSettings(window);
  await window.getByTestId("mcp-workspace-accept").click();
  const localCard = window.locator(
    '[data-testid="mcp-server-item"][data-source="workspace"][data-server-name="same"]'
  );
  await localCard
    .getByText("已连接", { exact: true })
    .waitFor({ timeout: 30000 });
  await localCard
    .getByTestId("mcp-protocol")
    .getByText(
      process.env.MCP_HTTP_ERA === "modern" ? "2026-07-28" : "2025-11-25",
      { exact: false }
    )
    .waitFor();
  if (process.env.MCP_STDIO_ERA === "modern") {
    await window
      .locator(
        '[data-testid="mcp-server-item"][data-source="workspace"][data-server-name="localstdio"]'
      )
      .getByTestId("mcp-protocol")
      .getByText("2026-07-28", { exact: false })
      .waitFor();
  }
  expectedStdio = true;
  assert(
    (
      await window
        .locator('[data-testid="mcp-server-item"][data-source="global"]')
        .textContent()
    ).includes("被工作区覆盖"),
    "source override is visible"
  );
  await localCard.getByTestId("mcp-manage").click();
  await localCard.getByTestId("mcp-tool-toggle-mcp_same_echo").uncheck();
  await localCard.getByTestId("mcp-manage-close").click();
  await window.getByTestId("settings-back").click();
  await send(window, "disabled A", "workspace blocked");
  await openSettings(window);
  await localCard.getByTestId("mcp-manage").click();
  await localCard.getByTestId("mcp-tool-toggle-mcp_same_echo").check();
  await localCard.getByTestId("mcp-manage-close").click();
  await window.getByTestId("settings-back").click();
  expectedAvailable = true;
  await send(window, "trusted A", "workspace trusted complete");
  assert(
    aPeer.calls() === 2 && globalPeer.calls() === 0,
    "main and child use workspace A override"
  );
  assert(
    readdirSync(lifecycle).some((name) => name.endsWith(".started")),
    "trusted relative stdio process started in workspace"
  );
  await closeApp(app);
  app = undefined;

  launched = await launchApp({ homeDir, workspaceDir: b });
  app = launched.app;
  window = launched.window;
  expectedStdio = false;
  await prepareDraft(window, { approvalMode: "full-access" });
  await window.getByTestId("full-access-confirm-ok").click();
  await openSettings(window);
  await window.getByTestId("mcp-workspace-preview").waitFor();
  assert(
    bPeer.requests.length === 0,
    "A trust does not authorize B after restart"
  );
  await window.getByTestId("mcp-workspace-reject").click();
  await window.getByTestId("settings-back").click();
  expectedAvailable = false;
  await send(window, "untrusted B", "workspace blocked");
  write(b, "http://unsafe.example/mcp");
  await openSettings(window);
  await window
    .getByText("MCP HTTP URL 要求 HTTPS", { exact: false })
    .first()
    .waitFor();
  assert(
    await window.getByTestId("mcp-workspace-accept").isDisabled(),
    "invalid override cannot be trusted"
  );
  await window.getByTestId("settings-back").click();
  await send(window, "invalid B", "workspace blocked");
  write(b, bPeer.url);
  await openSettings(window);
  await window.getByTestId("mcp-workspace-accept").click();
  await window
    .locator(
      '[data-testid="mcp-server-item"][data-source="workspace"][data-server-name="same"]'
    )
    .getByText("已连接", { exact: true })
    .waitFor({ timeout: 30000 });
  await window.getByTestId("settings-back").click();
  expectedAvailable = true;
  await send(window, "trusted B", "workspace trusted complete");
  assert(
    bPeer.calls() === 2 && aPeer.calls() === 2 && globalPeer.calls() === 0,
    "B main and child cannot use A or global account"
  );
  await closeApp(app);
  app = undefined;

  const callsBefore = aPeer.calls() + bPeer.calls();
  launched = await launchApp({ homeDir, workspaceDir: a });
  app = launched.app;
  window = launched.window;
  await prepareDraft(window, { approvalMode: "full-access" });
  await window.getByTestId("full-access-confirm-ok").click();
  await openSettings(window);
  await window.getByText("已信任当前内容", { exact: true }).waitFor();
  assert(
    aPeer.calls() + bPeer.calls() === callsBefore,
    "restart never replays completed calls"
  );
  await closeApp(app);
  app = undefined;
  launched = await launchApp({ homeDir, workspaceDir: a });
  app = launched.app;
  window = launched.window;
  await window.getByTestId("settings-category-integrations").click();
  await window.getByText("已信任当前内容", { exact: true }).waitFor();
  console.log(
    "PASS workspace MCP: initial trust, rejection/full-access, sources, scoped toggles, invalid override, main/subagent isolation, restart"
  );
} finally {
  if (app) await closeApp(app);
  await Promise.all(peers.map((peer) => peer.close()));
  await new Promise((resolve) => provider.server.close(resolve));
  rmSync(homeDir, { recursive: true, force: true });
}
