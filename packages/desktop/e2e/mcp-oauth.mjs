import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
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

for (const era of ["modern", "legacy"]) {
  const peer = await startOAuthFixture({ era });
  const homeDir = mkdtempSync(join(tmpdir(), `codexlike-e2e-oauth-${era}-`));
  const workspace = join(homeDir, "workspace");
  mkdirSync(workspace);
  const browserLog = join(homeDir, "oauth-browser.jsonl");
  const browsers = () =>
    existsSync(browserLog)
      ? readFileSync(browserLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line).url)
      : [];
  const provider = await startMockProvider((ctx, { body }) => {
    assert(
      !/oauth-\d|never-show-secret/.test(body),
      "OAuth secrets never reach model requests"
    );
    const request = JSON.parse(body);
    if (request.messages.at(-1)?.role === "tool") {
      return ctx.textRound("OAuth task complete");
    }
    if (body.includes("CodexLike 的子代理"))
      return ctx.toolCallRound("child-account", "mcp_remote_account", {});
    if (body.includes("delegate"))
      return ctx.toolCallRound("spawn", "spawn_subagent", {
        task: "Read OAuth account",
      });
    ctx.toolCallRound("main-account", "mcp_remote_account", {});
  });
  let app;
  try {
    const launched = await launchApp({
      homeDir,
      env: {
        CODEXLIKE_TEST_OAUTH_HTTP: "1",
        CODEXLIKE_TEST_OAUTH_BROWSER:
          era === "modern" && process.env.MCP_OAUTH_REAL_BROWSER === "1"
            ? ""
            : "capture",
      },
    });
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
    await window.getByTestId("mcp-form-name").fill("remote");
    await window.getByTestId("mcp-form-url").fill(peer.url);
    await window.getByTestId("mcp-form-auth-mode").selectOption("oauth");
    await window
      .getByTestId("mcp-form-headers")
      .fill("X-Private=server-only-secret");
    await window.getByTestId("mcp-form-submit").click();
    const card = window
      .getByTestId("mcp-server-item")
      .filter({ has: window.getByTestId("mcp-status-remote") });
    await card.getByText("OAuth 需要登录", { exact: false }).waitFor();
    assert(
      browsers().length === 0 && peer.issued() === 0,
      "Adding a server never opens interactive login"
    );
    async function nextBrowser(index) {
      const until = Date.now() + 20000;
      while (browsers().length <= index && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 50));
      assert(browsers().length > index, "System-browser request captured");
      return browsers()[index];
    }
    let index = browsers().length;
    await window.getByTestId("mcp-manage").click();
    await card.getByTestId("mcp-oauth-login").click();
    if (era !== "modern" || process.env.MCP_OAUTH_REAL_BROWSER !== "1")
      await fetch(await nextBrowser(index));
    await card
      .getByTestId("mcp-status-remote")
      .getByText("已连接", { exact: true })
      .waitFor({ timeout: 30000 });
    if (era === "modern" && process.env.MCP_OAUTH_REAL_BROWSER === "1") {
      assert(
        peer.requests.some(
          (entry) =>
            entry.path === "/authorize" &&
            !entry.headers["user-agent"]?.includes("node")
        ),
        "Actual system browser followed native loopback authorization"
      );
      console.log(
        "[e2e] Actual Windows system browser completed local OAuth callback"
      );
      await app.evaluate(() => {
        process.env.CODEXLIKE_TEST_OAUTH_BROWSER = "capture";
      });
    }
    await card
      .getByTestId("mcp-protocol")
      .getByText(era === "modern" ? "2026-07-28" : "2025-11-25", {
        exact: false,
      })
      .waitFor();
    assert(
      [...peer.clients.values()][0].application_type === "native",
      "DCR declares native client"
    );
    assert(
      peer.requests
        .filter((entry) => entry.path !== "/mcp")
        .every(
          (entry) => !entry.headers["x-private"] && !entry.headers.authorization
        ),
      "MCP headers never reach authorization endpoints"
    );

    // Denial and cancellation remain local to this login; late callbacks cannot exchange a code.
    peer.setMode("deny");
    index = browsers().length;
    await card.getByTestId("mcp-oauth-login").click();
    await fetch(await nextBrowser(index));
    await window
      .getByText("OAuth 授权被拒绝或取消", { exact: false })
      .first()
      .waitFor();
    peer.setMode("success");
    index = browsers().length;
    await card.getByTestId("mcp-oauth-login").click();
    const canceledUrl = await nextBrowser(index);
    await card.getByTestId("mcp-oauth-cancel").click();
    await window
      .getByText("OAuth 登录已取消", { exact: false })
      .first()
      .waitFor();
    let lateRejected = false;
    try {
      await fetch(canceledUrl);
    } catch {
      lateRejected = true;
    }
    assert(lateRejected, "Late callback listener was disposed");

    // Pre-registration uses encrypted client configuration and never echoes its original value.
    peer.setMode("pre-registration");
    await card.getByTestId("mcp-oauth-configure").click();
    await card.getByTestId("mcp-oauth-issuer").fill(peer.issuer);
    await card
      .getByTestId("mcp-oauth-clientId")
      .fill("pre-registered-electron");
    await card.getByTestId("mcp-oauth-clientSecret").fill("never-show-secret");
    await card.getByTestId("mcp-oauth-save").click();
    await card
      .getByTestId("mcp-oauth-client-form")
      .waitFor({ state: "hidden" });
    index = browsers().length;
    await card.getByTestId("mcp-oauth-login").click();
    await fetch(await nextBrowser(index));
    await card.getByTestId("mcp-oauth-cancel").waitFor({ state: "hidden" });
    await card
      .getByTestId("mcp-status-remote")
      .getByText("已连接", { exact: true })
      .waitFor();
    const encrypted = readdirSync(join(homeDir, "mcp-oauth"))
      .map((file) => readFileSync(join(homeDir, "mcp-oauth", file), "utf8"))
      .join("");
    assert(
      !encrypted.includes("never-show-secret") &&
        !encrypted.includes("access_token"),
      "OAuth identity is encrypted separately"
    );

    await window.getByTestId("mcp-manage-close").click();
    await window.getByTestId("settings-back").click();
    async function start(text) {
      await prepareDraft(window, { approvalMode: "full-access" });
      await window.getByTestId("full-access-confirm-ok").click();
      await window.getByTestId("composer-input").fill(text);
      await window.getByTestId("composer-send").click();
    }
    async function consent() {
      const panel = window.getByTestId("interaction-panel");
      await panel
        .getByTestId("mcp-elicitation-form")
        .waitFor({ timeout: 30000 });
      await panel.getByTestId("mcp-field-allow").selectOption("true");
      await panel.getByTestId("mcp-elicitation-accept").click();
    }
    peer.expire();
    index = browsers().length;
    await start("Login for a protected account read");
    await consent();
    await fetch(await nextBrowser(index));
    await window
      .getByTestId("message-assistant")
      .last()
      .getByText("OAuth task complete", { exact: true })
      .waitFor({ timeout: 30000 });
    const completedCalls = peer.calls();
    for (const task of [
      "stop a browser login",
      "delegate then stop a browser login",
    ]) {
      peer.expire();
      index = browsers().length;
      await start(task);
      await consent();
      const url = await nextBrowser(index);
      await window.getByTestId("composer-stop").click();
      await window.getByTestId("composer-send").waitFor();
      let rejected = false;
      try {
        await fetch(url);
      } catch {
        rejected = true;
      }
      assert(
        rejected && peer.calls() === completedCalls,
        "Stopped task/child cannot resume through a late OAuth callback"
      );
      // Account replacement retires the old tools even if the new login is stopped.
      // Explicit settings login starts the next independent scenario, never the stopped call.
      await window.getByTestId("settings-open").click();
      await window.getByTestId("settings-category-integrations").click();
      index = browsers().length;
      await window.getByTestId("mcp-manage").click();
      await card.getByTestId("mcp-oauth-login").click();
      await fetch(await nextBrowser(index));
      await card.getByTestId("mcp-oauth-cancel").waitFor({ state: "hidden" });
      await card
        .getByTestId("mcp-status-remote")
        .getByText("已连接", { exact: true })
        .waitFor();
      await window.getByTestId("mcp-manage-close").click();
      await window.getByTestId("settings-back").click();
    }

    // Two trusted workspace declarations of the same SaaS receive separate accounts.
    peer.setMode("success");
    const paths = [join(homeDir, "scope-a"), join(homeDir, "scope-b")];
    for (const path of paths) {
      mkdirSync(path);
      writeFileSync(
        join(path, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            scoped: { type: "http", authMode: "oauth", url: peer.url },
          },
        })
      );
    }
    const owners = [];
    for (const path of paths)
      owners.push(
        await window.evaluate(async (path) => {
          const view = await window.codexlike.mcp.overview(path);
          await window.codexlike.mcp.trustWorkspace(
            path,
            view.workspace.digest,
            true
          );
          return (await window.codexlike.mcp.overview(path)).servers.find(
            (server) => server.source === "workspace"
          ).config.id;
        }, path)
      );
    index = browsers().length;
    const concurrent = window.evaluate(
      async ({ paths, owners }) => {
        await Promise.all(
          paths.map((path, i) => window.codexlike.mcp.login(owners[i], path))
        );
      },
      { paths, owners }
    );
    const urls = await Promise.all([
      nextBrowser(index),
      nextBrowser(index + 1),
    ]);
    await Promise.all(urls.map((url) => fetch(url)));
    await concurrent;
    const views = await window.evaluate(
      async (paths) =>
        Promise.all(paths.map((path) => window.codexlike.mcp.overview(path))),
      paths
    );
    assert(
      views.every(
        (view) =>
          view.servers.find((server) => server.source === "workspace")
            .status === "connected"
      ),
      "Both scoped accounts connect independently"
    );
    assert(
      !JSON.stringify(views).includes("never-show-secret"),
      "No client secret leaks into renderer views"
    );
    // Rotation is silent, persisted, and isolated from browser reauthorization.
    peer.enableRefresh();
    await window.getByTestId("settings-open").click();
    await window.getByTestId("settings-category-integrations").click();
    index = browsers().length;
    await window.getByTestId("mcp-manage").click();
    await card.getByTestId("mcp-oauth-login").click();
    await fetch(await nextBrowser(index));
    await card.getByTestId("mcp-oauth-cancel").waitFor({ state: "hidden" });
    await card
      .getByTestId("mcp-status-remote")
      .getByText("已连接", { exact: true })
      .waitFor();
    await window.getByTestId("mcp-manage-close").click();
    await window.getByTestId("settings-back").click();
    peer.expire();
    const browserCount = browsers().length;
    const refreshCount = () =>
      peer.requests.filter(
        (entry) =>
          new URLSearchParams(entry.body).get("grant_type") === "refresh_token"
      ).length;
    const beforeRefresh = refreshCount();
    await start("Silently refresh the protected account");
    await window
      .getByTestId("message-assistant")
      .last()
      .getByText("OAuth task complete", { exact: true })
      .waitFor({ timeout: 30000 });
    assert(
      browsers().length === browserCount &&
        refreshCount() === beforeRefresh + 1,
      "Expired token rotates once without interactive login"
    );

    // A forced process exit retains the encrypted grant, never the pending call.
    const releaseCall = peer.holdCalls();
    const beforePending = peer.calls();
    await start("Force exit during a remote call");
    const deadline = Date.now() + 20000;
    while (peer.calls() === beforePending && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 30));
    assert(
      peer.calls() === beforePending + 1,
      "Remote operation was sent once before forced exit"
    );
    if (process.platform === "win32")
      execFileSync("taskkill", ["/PID", String(app.process().pid), "/T", "/F"]);
    else app.process().kill("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 400));
    releaseCall();
    app = undefined;
    const restored = await launchApp({
      homeDir,
      env: {
        CODEXLIKE_TEST_OAUTH_HTTP: "1",
        CODEXLIKE_TEST_OAUTH_BROWSER: "capture",
      },
    });
    app = restored.app;
    window = restored.window;
    await window.getByTestId("settings-open").click();
    await window.getByTestId("settings-category-integrations").click();
    const restoredCard = window
      .getByTestId("mcp-server-item")
      .filter({ has: window.getByTestId("mcp-status-remote") });
    await restoredCard
      .getByTestId("mcp-status-remote")
      .getByText("已连接", { exact: true })
      .waitFor({ timeout: 30000 });
    assert(
      browsers().length === browserCount && peer.calls() === beforePending + 1,
      "Restart restores credentials without opening a browser or replaying the interrupted call"
    );
    await window.getByTestId("mcp-manage").click();
    await restoredCard.getByTestId("mcp-oauth-logout").click();
    await window.getByText("已退出「remote」", { exact: true }).waitFor();
    await restoredCard
      .getByTestId("mcp-status-remote")
      .getByText("未连接", { exact: true })
      .waitFor();
    await restoredCard.getByTestId("mcp-reconnect").click();
    await restoredCard
      .getByTestId("mcp-status-remote")
      .getByText("连接失败", { exact: true })
      .waitFor();
    const loggedOut = await window.evaluate(() =>
      window.codexlike.mcp.overview()
    );
    assert(
      loggedOut.servers.find((server) => server.config.name === "remote")
        .status === "failed" && browsers().length === browserCount,
      "Logout clears the grant and reconnect never launches login"
    );
    console.log(
      `[e2e] ${era} OAuth refresh/rotation, force-exit restore, no call replay and logout passed`
    );
    console.log(
      `[e2e] ${era} OAuth login, DCR/pre-registration, denial/cancel, main/child stop and concurrent workspace accounts passed`
    );
  } catch (error) {
    console.error(await app?.windows()[0]?.locator("body").innerText());
    throw error;
  } finally {
    if (app) await closeApp(app);
    provider.server.close();
    await peer.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
}
