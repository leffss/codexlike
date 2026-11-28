// E2E 浏览器工具（工单 11）：启动真实 Electron 应用 → mock 模型依次调用
// browser_navigate（打开本 E2E 自带的 fixture 页）→ browser_screenshot（整页截图）
// → 读取长网页 → 导航离开 → 最终文本。断言：默认单行、截图落盘与内嵌图片、
// 模型文本回填预算、导航后分页还原原次正文（未设附图开关）。
// 运行：pnpm test:e2e:browser（先全仓 build；本机需已有 Chromium 缓存或首次自动下载）。
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import {
  assert,
  closeApp,
  launchApp,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

/** 浏览器工具要抓取的 fixture 页（标题与正文唯一，便于断言） */
const FIXTURE_HTML = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>E2E 浏览器页</title></head>
<body><h1>浏览器工具 E2E</h1><p>fixture 正文内容 browser-e2e-ok</p></body></html>`;

const LONG_BODY = "原次网页中🙂 evidence ".repeat(6000);

/**
 * 一个端口同时提供：
 * - GET /page：浏览器 fixture 页
 * - POST /v1/chat/completions：OpenAI 兼容 mock——第 1 轮 browser_navigate、
 *   第 2 轮 browser_screenshot、之后读取长网页并导航离开；请求体记录供断言。
 */
async function main() {
  const {
    server,
    port,
    seenBodies: receivedBodies,
  } = await startMockProvider(
    (ctx, { index }) => {
      if (index === 1) {
        ctx.toolCallRound("call-e2e-nav", "browser_navigate", {
          url: `http://127.0.0.1:${ctx.port}/page`,
        });
        return;
      }
      if (index === 2) {
        ctx.toolCallRound("call-e2e-shot", "browser_screenshot", {});
        return;
      }
      if (index === 3 || index === 5) {
        ctx.toolCallRound(`nav-${index}`, "browser_navigate", {
          url: `http://127.0.0.1:${ctx.port}/${index === 3 ? "long" : "after"}`,
        });
        return;
      }
      if (index === 4) {
        ctx.toolCallRound("read-original", "browser_read", {});
        return;
      }
      ctx.textChunksRound(["截图已收到，", "浏览器工具链路 OK"]);
    },
    (req, res) => {
      if (
        req.method !== "GET" ||
        !["/page", "/long", "/after"].includes(req.url)
      ) {
        return false;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        req.url === "/page"
          ? FIXTURE_HTML
          : req.url === "/long"
            ? `<!doctype html><meta charset="utf-8"><title>原次长网页</title><body>${LONG_BODY}</body>`
            : "<!doctype html><title>Changed page</title><body>changed</body>"
      );
      return true;
    }
  );
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-browser-"));
  mkdirSync(join(homeDir, "workspace"));

  let app;
  try {
    // 1) 预置 Profile + 建任务
    const launched = await launchApp({ homeDir });
    app = launched.app;
    const window = launched.window;
    await window.getByTestId("settings-open").click();
    await window.getByTestId("profile-create").click();
    const profileForm = window.locator("form");
    await profileForm.getByLabel("名称").fill("Mock");
    await profileForm.getByLabel("baseURL").fill(`http://127.0.0.1:${port}/v1`);
    await profileForm.getByLabel("API Key").fill("sk-e2e");
    await profileForm.getByLabel("模型 1").fill("mock-model");
    // 设置页有多个「保存」按钮（Profile 表单与搜索源区），限定在表单内点击
    await profileForm.getByRole("button", { name: /保存|创建/ }).click();
    await window.getByText("Mock").first().waitFor();
    await window.getByTestId("settings-back").click();
    await prepareDraft(window, { approvalMode: "assist" });
    console.log("[e2e] 应用启动、Profile 与任务就绪");

    // 2) 发消息 → mock 模型依次调 navigate / screenshot
    await window.getByTestId("composer-input").fill("打开 fixture 页并截图");
    await window.getByTestId("composer-send").click();

    // 卡片渲染证明工具链路已启动；运行和完成都默认单行收起（ADR 0036）。
    // 等轮完成（composer-send 恢复为空闲）后展开，才按需加载原次详情。
    const navCard = window
      .locator(
        '[data-testid="tool-call-card"][data-tool-name="browser_navigate"]'
      )
      .first();
    await navCard.waitFor({ timeout: 60_000 });
    await window.getByTestId("composer-send").waitFor({ timeout: 60_000 });

    // navigate 卡片：真实 Chromium 打开 fixture，输出含页面标题
    await navCard.getByTestId("tool-call-toggle").click();
    await navCard
      .getByText("已打开「E2E 浏览器页」")
      .waitFor({ timeout: 60_000 });
    console.log("[e2e] browser_navigate 在 Electron 主进程内真实执行");

    // screenshot 卡片：输出含保存路径，且卡片内嵌截图图片（IPC 读回 dataURL）
    const shotCard = window.locator(
      '[data-testid="tool-call-card"][data-tool-name="browser_screenshot"]'
    );
    await shotCard.getByTestId("tool-call-toggle").click();
    await shotCard.getByText("整页截图已保存").waitFor({ timeout: 60_000 });
    await shotCard
      .getByTestId("tool-call-screenshot")
      .waitFor({ timeout: 60_000 });
    console.log("[e2e] 截图卡片内嵌图片渲染（写盘 → toolImage IPC → img）");

    // 3) 按公开历史中的宿主调用 ID 定位截图；provider ID 只用于模型协议配对。
    const screenshotCall = await window.evaluate(async () => {
      const tasks = await window.codexlike.tasks.list();
      if (tasks.length !== 1) throw new Error("本场景必须只有一个任务");
      const history = await window.codexlike.tasks.messages(tasks[0].id);
      const shots = history.filter(
        (entry) =>
          entry.kind === "tool-call" &&
          entry.call.toolName === "browser_screenshot"
      );
      if (shots.length !== 1) throw new Error("应持久化唯一一条截图调用");
      return shots[0].call;
    });
    assert(!screenshotCall.isError, "截图工具记录不得标记为失败");
    const shotFile = join(
      homeDir,
      "tasks",
      screenshotCall.taskId,
      "screenshots",
      `${screenshotCall.id}.png`
    );
    assert(existsSync(shotFile), `截图未按宿主调用 ID 落盘：${shotFile}`);
    const imageUrl = await shotCard
      .getByTestId("tool-call-screenshot")
      .getAttribute("src");
    assert(
      imageUrl ===
        `data:image/png;base64,${readFileSync(shotFile).toString("base64")}`,
      "卡片图片必须对应该条持久化调用的真实截图文件"
    );
    console.log(`[e2e] 截图已按宿主调用 ID 落盘并与卡片图片一致：${shotFile}`);

    // 4) 最终回复可见；第三轮请求体里工具结果以文本回填（默认降级：无 image_url）
    await window
      .getByTestId("message-assistant")
      .getByText("浏览器工具链路 OK")
      .waitFor({ timeout: 30_000 });
    assert(receivedBodies.length >= 3, "模型请求数不足三轮");
    const third = receivedBodies[2];
    const screenshotResults = JSON.parse(third).messages.filter(
      (message) =>
        message.role === "tool" && message.tool_call_id === "call-e2e-shot"
    );
    assert(
      screenshotResults.length === 1,
      "截图工具结果仍须按原 provider 调用 ID 恰好回填一次"
    );
    assert(
      third.includes("browser_screenshot"),
      "第三轮请求未回填截图工具结果"
    );
    assert(
      third.includes("image_url") === false,
      "默认（未开附图开关）不应包含 image_url"
    );
    console.log("[e2e] 工具结果以文本回填模型（降级路径）；最终回复可见");

    const readResult = JSON.parse(receivedBodies[4]).messages.find(
      (message) =>
        message.role === "tool" && message.tool_call_id === "read-original"
    );
    assert(
      Buffer.byteLength(readResult.content) <= 8192,
      "网页模型结果必须符合 8 KiB 预算"
    );
    assert(
      readResult.content.includes("原次长网页") &&
        readResult.content.includes(`/long`),
      "网页投影必须保留标题和原次 URL"
    );
    assert(
      readResult.content.includes("原次网页中🙂 evidence"),
      "网页投影必须包含正文证据"
    );
    const readCard = window.locator(
      '[data-testid="tool-call-card"][data-tool-name="browser_read"]'
    );
    assert(
      (await readCard.getByTestId("tool-call-output").count()) === 0,
      "网页工具默认单行收起"
    );
    await readCard.getByTestId("tool-call-toggle").click();
    await readCard.getByTestId("tool-call-output-next").click();
    await readCard
      .locator("[data-page-offset]")
      .filter({ hasText: "原次网页中" })
      .first()
      .waitFor();
    const restored = await window.evaluate(async () => {
      const [task] = await window.codexlike.tasks.list();
      const history = await window.codexlike.tasks.messages(task.id);
      const entry = history.find(
        (item) =>
          item.kind === "tool-call" && item.call.toolName === "browser_read"
      );
      let offset = 0;
      let text = "";
      do {
        const page = await window.codexlike.tasks.toolResultDetails(
          task.id,
          entry.call.id,
          offset,
          "output"
        );
        text += page.text;
        offset = page.nextOffset;
      } while (offset !== null);
      return text;
    });
    assert(
      restored ===
        `标题：原次长网页\n地址：http://127.0.0.1:${port}/long\n\n${LONG_BODY.trim()}`,
      "页面导航后详情分页必须还原已捕获的完整原次正文"
    );
    console.log(
      `[e2e] 原次网页 ${Buffer.byteLength(restored)}B → 模型投影 ${Buffer.byteLength(readResult.content)}B；导航后分页还原通过`
    );
    await closeApp(app);
    console.log("[e2e] 浏览器工具 E2E 通过 ✅");
  } catch (error) {
    console.error("[e2e] 浏览器工具 E2E 失败 ❌", error);
    process.exitCode = 1;
    try {
      await closeApp(app);
    } catch {
      // 已关闭
    }
  } finally {
    server.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
}

await main();
