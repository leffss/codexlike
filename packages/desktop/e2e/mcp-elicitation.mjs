import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { DESKTOP_DIR } from "./launch-target.mjs";
import {
  assert,
  launchApp,
  closeApp,
  createProfileInSettings,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

for (const era of ["modern", "legacy"]) {
  const formSchema = {
    type: "object",
    properties: {
      name: { type: "string", minLength: 2 },
      color: {
        type: "string",
        oneOf: [
          { const: "", title: "Empty choice" },
          { const: "blue", title: "Blue" },
        ],
        default: "",
      },
      tags: {
        type: "array",
        items: { type: "string", enum: ["one", "two"] },
        minItems: 1,
        maxItems: 2,
        default: ["one"],
      },
      enabled: { type: "boolean", default: false },
      count: { type: "integer", minimum: 1, maximum: 4, default: 2 },
    },
    required: ["name", "color", "tags", "enabled", "count"],
  };
  const homeDir = mkdtempSync(join(tmpdir(), `codexlike-e2e-form-${era}-`));
  mkdirSync(join(homeDir, "workspace"));
  const log = join(homeDir, "wire.jsonl");
  const requests = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((v) => JSON.parse(v));
  const fixture = resolve(
    DESKTOP_DIR,
    "../agent-core/tests/mcp/fixtures/elicitation-server.mjs"
  );
  const provider = await startMockProvider((ctx, { body }) => {
    const parsed = JSON.parse(body);
    const last = parsed.messages.at(-1);
    if (last.role === "tool") return ctx.textRound("Form operation completed");
    if (body.includes("CodexLike 的子代理"))
      return ctx.toolCallRound("child-form", "mcp_forms_form", {});
    if (body.includes("delegate-pair")) {
      ctx.send({
        delta: {
          tool_calls: ["Child Alpha", "Child Beta"].map((task, index) => ({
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
    ctx.toolCallRound("main-form", "mcp_forms_form", {});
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
      models: ["mock-model"],
    });
    await window.getByTestId("settings-category-integrations").click();
    await window.getByTestId("mcp-add-server").click();
    await window.getByTestId("mcp-form-name").fill("forms");
    await window.getByTestId("mcp-form-command").fill(process.execPath);
    await window.getByTestId("mcp-form-args").fill(fixture);
    await window
      .getByTestId("mcp-form-env")
      .fill(
        `MCP_FORM_ERA=${era}\nMCP_WIRE_LOG=${log}\nTEST_FORM_CREDENTIAL=synthetic-form-credential-3782\nMCP_FORM_MESSAGE=Ordinary name (synthetic-form-credential-3782)\nMCP_FORM_SCHEMA=${JSON.stringify(formSchema)}`
      );
    await window.getByTestId("mcp-form-submit").click();
    await window
      .getByTestId("mcp-status-forms")
      .getByText("已连接")
      .waitFor({ timeout: 30000 });
    await window.getByTestId("settings-back").click();
    async function start(text, approvalMode = "full-access") {
      await prepareDraft(window, { approvalMode });
      if (approvalMode === "full-access")
        await window.getByTestId("full-access-confirm-ok").click();
      await window.getByTestId("composer-input").fill(text);
      await window.getByTestId("composer-send").click();
    }
    async function form() {
      await window
        .getByTestId("mcp-elicitation-form")
        .waitFor({ timeout: 30000 });
      return window.getByTestId("interaction-panel");
    }
    async function done() {
      await window
        .getByTestId("message-assistant")
        .last()
        .getByText("Form operation completed", { exact: true })
        .waitFor({ timeout: 30000 });
    }
    await start("main-accept", "ask");
    await window.getByTestId("approval-approve-task").click();
    let panel = await form();
    assert(
      (await panel.getByTestId("interaction-source").textContent()).includes(
        "主代理"
      ),
      "Main owner is shown"
    );
    assert(
      (await panel.textContent()).includes("forms"),
      "Server source shown"
    );
    assert(
      !(await panel.textContent()).includes("synthetic-form-credential-3782"),
      "Form display never exposes a configured credential"
    );
    await panel.getByTestId("mcp-elicitation-accept").click();
    await panel.getByTestId("mcp-elicitation-error").waitFor();
    assert(
      (await panel
        .getByTestId("mcp-field-color")
        .evaluate((select) => select.selectedOptions[0].textContent)) ===
        "Empty choice",
      "Empty enum default is distinct from the placeholder"
    );
    await panel
      .getByTestId("mcp-field-color")
      .selectOption({ label: "Empty choice" });
    assert(
      await panel.getByTestId("mcp-field-tags-one").isChecked(),
      "Multiselect default is preselected"
    );
    await panel.getByTestId("mcp-field-tags-two").check();
    assert(
      (await panel.getByTestId("mcp-field-enabled").inputValue()) === "false",
      "Boolean false default is retained"
    );
    assert(
      (await panel.getByTestId("mcp-field-count").inputValue()) === "2",
      "Numeric default is retained"
    );
    await panel.getByTestId("mcp-field-name").fill("Alice");
    await panel.getByTestId("mcp-elicitation-accept").click();
    await done();
    assert(
      (
        await window.getByTestId("interaction-history").last().textContent()
      ).includes("已接受"),
      "Accepted history"
    );
    const history = await window
      .getByTestId("interaction-history")
      .last()
      .textContent();
    assert(
      history.includes('"color": ""') &&
        history.includes('"enabled": false') &&
        history.includes('"count": 2') &&
        history.includes('"two"'),
      "Sent history preserves empty enum, boolean, number and both multiselect values"
    );
    for (const action of ["decline", "cancel"]) {
      await start(`main-${action}`);
      panel = await form();
      await panel.getByTestId(`mcp-elicitation-${action}`).click();
      await done();
    }
    await start("standalone-A");
    panel = await form();
    const taskARequest = await panel.getAttribute("data-interaction-id");
    await start("standalone-B");
    panel = await form();
    assert(
      (await panel.getAttribute("data-interaction-id")) !== taskARequest,
      "Independent task has a separate waiter"
    );
    await panel.getByTestId("mcp-field-name").fill("Task B answer");
    await panel.getByTestId("mcp-elicitation-accept").click();
    await done();
    await window
      .getByTestId("task-item")
      .filter({ hasText: "standalone-A" })
      .click();
    panel = await form();
    assert(
      (await panel.getAttribute("data-interaction-id")) === taskARequest,
      "Switching tasks retains the originating waiter"
    );
    assert(
      (await panel.getByTestId("mcp-field-name").inputValue()) === "",
      "Other task's answer is never copied"
    );
    await panel.getByTestId("mcp-elicitation-decline").click();
    await done();
    await start("delegate-pair");
    panel = await form();
    await window
      .getByTestId("interaction-count")
      .getByText("待处理 2 项", { exact: true })
      .waitFor({ timeout: 30000 });
    const firstId = await panel.getAttribute("data-interaction-id");
    assert(
      (await panel.getByTestId("interaction-source").textContent()).includes(
        "子代理"
      ),
      "Child owner is shown"
    );
    await panel.getByTestId("mcp-field-name").fill("Child answer");
    await panel.getByTestId("mcp-elicitation-accept").click();
    await window
      .locator(
        `[data-testid="interaction-panel"]:not([data-interaction-id="${firstId}"])`
      )
      .waitFor();
    panel = await form();
    assert(
      (await panel.getByTestId("mcp-field-name").inputValue()) === "",
      "Concurrent answers remain independent"
    );
    await panel.getByTestId("mcp-elicitation-decline").click();
    await done();
    await start("delegate-pair-stop");
    panel = await form();
    await window
      .getByTestId("interaction-count")
      .getByText("待处理 2 项", { exact: true })
      .waitFor();
    await panel.getByTestId("composer-stop").click();
    await window.getByTestId("interaction-panel").waitFor({ state: "hidden" });
    assert(
      (await window
        .locator(
          '[data-testid="interaction-history"][data-interaction-kind="mcp-form"][data-interaction-status="cancelled"]'
        )
        .count()) === 2,
      "Stopping a task cancels both child waiters"
    );
    await start("stop-pending");
    panel = await form();
    await panel.getByTestId("composer-stop").click();
    await window.getByTestId("interaction-panel").waitFor({ state: "hidden" });
    assert(
      (await window
        .getByTestId("interaction-history")
        .last()
        .getAttribute("data-interaction-status")) === "cancelled",
      "Stop cancels form history"
    );
    await start("restart-pending");
    await form();
    const sentBefore = requests().filter(
      (r) => r.method === "tools/call"
    ).length;
    const modelsBefore = provider.seenBodies.length;
    const child = app.process();
    const exited = new Promise((r) => child.once("exit", r));
    await new Promise((r) =>
      execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], r)
    );
    await exited;
    app = undefined;
    launched = await launchApp({ homeDir });
    app = launched.app;
    window = launched.window;
    await window.getByTestId("task-item").first().click();
    await window
      .locator(
        '[data-testid="interaction-history"][data-interaction-kind="mcp-form"][data-interaction-status="cancelled"]'
      )
      .last()
      .waitFor({ timeout: 30000 });
    assert(
      (await window.getByTestId("interaction-panel").count()) === 0,
      "Restart never restores a waiter"
    );
    assert(
      requests().filter((r) => r.method === "tools/call").length ===
        sentBefore && provider.seenBodies.length === modelsBefore,
      "Restart never replays calls"
    );
    console.log(
      `[e2e] ${era} form accept/decline/cancel, validation, auto approval, main/child concurrency, stop and restart passed`
    );
  } catch (e) {
    console.error(e);
    console.error(await app?.windows()[0]?.locator("body").innerText());
    console.error(requests());
    process.exitCode = 1;
  } finally {
    if (app) await closeApp(app);
    provider.server.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
  if (process.exitCode) break;
}
