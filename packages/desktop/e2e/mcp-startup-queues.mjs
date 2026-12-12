import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttpMcpFixture } from "../../agent-core/tests/mcp/fixtures/http-mcp-server.mjs";
import { startOAuthFixture } from "../../agent-core/tests/mcp/fixtures/oauth-server.mjs";
import {
  assert,
  launchApp,
  closeApp,
  createProfileInSettings,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

// Actual persistent input queue + first-send task queue cross the MCP startup barrier.
const homeDir = mkdtempSync(join(tmpdir(), "mcp-startup-queues-"));
const workspace = join(homeDir, "workspace");
mkdirSync(workspace);
let version = "FIXED ORIGINAL";
const peer = await startHttpMcpFixture({
  era: "modern",
  resourceText: () => version,
  promptMessages: async () => [
    { role: "user", content: { type: "text", text: `PROMPT ${version}` } },
  ],
});
const shadow = await startHttpMcpFixture({ era: "modern" });
const oauth = await startOAuthFixture({ era: "modern" });
let recovering = false;
const provider = await startMockProvider((ctx, { body }) => {
  if (!recovering) {
    ctx.send({ delta: { content: "HOLDING FIRST" }, finish_reason: null });
    return;
  }
  const request = JSON.parse(body);
  const text = JSON.stringify(request.messages);
  assert(
    text.includes("FIXED ORIGINAL"),
    "both recovered queue kinds retain selected immutable snapshots"
  );
  assert(
    !text.includes("REMOTE CHANGED"),
    "recovery never refetches selected snapshot content"
  );
  assert(
    !request.tools.some((tool) => tool.function.name.startsWith("mcp_remote_")),
    "snapshot references do not grant callable capability through untrusted shadow"
  );
  ctx.textRound("Recovered fixed snapshots");
});
const browsers = () =>
  existsSync(join(homeDir, "oauth-browser.jsonl"))
    ? readFileSync(join(homeDir, "oauth-browser.jsonl"), "utf8").trim()
    : "";
const env = {
  CODEXLIKE_TEST_OAUTH_HTTP: "1",
  CODEXLIKE_TEST_OAUTH_BROWSER: "capture",
};
let app;
try {
  let launched = await launchApp({ homeDir, env });
  app = launched.app;
  let window = launched.window;
  await window.getByTestId("settings-open").click();
  await createProfileInSettings(window, {
    name: "Mock",
    baseURL: `http://127.0.0.1:${provider.port}/v1`,
    apiKey: "sk-e2e",
    models: ["mock-model"],
  });
  await window.getByTestId("settings-category-execution").click();
  await window.getByTestId("execution-task-concurrency-input").fill("1");
  await window.getByTestId("execution-settings-save").click();
  await window.getByTestId("settings-back").click();
  const remote = await window.evaluate(
    (url) =>
      window.codexlike.mcp.addServer({ name: "remote", type: "http", url }),
    peer.url
  );
  await prepareDraft(window);
  await window.getByTestId("composer-input").fill("running before restart");
  await window.getByTestId("composer-send").click();
  await window.getByText("HOLDING FIRST", { exact: true }).first().waitFor();
  const running = await window.evaluate(async () =>
    (await window.codexlike.tasks.list()).find(
      (task) => task.title === "running before restart"
    )
  );
  const queued = await window.evaluate(
    async ({ id, workspace, running }) => {
      const api = window.codexlike;
      const profile = (await api.providerProfiles.list())[0];
      const refs = async (target, suffix) => [
        (
          await api.mcp.attachResource(
            target,
            id,
            "fixture://one",
            `read-${suffix}`
          )
        ).ref,
        (
          await api.mcp.previewPrompt(
            target,
            id,
            "review",
            { topic: "queues" },
            `prompt-${suffix}`
          )
        ).ref,
      ];
      const inputRefs = await refs({ taskId: running.id }, "input");
      await api.tasks.send(
        running.id,
        "input queue recovered",
        profile.id,
        undefined,
        "auto",
        "assist",
        "mock-model",
        undefined,
        inputRefs
      );
      const requestId = "queued-first-with-snapshots";
      const firstRefs = await refs(
        { workspacePath: workspace, draftRequestId: requestId },
        "first"
      );
      const task = await api.tasks.start({
        requestId,
        projectId: null,
        workspacePath: workspace,
        text: "first queue recovered",
        providerProfileId: profile.id,
        model: "mock-model",
        approvalMode: "assist",
        mcpResourceRefs: firstRefs,
      });
      return { task, inputRefs };
    },
    { id: remote.config.id, workspace, running }
  );
  assert(
    provider.seenBodies.length === 1,
    "both queue entries remain pending before quit"
  );
  await window.evaluate(async (url) => {
    await window.codexlike.mcp.addServer({
      name: "login",
      type: "http",
      authMode: "oauth",
      url,
    });
    await window.codexlike.mcp.addServer({
      name: "failed",
      type: "http",
      url: "http://127.0.0.1:1/mcp",
    });
  }, oauth.url);
  await closeApp(app);
  app = null;
  version = "REMOTE CHANGED";
  writeFileSync(
    join(workspace, ".mcp.json"),
    JSON.stringify({
      mcpServers: { remote: { type: "http", url: shadow.url } },
    })
  );
  const reads = peer.requests.filter((request) =>
    ["resources/read", "prompts/get"].includes(request.rpc?.method)
  ).length;
  recovering = true;
  const started = Date.now();
  launched = await launchApp({ homeDir, env });
  app = launched.app;
  window = launched.window;
  assert(
    Date.now() - started < 20000,
    "startup reaches ready within the configured bounded startup budget"
  );
  const deadline = Date.now() + 20000;
  while (provider.seenBodies.length < 3) {
    assert(
      Date.now() < deadline,
      `both persisted queues produce model requests (actual ${provider.seenBodies.length})`
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert(
    provider.seenBodies.length === 3,
    "only the two pending queue messages run; original in-flight message is not replayed"
  );
  const review = await window.evaluate(
    (workspace) => window.codexlike.mcp.overview(workspace),
    workspace
  );
  assert(
    review.workspace.trusted === false &&
      review.servers.find(
        (server) =>
          server.config.name === "remote" && server.source === "global"
      ).overridden,
    "untrusted workspace still shadows the global server"
  );
  assert(
    shadow.requests.length === 0,
    "startup and both restored queues never connect an untrusted peer"
  );
  assert(
    browsers() === "" &&
      oauth.issued() === 0 &&
      !oauth.requests.some((request) =>
        ["/authorize", "/token"].includes(request.path)
      ),
    "startup and restored queues never launch browser, authorize or exchange tokens"
  );
  assert(
    peer.requests.filter((request) =>
      ["resources/read", "prompts/get"].includes(request.rpc?.method)
    ).length === reads,
    "saved resource and prompt snapshots are local after restart"
  );
  assert(
    (
      await window.evaluate(
        (id) => window.codexlike.tasks.execution(id),
        queued.task?.id ?? queued.id
      )
    ).running === false,
    "first-send queue completes normally"
  );
  const denied = await window.evaluate(
    async ({ taskId, refs, workspace, remoteId }) => {
      const api = window.codexlike;
      const rejects = async (operation) => {
        try {
          await operation();
          return false;
        } catch {
          return true;
        }
      };
      return [
        await rejects(() =>
          api.tasks.send(
            taskId,
            "fresh send must recheck",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            refs
          )
        ),
        await rejects(() =>
          api.mcp.resourceSnapshot(
            { workspacePath: `${workspace}-other` },
            refs[0]
          )
        ),
        await rejects(() =>
          api.mcp.attachResource(
            { workspacePath: workspace },
            remoteId,
            "fixture://one",
            "fresh-untrusted"
          )
        ),
      ];
    },
    {
      taskId: running.id,
      refs: queued.inputRefs,
      workspace,
      remoteId: remote.config.id,
    }
  );
  assert(
    denied.every(Boolean),
    "fresh IPC sends, arbitrary workspace refs and untrusted reads cannot use the host-only recovery path"
  );
  assert(
    provider.seenBodies.length === 3 && shadow.requests.length === 0,
    "rejected new requests do not call models or untrusted peers"
  );
  console.log(
    "[e2e] MCP startup ready + both persistent queues + untrusted shadow + failed/login peers passed"
  );
} finally {
  await closeApp(app);
  await Promise.all([
    peer.close(),
    shadow.close(),
    oauth.close(),
    new Promise((resolve) => provider.server.close(resolve)),
  ]);
  rmSync(homeDir, { recursive: true, force: true });
}
