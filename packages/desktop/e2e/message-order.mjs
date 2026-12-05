// E2E 时序保真（消息流重构票 01，GLOSSARY「消息段」）：一轮
// 「思考 → 正文 → 工具调用 → 思考 → 正文」交错回复在 DOM 中按事件发生
// 顺序排列——思考段不再被提升到轮次顶部合并、工具调用之后产生的正文
// 显示在工具卡之后。断言方式为严格 testid 序列（不靠文本过滤），
// 并验证思考折叠块与工具卡在新结构下的折叠交互不变、重启恢复形状。
// ADR 0015 起过程段平铺常驻（已工作折叠区移除），时序断言直接进行；
// 被隔断的中间正文以过程卡（默认收起）呈现，也是断言对象。
// ADR 0041 二期票 05 起同轮两张已完成思考卡收成一个 thinking-fold 锚点
// （位置 = 首张思考卡，展开后按原时序见原卡）；重启恢复每轮只有一条
// 终态思考，仍按单卡呈现，序列断言保持 thinking-block。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import {
  assert,
  closeApp,
  launchApp,
  NARROW_WIDTH,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

/**
 * 消息流段序列：每个列表项（li）自身的 testid，或其第一个带
 * testid 的子孙元素（thinking 块的 testid 在 details 上、li 是布局壳）。
 * 轮次分组（票 04）后嵌套轮内 ol 的 li 同样按 DOM 序收集。
 */
async function segmentOrder(window) {
  return window.evaluate(() => {
    const stream = document.querySelector('[data-testid="message-stream"]');
    if (stream === null) return null;
    return [...stream.querySelectorAll("ol > li")].map((li) => {
      if (li.hasAttribute("data-testid")) return li.dataset.testid;
      const inner = li.querySelector("[data-testid]");
      return inner === null ? null : inner.dataset.testid;
    });
  });
}

/** 在渲染进程按当前本地日历重算，重启不能沿用旧短标签。 */
async function assertCompletedTime(window, iso) {
  const actual = await window
    .getByTestId("assistant-completed-at")
    .evaluate((time) => {
      const completed = new Date(time.dateTime);
      const now = new Date();
      const parts = new Intl.DateTimeFormat("en-CA", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      }).formatToParts(completed);
      const part = (name) => parts.find((item) => item.type === name).value;
      const date = `${part("year")}-${part("month")}-${part("day")}`;
      const hm = `${part("hour")}:${part("minute")}`;
      const sameYear = completed.getFullYear() === now.getFullYear();
      const sameDay = completed.toDateString() === now.toDateString();
      return {
        iso: time.dateTime,
        label: time.textContent,
        title: time.title,
        expectedLabel: sameDay
          ? hm
          : `${sameYear ? date.slice(5) : date} ${hm}`,
        expectedTitle: `${date} ${hm}:${part("second")}`,
      };
    });
  assert(actual.iso === iso, "完成时间 ISO 必须保持终态消息原值");
  assert(
    actual.label === actual.expectedLabel,
    `短标签应按当前本地日期重算：${JSON.stringify(actual)}`
  );
  assert(actual.title === actual.expectedTitle, "title 应显示本地完整日期及秒");
}

async function assertCopyState(window, name) {
  const button = window.getByTestId("assistant-copy");
  assert(
    (await button.getAttribute("aria-label")) === name,
    `复制入口名称应为 ${name}`
  );
  assert(
    (await button.getAttribute("title")) === name,
    `复制入口 title 应为 ${name}`
  );
  assert((await button.textContent()) === "", "图标按钮不应残留可见文字");
  assert(
    (await button.locator('svg[aria-hidden="true"]').count()) === 1,
    "图标应从无障碍树隐藏"
  );
  assert(
    (await button.locator("svg rect").count()) === (name === "已复制" ? 0 : 1),
    "成功显示勾，其他状态显示复制图标"
  );
}

