// Opt-in real, anonymous read-only acceptance. Run after pnpm build, never in automated suites.
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  assert,
  launchApp,
  closeApp,
  createProfileInSettings,
  prepareDraft,
  startMockProvider,
} from "../../packages/desktop/e2e/helpers.mjs";
assert(
  process.env.MCP_REAL_SERVICE === "1",
  "set MCP_REAL_SERVICE=1 to opt into public network acceptance"
);
const homeDir = mkdtempSync(join(tmpdir(), "mcp-real-service-"));
mkdirSync(join(homeDir, "workspace"));
let selected;
const observations = [];
const provider = await startMockProvider((ctx, { body }) => {
  const request = JSON.parse(body);
  if (request.messages.at(-1)?.role === "tool") {
    const output = JSON.stringify(request.messages.at(-1));
    observations.push({
      service: selected.name,
      bytes: Buffer.byteLength(output),
      hasDocumentationUrl: /https:\/\//.test(output),
      outputHash: createHash("sha256").update(output).digest("hex"),
      excerpt: output.slice(0, 180),
    });
    return ctx.textRound(`Public search complete: ${selected.name}`);
  }
  const exposed = request.tools.find(
    (tool) => tool.function.name === selected.tool.name
  );
  assert(
    exposed,
    "discovered search tool appears in actual task model inventory"
  );
  assert(
    exposed.function.parameters.properties.query,
    "current discovered schema has query parameter"
  );
  ctx.toolCallRound(`search-${selected.name}`, selected.tool.name, {
    query: selected.query,
  });
});
let app;
const records = [];
try {
  const launched = await launchApp({ homeDir });
  app = launched.app;
  const window = launched.window;
  await window.getByTestId("settings-open").click();
  await createProfileInSettings(window, {
    name: "Local acceptance model",
    baseURL: `http://127.0.0.1:${provider.port}/v1`,
    apiKey: "local-fake-key",
    models: ["mock-model"],
  });
  await window.getByTestId("settings-category-integrations").click();
  for (const service of [
    {
      name: "cloudflare",
      url: "https://docs.mcp.cloudflare.com/mcp",
      search: "search_cloudflare_documentation",
      query: "Cloudflare Workers fetch handler",
    },
    {
      name: "microsoft",
      url: "https://learn.microsoft.com/api/mcp",
      search: "microsoft_docs_search",
      query: "Azure Functions HTTP trigger",
    },
  ]) {
    await window.getByTestId("mcp-add-server").click();
    await window.getByTestId("mcp-form-type").selectOption("http");
    await window.getByTestId("mcp-form-name").fill(service.name);
    await window.getByTestId("mcp-form-url").fill(service.url);
    await window.getByTestId("mcp-form-submit").click();
    await window
      .getByTestId(`mcp-status-${service.name}`)
      .getByText("已连接", { exact: true })
      .waitFor({ timeout: 30000 });
    const view = await window.evaluate(
      async (name) =>
        (await window.codexlike.mcp.overview()).servers.find(
          (server) => server.config.name === name
        ),
      service.name
    );
    const tool = view.tools.find(
      (tool) => tool.originalName === service.search
    );
    assert(
      tool && tool.parameters.properties.query,
      "rediscovered current search schema, no hardcoded tool definition"
    );
    records.push({
      name: service.name,
      endpoint: service.url,
      auth: "anonymous; no headers, OAuth, account or registration",
      protocol: view.protocol,
      tools: view.tools.map(({ originalName, parameters }) => ({
        name: originalName,
        parameters,
      })),
      request: { name: tool.originalName, arguments: { query: service.query } },
    });
    selected = { ...service, tool };
    await window.getByTestId("settings-back").click();
    await prepareDraft(window, { approvalMode: "assist" });
    await window
      .getByTestId("composer-input")
      .fill(`Public documentation search ${service.name}`);
    await window.getByTestId("composer-send").click();
    await window
      .getByText(`Public search complete: ${service.name}`, { exact: true })
      .first()
      .waitFor({ timeout: 45000 });
    const messages = await window.evaluate(async () => {
      const task = (await window.codexlike.tasks.list())[0];
      return window.codexlike.tasks.messages(task.id);
    });
    assert(
      !JSON.stringify(messages).includes('"isError":true'),
      "actual task search has no tool error"
    );
    await window.getByTestId("settings-open").click();
    await window.getByTestId("settings-category-integrations").click();
  }
  assert(
    observations.length === 2 &&
      observations.every(
        (result) => result.bytes > 200 && result.hasDocumentationUrl
      ),
    "both actual task searches returned documentation results"
  );
  const report = {
    date: new Date().toISOString(),
    localDate: new Date().toLocaleString("sv-SE", {
      timeZone: "Asia/Shanghai",
    }),
    baseline: execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim(),
    bundleSha256: createHash("sha256")
      .update(readFileSync("packages/desktop/dist/main.cjs"))
      .digest("hex"),
    records,
    observations,
    limitations:
      "Only anonymous modern HTTP tool discovery and one read-only search per service. Real OAuth, legacy, resources/prompts operations, subscriptions, binary and form/url elicitation are unverified; local fixtures cover them separately.",
  };
  writeFileSync(
    resolve(".scratch/remote-mcp/real-service-acceptance.json"),
    JSON.stringify(report, null, 2) + "\n"
  );
  console.log(JSON.stringify(report, null, 2));
} finally {
  await closeApp(app);
  await new Promise((resolve) => provider.server.close(resolve));
  rmSync(homeDir, { recursive: true, force: true });
}
