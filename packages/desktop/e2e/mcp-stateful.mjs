// Real Electron main/child task paths retain legacy stdio state across tools/call.
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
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
const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-stateful-"));
mkdirSync(join(homeDir, "workspace"));
const proofs = [];
const provider = await startMockProvider((ctx, { body }) => {
  const parsed = JSON.parse(body);
  const last = parsed.messages.at(-1);
  const child = body.includes("CodexLike 的子代理");
  const reuse = JSON.stringify(
    parsed.messages.filter((message) => message.role === "user").at(-1)
  ).includes("reuse-state");
  if (last.role === "tool") {
    if (last.content.includes("session retained")) {
      proofs.push(child ? "child" : "main");
      const created = parsed.messages.find(
        (message) =>
          message.role === "tool" &&
          /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/.test(
            message.content
          )
      );
      const session = created?.content.match(
        /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/
      )?.[0];
      return ctx.textRound(
        reuse
          ? "Stateful follow-up completed"
          : child
            ? "Stateful operation completed"
            : `Stateful operation completed\n\nSession ID: ${session}`
      );
    }
    const session = last.content.match(
      /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/
    )?.[0];
    if (session && !last.content.includes("spawn_subagent"))
      return ctx.toolCallRound("use", "mcp_stateful_use_session", { session });
    if (
      last.content.includes("Stateful operation completed") ||
      last.content.includes("spawn_subagent")
    )
      return ctx.textRound("Delegation completed");
    throw new Error(`Unexpected stateful tool result: ${last.content}`);
  }
  if (reuse) {
    const created = parsed.messages.find(
      (message) =>
        message.role === "assistant" &&
        /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/.test(
          message.content
        )
    );
    const session = created.content.match(
      /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/
    )[0];
    return ctx.toolCallRound("reuse", "mcp_stateful_use_session", { session });
  }
  if (!child && body.includes("delegate-pair")) {
    ctx.send({
      delta: {
        tool_calls: ["State Alpha", "State Beta"].map((task, index) => ({
          index,
          id: `spawn-${index}`,
          type: "function",
          function: {
            name: "spawn_subagent",
            arguments: JSON.stringify({ task }),
          },
        })),
      },
      finish_reason: null,
    });
    setTimeout(() => ctx.finishWith("tool_calls"), 30);
    return;
  }
  ctx.toolCallRound("create", "mcp_stateful_create_session", {});
});
let app;
try {
  const launched = await launchApp({ homeDir });
  app = launched.app;
  const window = launched.window;
  await window.getByTestId("settings-open").click();
  await createProfileInSettings(window, {
    name: "Mock",
    baseURL: `http://127.0.0.1:${provider.port}/v1`,
    models: ["mock-model"],
  });
  await window.getByTestId("settings-category-integrations").click();
  await window.getByTestId("mcp-add-server").click();
  await window.getByTestId("mcp-form-name").fill("stateful");
  await window.getByTestId("mcp-form-command").fill(process.execPath);
  await window
    .getByTestId("mcp-form-args")
    .fill(
      resolve(
        DESKTOP_DIR,
        "../agent-core/tests/mcp/fixtures/stateful-server.mjs"
      )
    );
  await window.getByTestId("mcp-form-submit").click();
  await window
    .getByTestId("mcp-status-stateful")
    .getByText("已连接")
    .waitFor({ timeout: 30000 });
  await window.getByTestId("settings-back").click();
  await prepareDraft(window, { approvalMode: "full-access" });
  await window.getByTestId("full-access-confirm-ok").click();
  await window.getByTestId("composer-input").fill("main-stateful");
  await window.getByTestId("composer-send").click();
  await window
    .getByTestId("message-assistant")
    .last()
    .getByText("Stateful operation completed", { exact: true })
    .waitFor({ timeout: 30000 });
  await window.getByTestId("composer-input").fill("reuse-state");
  await window.getByTestId("composer-send").click();
  await window
    .getByTestId("message-assistant")
    .last()
    .getByText("Stateful follow-up completed", { exact: true })
    .waitFor({ timeout: 30000 });
  await prepareDraft(window, { approvalMode: "full-access" });
  await window.getByTestId("full-access-confirm-ok").click();
  await window.getByTestId("composer-input").fill("delegate-pair");
  await window.getByTestId("composer-send").click();
  await window
    .getByTestId("message-assistant")
    .last()
    .getByText("Delegation completed", { exact: true })
    .waitFor({ timeout: 30000 });
  assert(
    proofs.filter((p) => p === "main").length === 2,
    "Main executor retained its state across real calls"
  );
  assert(
    proofs.filter((p) => p === "child").length === 2,
    "Both real child executors retained their independent state"
  );
  console.log(
    "[e2e] Legacy stdio state retained by main task and two child executors"
  );
} finally {
  if (app) await closeApp(app);
  await new Promise((resolve) => provider.server.close(resolve));
  rmSync(homeDir, { recursive: true, force: true });
}
