import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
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

function barrier() {
  let release, arrive;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    arrive = resolve;
  });
  return {
    release,
    started,
    hold: async () => {
      arrive();
      await wait;
    },
  };
}
const mainGate = barrier(),
  childGate = barrier();
async function waitForGate(gate) {
  let timer;
  try {
    await Promise.race([
      gate.started,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("MCP call gate timed out")),
          30000
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const era = process.env.MCP_HTTP_ERA ?? "legacy";
const tool = (name) => [
  {
    name,
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
];
const first = await startHttpMcpFixture({ era, onCall: () => mainGate.hold() });
const second = await startHttpMcpFixture({
  era,
  tools: tool("replacement"),
  onCall: (message) =>
    message.params.arguments.text === "child-original"
      ? childGate.hold()
      : undefined,
});
const latest = await startHttpMcpFixture({ era, tools: tool("latest") });
const stable = await startHttpMcpFixture({ era });
const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-mcp-live-"));
const workspaceDir = join(homeDir, "workspace");
mkdirSync(workspaceDir);
const file = join(workspaceDir, ".mcp.json");
const write = (url) =>
  writeFileSync(
    file,
    JSON.stringify({
      mcpServers: {
        affected: { type: "http", url },
        stable: { type: "http", url: stable.url },
      },
    })
  );
write(first.url);
let phase = "first";
const provider = await startMockProvider((ctx, { body }) => {
  const request = JSON.parse(body);
  const names = (request.tools ?? []).map((entry) => entry.function.name);
  assert(
    names.includes("mcp_stable_echo"),
    "unaffected server stays available through every model request"
  );
  const child = request.messages.some(
    (message) =>
      message.role === "system" &&
      JSON.stringify(message.content).includes("CodexLike 的子代理")
  );
  const results = request.messages.filter((message) => message.role === "tool");
  if (child) {
    if (results.length === 0) {
      ctx.toolCallRound("child-original", "mcp_affected_replacement", {
        text: "child-original",
      });
      return;
    }
    assert(
      phase === "latest" &&
        names.includes("mcp_affected_latest") &&
        !names.includes("mcp_affected_replacement"),
      "same child run refreshes capabilities after in-flight completion"
    );
    assert(
      JSON.stringify(results).includes("http echo: child-original"),
      "original child result survives replacement without replay"
    );
    ctx.textRound("child live switch complete");
    return;
  }
  if (results.length === 0) {
    ctx.toolCallRound("main-original", "mcp_affected_echo", {
      text: "main-original",
    });
    return;
  }
  if (!results.some((result) => result.tool_call_id === "main-new")) {
    assert(
      phase === "second" &&
        names.includes("mcp_affected_replacement") &&
        !names.includes("mcp_affected_echo"),
      "same main message refreshes capabilities after in-flight completion"
    );
    assert(
      JSON.stringify(results).includes("http echo: main-original"),
      "original main result survives replacement"
    );
    ctx.toolCallRound("main-new", "mcp_affected_replacement", {
      text: "main-new",
    });
    return;
  }
  if (!results.some((result) => result.tool_call_id === "delegate")) {
    ctx.toolCallRound("delegate", "spawn_subagent", {
      task: "Use current MCP capability",
    });
    return;
  }
  assert(
    names.includes("mcp_affected_latest"),
    "main sees child-time changes before its next request"
  );
  ctx.textRound("main live switch complete");
});
let app;
async function settings(window) {
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
}
const affectedCard = (window) =>
  window.locator(
    '[data-testid="mcp-server-item"][data-source="workspace"][data-server-name="affected"]'
  );
async function accept(window) {
  await window.getByTestId("mcp-workspace-accept").click();
  await affectedCard(window)
    .getByText("已连接", { exact: true })
    .waitFor({ timeout: 30000 });
}
try {
  const launched = await launchApp({ homeDir, workspaceDir });
  app = launched.app;
  const window = launched.window;
  await window.getByTestId("settings-open").click();
  await createProfileInSettings(window, {
    name: "Mock",
    baseURL: `http://127.0.0.1:${provider.port}/v1`,
    apiKey: "sk-e2e",
    models: ["mock-model"],
  });
  await window.getByTestId("settings-back").click();
  await prepareDraft(window, { approvalMode: "full-access" });
  await window.getByTestId("full-access-confirm-ok").click();
  await settings(window);
  await accept(window);
  // Formatting is externally rewritten while settings stay mounted: no new trust challenge.
  writeFileSync(
    file,
    JSON.stringify(JSON.parse(readFileSync(file, "utf8")), null, 2)
  );
  await window.getByText("已信任当前内容", { exact: true }).waitFor();
  await window.getByTestId("settings-back").click();
  await window
    .getByTestId("composer-input")
    .fill("Switch MCP during this message and child run");
  await window.getByTestId("composer-send").click();
  await waitForGate(mainGate);
  await settings(window);
  write(second.url);
  await window
    .getByText("配置已变化；受影响服务器等待信任，未变化服务器可继续使用", {
      exact: true,
    })
    .waitFor();
  assert(
    second.requests.length === 0,
    "external change must not connect before trust"
  );
  await accept(window);
  phase = "second";
  await window.getByTestId("settings-back").click();
  mainGate.release();
  await waitForGate(childGate);
  await settings(window);
  // Rapid edits invalidate the first challenge; latest approved address is the only new connection.
  write("http://unsafe.example/mcp");
  await window
    .getByText("MCP HTTP URL 要求 HTTPS", { exact: false })
    .first()
    .waitFor();
  assert(
    await window.getByTestId("mcp-workspace-accept").isDisabled(),
    "invalid rapid edit cannot be trusted"
  );
  write(latest.url);
  await window
    .getByTestId("mcp-workspace-preview")
    .filter({ hasText: latest.url })
    .waitFor();
  assert(
    latest.requests.length === 0,
    "rapid update cannot connect before latest trust"
  );
  await accept(window);
  phase = "latest";
  await window.getByTestId("settings-back").click();
  childGate.release();
  await window
    .getByTestId("message-assistant")
    .last()
    .getByText("main live switch complete", { exact: true })
    .waitFor({ timeout: 30000 });
  assert(
    first.calls() === 1 && second.calls() === 2,
    "in-flight main and child calls are never replayed"
  );
  await settings(window);
  rmSync(file);
  await window
    .getByText("已信任的工作区 .mcp.json 已删除", { exact: false })
    .first()
    .waitFor();
  assert(
    latest.calls() === 0,
    "removal never executes calls on replacement or global fallback"
  );
  console.log(
    `PASS live MCP switching (${era}): external semantic edits, main+child same-run refresh, draining/no replay, rapid repair and deletion`
  );
} finally {
  mainGate.release();
  childGate.release();
  if (app) await closeApp(app);
  await Promise.all(
    [first, second, latest, stable].map((peer) => peer.close())
  );
  await new Promise((resolve) => provider.server.close(resolve));
  rmSync(homeDir, { recursive: true, force: true });
}
