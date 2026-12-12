import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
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
const native = process.env.MCP_URL_REAL_BROWSER === "1";
for (const era of process.argv[2] ? [process.argv[2]] : ["modern", "legacy"]) {
  const homeDir = mkdtempSync(join(tmpdir(), `codexlike-e2e-url-${era}-`));
  mkdirSync(join(homeDir, "workspace"));
  const log = join(homeDir, "wire.jsonl");
  const browserLog = join(homeDir, "url-browser.jsonl");
  const browserCount = () =>
    existsSync(browserLog)
      ? readFileSync(browserLog, "utf8").trim().split("\n").filter(Boolean)
          .length
      : 0;
  const requests = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((v) => JSON.parse(v));
  const fixture = resolve(
    DESKTOP_DIR,
    "../agent-core/tests/mcp/fixtures/url-elicitation-server.mjs"
  );
  const provider = await startMockProvider((ctx, { body }) => {
    const parsed = JSON.parse(body),
      last = parsed.messages.at(-1);
    if (last.role === "tool") return ctx.textRound("URL operation completed");
    if (body.includes("CodexLike 的子代理"))
      return ctx.toolCallRound("child-url", "mcp_external_external", {});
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
    ctx.toolCallRound("main-url", "mcp_external_external", {});
  });
  let app;
  const launch = () =>
    launchApp({
      homeDir,
      env: { CODEXLIKE_TEST_URL_BROWSER: native ? "" : "local" },
    });
  try {
    let launched = await launch();
    app = launched.app;
    let window = launched.window;
    await app.evaluate(({ dialog }) => {
      const original = dialog.showMessageBox.bind(dialog);
      dialog.showMessageBox = async (options) => {
        if (options.title === "检查 MCP 外部目标") {
          globalThis.__urlInspection = options.detail;
          return { response: 0, checkboxChecked: false };
        }
        return original(options);
      };
    });
    await window.getByTestId("settings-open").click();
    await createProfileInSettings(window, {
      name: "Mock",
      baseURL: `http://127.0.0.1:${provider.port}/v1`,
      models: ["mock-model"],
    });
    await window.getByTestId("settings-category-integrations").click();
    await window.getByTestId("mcp-add-server").click();
    await window.getByTestId("mcp-form-name").fill("external");
    await window.getByTestId("mcp-form-command").fill(process.execPath);
    await window.getByTestId("mcp-form-args").fill(fixture);
    await window
      .getByTestId("mcp-form-env")
      .fill(
        `MCP_URL_ERA=${era}\nMCP_WIRE_LOG=${log}\nMCP_REQUIRE_SYSTEM_BROWSER=${native ? "1" : "0"}`
      );
    await window.getByTestId("mcp-form-submit").click();
    await window
      .getByTestId("mcp-status-external")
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
    async function panel() {
      await window
        .getByTestId("mcp-elicitation-url")
        .waitFor({ timeout: 30000 });
      return window.getByTestId("interaction-panel");
    }
    async function done() {
      const end = Date.now() + 30000;
      while (Date.now() < end) {
        const finished = window
          .getByTestId("message-assistant")
          .last()
          .getByText("URL operation completed", { exact: true });
        if (await finished.isVisible().catch(() => false)) return;
        const next = window.getByTestId("mcp-url-accept");
        if (await next.isVisible().catch(() => false)) {
          const label = await next.textContent();
          if (label.includes("继续检查")) {
            await new Promise((r) => setTimeout(r, 700));
            await next.click();
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("External flow never completed");
    }
    function privateStateIsAbsent() {
      assert(
        !provider.seenBodies.some((body) => body.includes("private-once")),
        "Private capability URL never enters model context"
      );
      for (const file of readdirSync(homeDir, { withFileTypes: true }))
        if (file.isFile()) {
          assert(
            !readFileSync(join(homeDir, file.name)).includes(
              Buffer.from("private-once")
            ),
            `No private target in persisted ${file.name}`
          );
        }
    }
    await start("main-url-accept", "ask");
    await window.getByTestId("approval-approve-task").click();
    let current = await panel();
    assert(
      (await current.textContent()).includes("external"),
      "Server source shown"
    );
    assert(
      (await current.getByTestId("interaction-source").textContent()).includes(
        "主代理"
      ),
      "Main source shown"
    );
    assert(
      !(await current.textContent()).includes("private-once"),
      "Private path/query/fragment absent from UI"
    );
    assert(
      !(await current.getByTestId("mcp-url-accept").isEnabled()),
      "Complete target inspection is required before final consent"
    );
    const first = await current.getAttribute("data-interaction-id"),
      calls = requests().filter((r) => r.method === "tools/call").length;
    await current.getByTestId("mcp-url-inspect").click();
    await window
      .locator(
        `[data-testid="interaction-panel"]:not([data-interaction-id="${first}"])`
      )
      .waitFor();
    assert(
      await app.evaluate(
        () =>
          globalThis.__urlInspection?.includes("/verify/private-once-") &&
          globalThis.__urlInspection.includes("?once=")
      ),
      "Host inspection receives complete private target only in memory"
    );
    assert(
      requests().filter((r) => r.method === "tools/call").length === calls,
      "Inspection does not resume the operation"
    );
    assert(browserCount() === 0, "Inspection never navigates");
    current = await panel();
    await current.getByTestId("mcp-url-accept").click();
    await done();
    privateStateIsAbsent();
    if (!native) {
      assert(
        browserCount() === 1,
        "Only explicit final consent opens the page"
      );
      for (const action of ["decline", "cancel"]) {
        await start(`main-${action}`);
        current = await panel();
        await current.getByTestId(`mcp-url-${action}`).click();
        await done();
      }
      assert(
        browserCount() === 1,
        "Decline/cancel never open external targets"
      );
      await start("standalone-A");
      current = await panel();
      const idA = await current.getAttribute("data-interaction-id");
      await start("standalone-B");
      current = await panel();
      assert(
        (await current.getAttribute("data-interaction-id")) !== idA,
        "Task B has a separate owner"
      );
      await current.getByTestId("mcp-url-cancel").click();
      await done();
      await window
        .getByTestId("task-item")
        .filter({ hasText: "standalone-A" })
        .click();
      current = await panel();
      assert(
        (await current.getAttribute("data-interaction-id")) === idA,
        "Task A retains its pending owner"
      );
      await current.getByTestId("mcp-url-decline").click();
      await done();
      await start("delegate-pair");
      current = await panel();
      await window
        .getByTestId("interaction-count")
        .getByText("待处理 2 项", { exact: true })
        .waitFor();
      let firstChild;
      for (let checks = 0; checks < 4; checks++) {
        firstChild = await current.getAttribute("data-interaction-id");
        if (await current.getByTestId("mcp-url-accept").isEnabled()) break;
        await current.getByTestId("mcp-url-inspect").click();
        await window
          .locator(
            `[data-testid="interaction-panel"]:not([data-interaction-id="${firstChild}"])`
          )
          .waitFor();
        current = await panel();
      }
      firstChild = await current.getAttribute("data-interaction-id");
      assert(
        (
          await current.getByTestId("interaction-source").textContent()
        ).includes("子代理"),
        "Child source shown"
      );
      await current.getByTestId("mcp-url-accept").click();
      await window
        .locator(
          `[data-testid="interaction-panel"]:not([data-interaction-id="${firstChild}"])`
        )
        .waitFor();
      current = await panel();
      await current.getByTestId("mcp-url-decline").click();
      await done();
      await start("delegate-pair-stop");
      current = await panel();
      await window
        .getByTestId("interaction-count")
        .getByText("待处理 2 项", { exact: true })
        .waitFor();
      await current.getByTestId("composer-stop").click();
      await window
        .getByTestId("interaction-panel")
        .waitFor({ state: "hidden" });
      assert(
        (await window
          .locator(
            '[data-testid="interaction-history"][data-interaction-kind="mcp-url"][data-interaction-status="cancelled"]'
          )
          .count()) === 2,
        "Stop cancels both child waits"
      );
      await start("restart-pending");
      await panel();
      const sent = requests().filter((r) => r.method === "tools/call").length,
        models = provider.seenBodies.length,
        browsersBefore = browserCount();
      const child = app.process(),
        exited = new Promise((r) => child.once("exit", r));
      await new Promise((r) =>
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], r)
      );
      await exited;
      app = undefined;
      launched = await launch();
      app = launched.app;
      window = launched.window;
      await window.getByTestId("task-item").first().click();
      await window
        .locator(
          '[data-testid="interaction-history"][data-interaction-kind="mcp-url"][data-interaction-status="cancelled"]'
        )
        .last()
        .waitFor({ timeout: 30000 });
      assert(
        (await window.getByTestId("interaction-panel").count()) === 0,
        "Restart preserves history without waiter"
      );
      assert(
        requests().filter((r) => r.method === "tools/call").length === sent &&
          provider.seenBodies.length === models &&
          browserCount() === browsersBefore,
        "Restart never replays the external operation or opens its page"
      );
      privateStateIsAbsent();
    }
    console.log(
      `[e2e] ${era} URL elicitation ${native ? "REAL Windows system browser (browser UA required)" : "consent/inspection/decline/cancel, task+child isolation, stop, restart and private persistence"} passed`
    );
  } catch (error) {
    console.error(error);
    console.error(await app?.windows()[0]?.locator("body").innerText());
    process.exitCode = 1;
  } finally {
    if (app) await closeApp(app);
    provider.server.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
  if (process.exitCode) break;
}
