import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttpMcpFixture } from "../../agent-core/tests/mcp/fixtures/http-mcp-server.mjs";
import {
  assert,
  launchApp,
  closeApp,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const era = process.argv[2] ?? "legacy";
let version = png;
const peer = await startHttpMcpFixture({
  era,
  capabilities: { resources: {} },
  resources: [
    { uri: "fixture://image", name: "Image" },
    { uri: "fixture://app", name: "App" },
    { uri: "fixture://broken", name: "Broken" },
    { uri: "fixture://large", name: "Large" },
  ],
  resourceContents: (_attempt, uri) => [
    {
      uri,
      mimeType: uri.endsWith("app") ? "text/html" : "image/png",
      blob: uri.endsWith("app")
        ? Buffer.from(
            "<script>globalThis.REMOTE_EXECUTED=true</script>"
          ).toString("base64")
        : uri.endsWith("broken")
          ? Buffer.from("broken").toString("base64")
          : uri.endsWith("large")
            ? Buffer.alloc(1024 * 1024 + 1).toString("base64")
            : version,
    },
  ],
});
let modelFailure;
const provider = await startMockProvider((ctx, { body }) => {
  try {
    const request = JSON.parse(body);
    const raw = JSON.stringify(request.messages);
    if (request.model === "vision") {
      assert(
        raw.includes("data:image/png;base64," + png),
        "capable model receives fixed PNG bytes"
      );
      assert(
        raw.includes("text/html"),
        "unsupported format retains attachment metadata"
      );
      assert(
        !raw.includes(
          Buffer.from(
            "<script>globalThis.REMOTE_EXECUTED=true</script>"
          ).toString("base64")
        ),
        "opaque application bytes are absent from model request"
      );
    } else {
      assert(
        !raw.includes("image_url"),
        "current text model receives no historical image bytes"
      );
      assert(
        raw.includes("模型未声明图片输入支持"),
        "unsupported model sees precise unread limitation"
      );
    }
    ctx.textRound(
      request.model === "vision" ? "Binary accepted" : "Text metadata accepted"
    );
  } catch (error) {
    modelFailure = error;
    ctx.textRound("Model assertion failed");
  }
});
const homeDir = mkdtempSync(join(tmpdir(), "mcp-binary-e2e-"));
mkdirSync(join(homeDir, "workspace"));
writeFileSync(
  join(homeDir, "workspace", ".mcp.json"),
  JSON.stringify({ mcpServers: { binary: { type: "http", url: peer.url } } })
);
let app;
try {
  let launched = await launchApp({ homeDir });
  app = launched.app;
  let window = launched.window;
  await window.getByTestId("settings-open").click();
  await window.getByTestId("profile-create").click();
  const drawer = window.getByTestId("provider-drawer");
  await drawer.getByTestId("provider-name-input").fill("Binary mock");
  await drawer
    .getByTestId("provider-baseurl-input")
    .fill(`http://127.0.0.1:${provider.port}/v1`);
  await drawer.getByTestId("provider-apikey-input").fill("sk-e2e");
  await drawer.getByTestId("provider-drawer-next").click();
  await drawer.getByTestId("provider-manual-input").fill("vision\ntext");
  await drawer.getByTestId("provider-manual-add").click();
  await drawer.getByTestId("provider-model-image-input-vision").check();
  await drawer.getByTestId("provider-drawer-save").click();
  await drawer.waitFor({ state: "hidden" });
  await window.getByTestId("settings-back").click();
  await prepareDraft(window);
  await window.getByTestId("settings-open").click();
  await window.getByTestId("settings-category-integrations").click();
  await window.getByTestId("mcp-workspace-accept").click();
  await window.getByTestId("settings-back").click();
  async function attach(index) {
    await window.getByTestId("mcp-resources-open").click();
    await window.getByTestId("mcp-resource-attach").nth(index).click();
  }
  await attach(0);
  await window.getByTestId("mcp-resource-attached").first().waitFor();
  await window
    .getByTestId("mcp-resource-attached")
    .first()
    .locator("summary")
    .click();
  await window
    .getByTestId("mcp-resource-image")
    .first()
    .evaluate((img) => img.decode());
  assert(
    await window
      .getByTestId("mcp-resource-image")
      .first()
      .evaluate((img) => img.complete && img.naturalWidth === 1),
    "initial task preview decodes the validated static PNG"
  );
  await attach(1);
  await window.getByTestId("mcp-resource-attached").nth(1).waitFor();
  await window
    .getByTestId("mcp-resource-attached")
    .nth(1)
    .locator("summary")
    .click();
  await window
    .getByText("应用不支持此格式的预览或模型输入，模型未读取", { exact: true })
    .first()
    .waitFor();
  assert(
    await window.evaluate(() => !globalThis.REMOTE_EXECUTED),
    "binary HTML never executes"
  );
  await attach(2);
  await window
    .getByText(/PNG 图片损坏或内容无效/)
    .first()
    .waitFor();
  assert(
    (await window.getByTestId("mcp-resource-attached").count()) === 2,
    "corrupt image leaves original attachments intact"
  );
  await window.getByTestId("mcp-resource-close").click();
  await attach(3);
  await window
    .getByText(/超过 1 MiB/)
    .first()
    .waitFor();
  assert(
    (await window.getByTestId("mcp-resource-attached").count()) === 2,
    "oversized image leaves original attachments intact"
  );
  await window.getByTestId("mcp-resource-close").click();
  assert(
    provider.seenBodies.length === 0,
    "resource attachment never automatically calls model"
  );
  const reads = peer.requests.filter(
    (r) => r.rpc?.method === "resources/read"
  ).length;
  version = Buffer.from("changed remote").toString("base64");
  await closeApp(app);
  app = undefined;
  launched = await launchApp({ homeDir });
  app = launched.app;
  window = launched.window;
  await window
    .getByTestId("mcp-resource-attached")
    .nth(1)
    .waitFor({ timeout: 20000 });
  assert(
    peer.requests.filter((r) => r.rpc?.method === "resources/read").length ===
      reads,
    "unsent restart restores binary snapshot without remote reads"
  );
  await window.getByTestId("composer-input").fill("Review binary image");
  await window.getByTestId("composer-send").click();
  await window
    .getByText("Binary accepted", { exact: true })
    .first()
    .waitFor({ timeout: 20000 });
  if (modelFailure) throw modelFailure;
  const profileId = await window.evaluate(
    async () => (await window.codexlike.providerProfiles.list())[0].id
  );
  await window.getByTestId("model-thinking-select").click();
  await window
    .getByTestId(`model-thinking-model-option-${profileId}::text`)
    .click();
  await window.getByTestId("composer-input").fill("Continue using text model");
  await window.getByTestId("composer-send").click();
  await window
    .getByText("Text metadata accepted", { exact: true })
    .first()
    .waitFor({ timeout: 20000 });
  if (modelFailure) throw modelFailure;
  await closeApp(app);
  app = undefined;
  launched = await launchApp({ homeDir });
  app = launched.app;
  window = launched.window;
  await window.getByTestId("task-item").first().click();
  await window
    .getByTestId("mcp-resource-message")
    .first()
    .locator("summary")
    .click();
  await window.getByTestId("mcp-resource-image").first().waitFor();
  assert(
    (await window
      .getByTestId("mcp-resource-image")
      .first()
      .getAttribute("src")) === `data:image/png;base64,${png}`,
    "history displays exact accepted image version"
  );
  assert(
    peer.requests.filter((r) => r.rpc?.method === "resources/read").length ===
      reads,
    "history restart never rereads remote"
  );
  console.log(`MCP binary resources ${era} passed`);
} finally {
  if (app) await closeApp(app);
  provider.server.close();
  await peer.close();
  rmSync(homeDir, { recursive: true, force: true });
}