async function main() {
  const finalMarkdown =
    "**结论：内容正确**\n\n保留 Markdown，行内 `code` 与正文同色\n\n```ts\nconst ok = true;\n```";
  let finishFinal;
  const { server, port, seenBodies } = await startMockProvider(
    (ctx, { index }) => {
      if (index === 1) {
        // 第 1 轮：思考 → 正文（半段）→ read_file 工具调用（真实执行）
        ctx.send({
          delta: { reasoning_content: "先思考怎么读" },
          finish_reason: null,
        });
        ctx.send({ delta: { content: "先读文件，" }, finish_reason: null });
        ctx.toolCallRound("order-c1", "read_file", { path: "note.txt" });
        return;
      }
      if (index === 2) {
        // 第 2 轮（工具回填后）：再思考 → 最终正文
        ctx.send({
          delta: { reasoning_content: "再核对一遍" },
          finish_reason: null,
        });
        ctx.send({ delta: { content: finalMarkdown }, finish_reason: null });
        // 显式门控终态，保证测试可观察流式正文与终态时间的分界。
        finishFinal = () => ctx.finishWith("stop");
        return;
      }
      ctx.textRound("收到");
    }
  );
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-order-"));
  const workspaceDir = join(homeDir, "workspace");
  mkdirSync(workspaceDir);
  writeFileSync(join(workspaceDir, "note.txt"), "时序 e2e 预置内容");

  let app;
  try {
    const first = await launchApp({ homeDir });
    app = first.app;
    let window = first.window;

    // 准备：设置页创建 Profile（baseURL 指向本地 mock）→ 新建任务
    await window.getByTestId("settings-open").click();
    await window.getByTestId("profile-create").click();
    const profileForm = window.locator("form");
    await profileForm.getByLabel("名称").fill("Mock");
    await profileForm.getByLabel("baseURL").fill(`http://127.0.0.1:${port}/v1`);
    await profileForm.getByLabel("API Key").fill("sk-e2e");
    await profileForm.getByLabel("模型 1").fill("mock-model");
    await window
      .locator("form")
      .getByRole("button", { name: /保存|创建/ })
      .click();
    await window.getByText("Mock").first().waitFor();
    await window.getByTestId("settings-back").click();
    await prepareDraft(window);

    // 从公开事件接口记录终态消息，不通过数据库或 UI 当前时间反推。
    await window.evaluate(() => {
      window.messageCompletion = null;
      window.removeCompletionListener = window.codexlike.onTaskEvent(
        ({ event }) => {
          if (event.type === "assistant-done")
            window.messageCompletion = event.message;
        }
      );
    });

    // 发送消息：模型按「思考 → 正文 → 工具 → 思考 → 正文」交错输出
    await window.getByTestId("composer-input").fill("读一下 note.txt");
    await window.getByTestId("composer-send").click();
    for (let tick = 0; tick < 100 && seenBodies.length < 2; tick++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(seenBodies.length === 2, `预期 2 个请求，实际 ${seenBodies.length}`);
    await window
      .getByTestId("message-assistant")
      .getByText("结论：内容正确")
      .waitFor({ timeout: 20_000 });
    assert(
      (await window.getByTestId("assistant-actions").count()) === 0,
      "整轮流式期间不应显示任何正文操作栏"
    );
    assert(typeof finishFinal === "function", "最终回复应已到达终态门控");
    finishFinal();
    await window
      .getByTestId("assistant-completed-at")
      .waitFor({ timeout: 10_000 });
    const completedAt = await window
      .getByTestId("assistant-completed-at")
      .getAttribute("datetime");
    await assertCompletedTime(window, completedAt);
    const terminalMessage = await window.evaluate(() => {
      window.removeCompletionListener();
      return window.messageCompletion;
    });
    assert(
      completedAt === terminalMessage?.createdAt,
      "完成时间必须来自 assistant-done 的终态消息"
    );
    await assertCopyState(window, "复制");

    // 真实系统剪贴板读回：当前段原始 Markdown，不含过程正文和界面文案。
    await window.clock.install();
    await window.clock.pauseAt(new Date(Date.now() + 1000));
    await app.evaluate(({ clipboard }) => clipboard.writeText("复制前哨兵"));
    await window.getByTestId("assistant-copy").click();
    await window
      .getByTestId("assistant-copy-feedback")
      .filter({ hasText: "已复制" })
      .waitFor({ state: "attached" });
    await assertCopyState(window, "已复制");
    assert(
      (await window
        .getByTestId("assistant-copy-feedback")
        .getAttribute("class")) === "sr-only",
      "成功状态只向屏幕阅读器播报"
    );
    // Windows 上 Chromium 写剪贴板会把 \n 规范化为 \r\n，读出后还原再比对内容。
    const firstCopied = await app.evaluate(async ({ clipboard }) =>
      (await clipboard.readText()).replace(/\r\n/g, "\n")
    );
    // 使用渲染器时钟精确验证两秒边界，避免额外真实等待。
    await window.clock.runFor(1999);
    await assertCopyState(window, "已复制");
    await window.clock.runFor(1);
    await assertCopyState(window, "复制");
    assert(
      (await window.getByTestId("assistant-copy-feedback").textContent()) ===
        "",
      "复位后成功反馈清空"
    );

    // 在成功计时仍未结束时再次复制；后续失败不应被旧成功定时器清空。
    await window.getByTestId("assistant-copy").click();
    await window
      .getByTestId("assistant-copy-feedback")
      .filter({ hasText: "已复制" })
      .waitFor({ state: "attached" });

    // 仅替换外部 Clipboard 边界模拟一次拒绝，重试恢复真实系统写入。
    await window.evaluate(() => {
      const clipboard = navigator.clipboard;
      const original = clipboard.writeText.bind(clipboard);
      clipboard.writeText = () => {
        clipboard.writeText = original;
        return Promise.reject(
          new DOMException("测试拒绝剪贴板", "NotAllowedError")
        );
      };
    });
    await window.getByTestId("assistant-copy").click();
    await window
      .getByTestId("assistant-copy-feedback")
      .filter({ hasText: "复制失败，请重试" })
      .waitFor();
    await assertCopyState(window, "重试复制");
    assert(
      await window.getByTestId("assistant-copy-feedback").isVisible(),
      "失败提示应保持可见"
    );
    await window.clock.runFor(2000);
    await assertCopyState(window, "重试复制");
    await app.evaluate(({ clipboard }) => clipboard.writeText("重试前哨兵"));
    await window.getByTestId("assistant-copy").click();
    await window
      .getByTestId("assistant-copy-feedback")
      .filter({ hasText: "已复制" })
      .waitFor({ state: "attached" });
    await assertCopyState(window, "已复制");
    const retriedCopied = await app.evaluate(async ({ clipboard }) =>
      (await clipboard.readText()).replace(/\r\n/g, "\n")
    );
    await window.clock.runFor(2000);
    await assertCopyState(window, "复制");
    await window.clock.resume();

    // 浅/深主题下的窄窗口布局与截图；独立临时目录保留给人工验收。
    const screenshots = mkdtempSync(
      join(tmpdir(), "codexlike-message-actions-screenshots-")
    );
    console.log(`[e2e:message-order] 消息操作栏截图目录 ${screenshots}`);
    const originalTheme = await window.evaluate(
      () => document.documentElement.dataset.theme
    );
    const originalViewport = await window.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }));
    try {
      // 窄窗基线（1100）的理由与取值归 helpers.mjs 的 NARROW_WIDTH 单点说明
      await app.evaluate(
        ({ BrowserWindow }, width) =>
          BrowserWindow.getAllWindows()[0].setContentSize(width, 720),
        NARROW_WIDTH
      );
      await window.waitForFunction(
        (width) => window.innerWidth === width,
        NARROW_WIDTH
      );
      for (const theme of ["light", "dark"]) {
        if (
          (await window.evaluate(
            () => document.documentElement.dataset.theme
          )) !== theme
        ) {
          await window.getByTestId("theme-toggle").click();
        }
        await window.waitForFunction(
          (expected) => document.documentElement.dataset.theme === expected,
          theme
        );
        await window.getByTestId("assistant-actions").scrollIntoViewIfNeeded();
        const layout = await window
          .getByTestId("assistant-actions")
          .evaluate((element) => {
            const actions = element.getBoundingClientRect();
            const copy = element
              .querySelector('[data-testid="assistant-copy"]')
              .getBoundingClientRect();
            const time = element.querySelector("time").getBoundingClientRect();
            const content = element.parentElement
              .querySelector('[data-testid="assistant-content"]')
              .getBoundingClientRect();
            const stream = element.closest('[data-testid="message-stream"]');
            const bounds = stream.getBoundingClientRect();
            const probe = document.createElement("span");
            probe.style.color = "var(--fg-muted)";
            element.append(probe);
            const themed =
              getComputedStyle(element).color === getComputedStyle(probe).color;
            probe.remove();
            // 行内代码与其所在正文段落同色（靠灰底区分）：2026-11-27 用户
            // 反馈红色内联码太显眼；直接比段落计算色，正文改色时断言仍跟随。
            const inlineCode = element.parentElement.querySelector(
              '[data-testid="assistant-content"] p code'
            );
            const inlineCodeColor =
              inlineCode === null ? null : getComputedStyle(inlineCode).color;
            const inlineBodyColor =
              inlineCode?.parentElement == null
                ? null
                : getComputedStyle(inlineCode.parentElement).color;
            return {
              themed,
              inlineCodeColor,
              inlineBodyColor,
              iconSize: copy.width === 28 && copy.height === 28,
              below: actions.top >= content.bottom,
              contained: [copy, time].every(
                (rect) =>
                  rect.width > 0 &&
                  rect.height > 0 &&
                  rect.left >= bounds.left &&
                  rect.right <= bounds.right &&
                  rect.top >= bounds.top &&
                  rect.bottom <= bounds.bottom
              ),
              separate:
                copy.right <= time.left ||
                time.right <= copy.left ||
                copy.bottom <= time.top ||
                time.bottom <= copy.top,
              noOverflow:
                stream.scrollWidth <= stream.clientWidth + 1 &&
                document.documentElement.scrollWidth <= window.innerWidth,
            };
          });
        assert(layout.themed, `${theme} 操作栏应使用主题弱化前景色`);
        assert(
          layout.inlineCodeColor !== null &&
            layout.inlineCodeColor === layout.inlineBodyColor,
          `${theme} 行内代码应与所在正文段落同色（靠灰底区分，不再红色抢注意力）：${JSON.stringify(layout)}`
        );
        assert(
          layout.iconSize &&
            layout.below &&
            layout.contained &&
            layout.separate &&
            layout.noOverflow,
          `${theme} 窄窗口操作栏应位于正文下方、完整可见、不重叠且无横向溢出：${JSON.stringify(layout)}`
        );
        await window.screenshot({
          path: join(screenshots, `message-actions-${theme}-narrow.png`),
        });
      }
    } finally {
      await app.evaluate(
        ({ BrowserWindow }, viewport) =>
          BrowserWindow.getAllWindows()[0].setContentSize(
            viewport.width,
            viewport.height
          ),
        originalViewport
      );
      if (
        (await window.evaluate(
          () => document.documentElement.dataset.theme
        )) !== originalTheme
      ) {
        await window.getByTestId("theme-toggle").click();
      }
      // Windows 125% 缩放下原生窗口往返取整可能偏差 1 CSS px（802 → 803）。
      await window.waitForFunction(
        ({ viewport, theme }) =>
          Math.abs(window.innerWidth - viewport.width) <= 1 &&
          Math.abs(window.innerHeight - viewport.height) <= 1 &&
          document.documentElement.dataset.theme === theme,
        { viewport: originalViewport, theme: originalTheme }
      );
    }

    // ---- 场景 1：轮完成后段序列（平铺常驻，ADR 0015）----
    let order = await segmentOrder(window);
    assert(Array.isArray(order), "消息流不存在");
    assert(
      JSON.stringify(order) ===
        JSON.stringify([
          "message-turn",
          "message-user",
          "thinking-fold",
          "process-text-block",
          "tool-call-card",
          "message-assistant",
        ]),
      `消息段顺序与事件发生顺序不一致：${JSON.stringify(order)}`
    );
    assert(
      (await window.getByTestId("assistant-actions").count()) === 1,
      "仅最终正文显示操作栏"
    );

    // 各段内容归属正确：同轮两段思考收成一个锚点（二期票 05），
    // 锚点位置 = 首张思考卡；展开后按原时序呈现两张原卡。被工具隔断的
    // 中间正文以过程卡呈现（默认收起），最终正文单独成段。
    const thinkingFold = window.getByTestId("thinking-fold");
    assert(
      (await thinkingFold.getAttribute("data-count")) === "2",
      "同轮两段思考应聚合为一个锚点"
    );
    const foldToggle = thinkingFold.getByTestId("thinking-fold-toggle");
    assert(
      (await foldToggle.textContent()).includes("思考 × 2") &&
        (await foldToggle.textContent()).includes("共 "),
      "思考锚点摘要应包含张数与总用时"
    );
    assert(
      (await foldToggle.getAttribute("aria-expanded")) === "false",
      "思考锚点默认收起"
    );
    await foldToggle.click();
    const thinkingBlocks = thinkingFold.getByTestId("thinking-block");
    for (const block of await thinkingBlocks.all()) {
      if (!(await block.evaluate((node) => node.open)))
        await block.getByTestId("thinking-toggle").click();
    }
    // 受控 <details> 点击后内容随 React 提交挂载，click promise 不保证提交
    // 已完成；不等待会偶发只读到第一段（既有 thinking-block 开合时序 flake，
    // 2026-11-27 连续复现后补显式等待）。
    await window.waitForFunction(
      () =>
        document.querySelectorAll('[data-testid="thinking-content"]').length ===
        2
    );
    const thinkingTexts = await window.evaluate(() =>
      [...document.querySelectorAll('[data-testid="thinking-content"]')].map(
        (node) => node.textContent ?? ""
      )
    );
    assert(
      thinkingTexts.length === 2 &&
        thinkingTexts[0].includes("先思考怎么读") &&
        thinkingTexts[1].includes("再核对一遍"),
      `锚点展开后应按原时序呈现两段思考：${JSON.stringify(thinkingTexts)}`
    );
    // 完整内容按需挂载；核对后回到默认收起态，保留后续开合交互断言。
    for (const block of await thinkingBlocks.all()) {
      if (await block.evaluate((node) => node.open))
        await block.getByTestId("thinking-toggle").click();
    }
    const processTextBlock = window.getByTestId("process-text-block");
    assert(
      (await processTextBlock.count()) === 1,
      "被工具隔断的中间正文应渲染为过程卡"
    );
    const processSummary = await window
      .getByTestId("process-text-summary")
      .textContent();
    assert(
      processSummary !== null && processSummary.includes("先读文件，"),
      `过程卡摘要行应显示中间正文首行：${processSummary ?? "(空)"}`
    );
    const assistantTexts = await window.evaluate(() =>
      [...document.querySelectorAll('[data-testid="assistant-content"]')].map(
        (node) => node.textContent ?? ""
      )
    );
    assert(
      assistantTexts.length === 1 &&
        assistantTexts[0].includes("结论：内容正确") &&
        !assistantTexts[0].includes("先读文件，"),
      `最终正文应为独立一段：${JSON.stringify(assistantTexts)}`
    );
    console.log("[e2e] 交错回复按事件发生顺序渲染（思考/正文/工具/思考/正文）");

    // ---- 场景 2：折叠交互在新结构下不变 ----
    const blocks = thinkingFold.getByTestId("thinking-block");
    assert((await blocks.count()) === 2, "锚点内应有两张独立思考折叠块");
    const second = blocks.nth(1);
    const secondContent = second.getByTestId("thinking-content");
    assert(
      !(await secondContent.isVisible()),
      "思考块应默认收起（内容不可见）"
    );
    await second.getByTestId("thinking-toggle").click();
    await secondContent.waitFor({ timeout: 10_000 });
    assert(await secondContent.isVisible(), "展开后思考内容应可见");
    await second.getByTestId("thinking-toggle").click();
    assert(!(await secondContent.isVisible()), "收起后思考内容应不可见");

    const card = window.getByTestId("tool-call-card").first();
    assert(
      (await card.getAttribute("data-tool-name")) === "read_file",
      "工具卡应显示 read_file"
    );
    await card.getByTestId("tool-call-toggle").click();
    await card.getByText("时序 e2e 预置内容").waitFor({ timeout: 10_000 });
    console.log("[e2e] 思考折叠块与工具卡的折叠交互保持不变");

    // 异步复制尚未完成时离开任务；旧请求完成不得污染重新挂载的反馈。
    await window.evaluate(() => {
      const clipboard = navigator.clipboard;
      const original = clipboard.writeText.bind(clipboard);
      clipboard.writeText = () =>
        new Promise((resolve) => {
          window.finishPendingCopy = () => {
            clipboard.writeText = original;
            resolve();
          };
        });
    });
    await window.getByTestId("assistant-copy").click();
    await assertCopyState(window, "复制中");
    assert(
      await window.getByTestId("assistant-copy").isDisabled(),
      "复制进行中应禁止重复请求"
    );
    await window.getByTestId("new-task").click();
    await window
      .getByTestId("assistant-actions")
      .waitFor({ state: "detached" });
    await window.evaluate(() => window.finishPendingCopy());
    await window.getByTestId("task-item").first().click();
    await window.getByTestId("assistant-copy").waitFor();
    assert(
      (await window.getByTestId("assistant-copy-feedback").textContent()) ===
        "",
      "离开后重新打开不应继承旧复制反馈"
    );

    // ---- 场景 3：重启恢复后段形状（同一消息段序列）----
    await closeApp(app);
    const secondLaunch = await launchApp({ homeDir });
    app = secondLaunch.app;
    window = secondLaunch.window;
    await window.getByTestId("task-item").first().waitFor({ timeout: 15_000 });
    await window.getByTestId("task-item").first().click();
    await window
      .getByTestId("message-user")
      .first()
      .waitFor({ timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 300));
    await window.getByTestId("assistant-completed-at").waitFor();
    assert(
      (await window
        .getByTestId("assistant-completed-at")
        .getAttribute("datetime")) === completedAt,
      "重启后的完成时间不得改成历史打开时刻"
    );
    await assertCompletedTime(window, completedAt);
    const restored = await segmentOrder(window);
    // 票 02 起落库历史带 reasoning；过程段平铺常驻（ADR 0015）：
    // 工具卡 → 思考段（票 02 终态消息位置在工具卡之后）→ 终稿正文；
    // 运行期的多段思考拼接为终态全文
    assert(
      JSON.stringify(restored) ===
        JSON.stringify([
          "message-turn",
          "message-user",
          "tool-call-card",
          "thinking-block",
          "message-assistant",
        ]),
      `重启恢复后的消息段序列不正确：${JSON.stringify(restored)}`
    );
    const restoredThinkingBlock = window.getByTestId("thinking-block").first();
    if (!(await restoredThinkingBlock.evaluate((node) => node.open)))
      await restoredThinkingBlock.getByTestId("thinking-toggle").click();
    const restoredThinking = await restoredThinkingBlock
      .getByTestId("thinking-content")
      .textContent();
    assert(
      restoredThinking !== null &&
        restoredThinking.includes("先思考怎么读") &&
        restoredThinking.includes("再核对一遍"),
      `恢复后的思考全文应包含两段：${restoredThinking ?? "(空)"}`
    );
    await restoredThinkingBlock.getByTestId("thinking-toggle").click();
    const restoredText = await window
      .getByTestId("message-assistant")
      .last()
      .getByTestId("assistant-content")
      .textContent();
    assert(
      restoredText !== null &&
        restoredText.includes("先读文件，") &&
        restoredText.includes("结论：内容正确"),
      `恢复后的终稿正文应完整：${restoredText ?? "(空)"}`
    );
    await window.getByTestId("assistant-copy").click();
    await window
      .getByTestId("assistant-copy-feedback")
      .filter({ hasText: "已复制" })
      .waitFor({ state: "attached" });
    const restoredCopied = await app.evaluate(async ({ clipboard }) =>
      (await clipboard.readText()).replace(/\r\n/g, "\n")
    );
    console.log(
      "[e2e] 主题截图、失败重试反馈、卸载隔离、重启消息段与完成时刻验证通过"
    );
    // 系统剪贴板断言最后汇总，环境异常也不阻断其余场景，但仍明确失败。
    assert(
      firstCopied === finalMarkdown &&
        retriedCopied === finalMarkdown &&
        restoredCopied === terminalMessage.content,
      `系统剪贴板必须保存当前段原始 Markdown：${JSON.stringify({ firstCopied, retriedCopied, restoredCopied, expectedFinal: finalMarkdown, expectedRestored: terminalMessage.content })}`
    );

    await closeApp(app);
    console.log("[e2e] 消息段时序保真场景通过 ✅");
  } catch (error) {
    console.error("[e2e] 消息段时序保真场景失败 ❌", error);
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
