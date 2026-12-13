// E2E（工单 13）：spawn_subagent 子代理委派的真实应用冒烟。
// 路径：建 Profile（本地 mock 按请求特征分流主/子两级）→ 设置页子代理配置区
// （并发上限改为 2 保存）→ 建任务 → 委派调研 → 嵌套卡片运行→完成、报告可展开 →
// 断言主请求的 system 委派策略与 spawn_subagent 描述契约；子请求独立上下文
// （含 task、不含主任务原文和主策略）且工具表无 spawn_subagent（防递归）
// → 主模型第二轮收到报告（回流）→ 重启后嵌套卡片恢复（报告持久化）。
// mock 固定返回委派调用，只验证提示与链路，不证明真实模型会自主选择委派。
// 运行：pnpm --filter @codexlike/desktop run test:e2e:subagents（先 pnpm build）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DESKTOP_DIR } from "./launch-target.mjs";
import process from "node:process";

import {
  createProfileInSettings,
  assert,
  closeApp,
  launchApp,
  openSubagentDetail,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

const DELEGATE_TASK = "E2E委派调研任务标记";
const REPORT_MARKER = "E2E子代理报告标记XYZ";
const SUBAGENT_SYSTEM_MARK = "CodexLike 的子代理";
const DELEGATION_POLICY_HEADING = "## 子代理委派策略";
const MAIN_TASK = "委派调研一下测试入口";
const DELEGATE_CALL_ID = "call-delegate-1";
const MODERN_MCP = process.env.MCP_STDIO_ERA === "modern";

// 只提取指定角色的正文，避免工具描述或历史引用碰巧包含标记而误判请求身份。
function messageText(message) {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function roleText(request, role) {
  return request.messages
    .filter((message) => message.role === role)
    .map(messageText)
    .join("\n");
}

function isSubagentRequest(request) {
  return roleText(request, "system").includes(SUBAGENT_SYSTEM_MARK);
}

function isMainRequest(request) {
  return (
    !isSubagentRequest(request) &&
    request.messages.some(
      (message) => message.role === "user" && messageText(message) === MAIN_TASK
    )
  );
}

function hasDelegateReport(request) {
  return request.messages.some(
    (message) =>
      message.role === "tool" &&
      message.tool_call_id === DELEGATE_CALL_ID &&
      messageText(message).includes(REPORT_MARKER)
  );
}

/**
 * 场景脚本（按请求特征分流三级）：
 * - 子代理请求（system 含子代理标记）→ SSE 回文本报告；
 * - 主任务请求且消息含委派指令 → SSE 回 spawn_subagent tool_call；
 * - 主任务请求且消息含报告（工具结果回填后）→ SSE 回汇总文本。
 * 全部请求体由骨架记录（seenBodies，主/子两级上下文隔离的真实证据）。
 */
async function main() {
  const { server, port, seenBodies } = await startMockProvider(
    (ctx, { body }) => {
      const request = JSON.parse(body);
      // 子代理请求：独立上下文（system 为子代理固定指令）
      if (isSubagentRequest(request)) {
        if (
          !request.messages.some(
            (message) =>
              message.role === "tool" &&
              messageText(message).includes("echo: subagent-mcp-fixture")
          )
        ) {
          ctx.toolCallRound("subagent-mcp", "mcp_edited_echo", {
            text: "subagent-mcp-fixture",
          });
          return;
        }
        ctx.textRound(`${REPORT_MARKER}：调研完成，共 3 个入口。`);
        return;
      }
      // 主任务第二轮：报告已作为对应调用的工具结果回填。
      if (isMainRequest(request) && hasDelegateReport(request)) {
        ctx.textRound("子代理的报告已汇总。");
        return;
      }
      // 主任务第一轮：发起 spawn_subagent 委派
      if (isMainRequest(request)) {
        ctx.toolCallRound(DELEGATE_CALL_ID, "spawn_subagent", {
          task: DELEGATE_TASK,
        });
        return;
      }
      ctx.res.writeHead(422);
      ctx.res.end("unexpected request");
    }
  );
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-e2e-subagents-"));
  mkdirSync(join(homeDir, "workspace"), { recursive: true });

  let app;
  try {
    const { app: launchedApp, window } = await launchApp({ homeDir });
    app = launchedApp;

    // 1) 设置页创建 Profile
    await window.getByTestId("settings-open").click();
    await createProfileInSettings(window, {
      name: "Mock",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-e2e",
      models: ["mock-model"],
    });

    // 编辑后的 stdio 配置也供子代理使用，走真实 UI 与协议进程。
    await window.getByTestId("settings-category-integrations").click();
    await window.getByTestId("mcp-add-server").click();
    await window.getByTestId("mcp-form-name").fill("before_edit");
    await window.getByTestId("mcp-form-command").fill(process.execPath);
    await window
      .getByTestId("mcp-form-args")
      .fill(
        resolve(
          DESKTOP_DIR,
          "..",
          "agent-core",
          "tests",
          "mcp",
          "fixtures",
          MODERN_MCP ? "modern-stdio-server.mjs" : "fake-mcp-server.mjs"
        )
      );
    const wireLog = join(homeDir, "modern-stdio-wire.jsonl");
    const remoteCalls = () =>
      readFileSync(wireLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((request) => request.method === "tools/call");
    if (MODERN_MCP)
      await window.getByTestId("mcp-form-env").fill(`MCP_WIRE_LOG=${wireLog}`);
    await window.getByTestId("mcp-form-submit").click();
    await window
      .getByTestId("mcp-status-before_edit")
      .getByText("已连接")
      .waitFor({ timeout: 30_000 });
    await window.getByTestId("mcp-manage").click();
    await window.getByTestId("mcp-edit").click();
    await window.getByTestId("mcp-form-name").fill("edited");
    await window.getByTestId("mcp-form-submit").click();
    await window
      .getByTestId("mcp-status-edited")
      .getByText("已连接")
      .waitFor({ timeout: 30_000 });

    // 2) 子代理配置区（已移入「执行环境」分类）：并发上限改为 2 保存（对后续任务生效）
    await window.getByTestId("settings-category-execution").click();
    const concurrencyInput = window.getByTestId("subagent-concurrency-input");
    await concurrencyInput.fill("2");
    await window.getByTestId("subagent-settings-save").click();
    await window
      .getByTestId("subagent-settings-message")
      .waitFor({ timeout: 10_000 });
    const savedMessage = await window
      .getByTestId("subagent-settings-message")
      .textContent();
    assert(
      savedMessage?.includes("已保存") === true,
      `子代理设置保存失败：${savedMessage}`
    );
    console.log("[e2e] 设置页子代理配置区：并发上限 2 已保存");

    // 3) 建任务 + 委派调研
    await window.getByTestId("settings-back").click();
    await prepareDraft(window, { approvalMode: MODERN_MCP ? "ask" : "assist" });
    const composer = window.getByTestId("composer-input");
    await composer.fill(MAIN_TASK);
    await composer.press("Enter");
    if (MODERN_MCP) {
      const interaction = window.getByTestId("interaction-panel");
      await interaction.waitFor({ timeout: 20000 });
      assert(
        remoteCalls().length === 0,
        "Modern subagent MCP tool waits for execution approval"
      );
      await interaction.getByTestId("approval-approve").click();
    }

    // 4) 子代理正文迁右栏（ADR 0020）：委派后消息流建标记行（运行中窗口
    //    短，attach 即证明建卡）；等主轮最终正文后标记行转完成态，点击
    //    打开右栏「子代理」tab 定位详情，报告直接可读（无需展开）
    await window
      .getByTestId("subagent-stream-marker-toggle")
      .waitFor({ timeout: 20_000 });
    await window
      .getByTestId("message-assistant")
      .getByText("子代理的报告已汇总。")
      .waitFor({ timeout: 20_000 });
    await window
      .locator(
        '[data-testid="subagent-stream-marker-toggle"][data-subagent-state="done"]'
      )
      .waitFor({ timeout: 20_000 });
    const subagentPanel = await openSubagentDetail(window);
    if (MODERN_MCP)
      assert(
        remoteCalls().length === 1,
        "One approved modern subagent MCP operation"
      );
    const reportText = await subagentPanel
      .getByTestId("subagent-report")
      .textContent();
    assert(
      reportText?.includes(REPORT_MARKER) === true,
      `嵌套卡片报告缺失标记：${reportText}`
    );
    console.log("[e2e] 嵌套卡片完成，最终报告可见");

    // 5) 解析真实 HTTP body：请求身份不依赖待验证的策略标题或工具存在性。
    const requests = seenBodies.map((body) => JSON.parse(body));
    const mainRequests = requests.filter(isMainRequest);
    const mainFirstRound = mainRequests.find(
      (request) => !request.messages.some((message) => message.role === "tool")
    );
    assert(mainFirstRound !== undefined, "未观察到主模型首轮请求");
    for (const request of mainRequests) {
      assert(
        roleText(request, "system").includes(DELEGATION_POLICY_HEADING),
        "主模型 system 未携带子代理委派策略"
      );
      const spawnTool = request.tools?.find(
        (tool) =>
          tool.type === "function" && tool.function?.name === "spawn_subagent"
      );
      assert(spawnTool !== undefined, "主模型工具表缺少 spawn_subagent");
      const description = spawnTool.function.description;
      assert(typeof description === "string", "spawn_subagent 缺少工具描述");
      // 锁定语义关键词而非整段提示全文；不从 system 或其他工具借词满足契约。
      const contracts = [
        ["主动委派复杂任务", [/主动.{0,15}委派/s, /复杂|多模块|跨模块/]],
        [
          "同一响应多个调用并行",
          [/同一(?:个|次|条)?(?:响应|回复).{0,40}(?:多个|多次).{0,40}并行/s],
        ],
        ["简单单点任务直接做", [/简单|单点/, /直接/]],
        [
          "避免重复调查",
          [
            /(?:不要|避免|不应|不再|不得|不).{0,30}重复.{0,30}(?:调查|调研|搜索)/s,
          ],
        ],
      ];
      for (const [contract, patterns] of contracts) {
        assert(
          patterns.every((pattern) => pattern.test(description)),
          `spawn_subagent 描述缺少契约「${contract}」：${description}`
        );
      }
    }
    console.log("[e2e] 主请求 system 委派策略 + spawn_subagent 描述契约");

    const subagentRequests = requests.filter(isSubagentRequest);
    assert(
      subagentRequests.length > 0,
      "未观察到子代理模型请求（独立上下文未发生）"
    );
    assert(
      subagentRequests.some((request) =>
        request.messages.some(
          (message) =>
            message.role === "tool" &&
            messageText(message).includes("echo: subagent-mcp-fixture")
        )
      ),
      "子代理实际调用编辑后的 MCP 工具"
    );
    for (const request of subagentRequests) {
      assert(
        roleText(request, "user").includes(DELEGATE_TASK),
        "子代理请求未携带任务描述"
      );
      assert(
        request.messages.every(
          (message) => !messageText(message).includes(MAIN_TASK)
        ),
        "子代理请求不应包含主任务历史"
      );
      assert(
        !roleText(request, "system").includes(DELEGATION_POLICY_HEADING),
        "子代理 system 不应包含主模型委派策略"
      );
      // 子代理 system 本身会提及 spawn_subagent；只检查实际 tools[].function.name。
      const toolNames = (request.tools ?? [])
        .filter((tool) => tool.type === "function")
        .map((tool) => tool.function.name);
      assert(
        !toolNames.includes("spawn_subagent"),
        "子代理工具表不应含 spawn_subagent（防递归）"
      );
      assert(
        toolNames.includes("read_file"),
        "子代理工具表应含完整工具集（read_file 对照）"
      );
    }
    console.log(
      "[e2e] 子代理独立上下文 + 主策略隔离 + 防递归（真实请求体验证）"
    );

    // 6) 主模型第二轮：报告作为对应 spawn 调用的工具结果回流主任务上下文。
    const mainSecondRound = mainRequests.find(hasDelegateReport);
    assert(
      mainSecondRound !== undefined,
      "主模型第二轮未收到子代理报告（回流失败）"
    );
    await window.waitForFunction(
      () =>
        document.querySelectorAll('[data-testid="message-assistant"]').length >=
        1,
      null,
      { timeout: 20_000 }
    );
    console.log("[e2e] 报告回流主任务上下文（第二轮请求体验证）");

    // 7) 重启应用：标记行与右栏详情恢复（票 04 起走并行快照新路径：
    //    骨架起止时间 + 逐轮正文/思考 + 工具清单由三表重建，spawn 行
    //    瘦身后仍带回最终报告；ADR 0020 恢复态完成记录在右栏直接可读）
    await closeApp(app);
    const { app: relaunchedApp, window: relaunchedWindow } = await launchApp({
      homeDir,
    });
    app = relaunchedApp;
    await relaunchedWindow
      .getByTestId("task-item")
      .first()
      .waitFor({ timeout: 15_000 });
    await relaunchedWindow.getByTestId("task-item").first().click();
    await relaunchedWindow
      .getByTestId("message-user")
      .first()
      .waitFor({ timeout: 10_000 });
    await relaunchedWindow
      .locator(
        '[data-testid="subagent-stream-marker-toggle"][data-subagent-state="done"]'
      )
      .waitFor({ timeout: 15_000 });
    const restoredPanel = await openSubagentDetail(relaunchedWindow);
    const restoredReport = await restoredPanel
      .getByTestId("subagent-report")
      .textContent();
    assert(
      restoredReport?.includes(REPORT_MARKER) === true,
      `重启后嵌套卡片报告缺失：${restoredReport}`
    );
    // 新路径证据：起止时间恢复（详情顶栏已用时定格渲染）+ 逐轮正文折叠块
    // （最终轮即报告轮，正文内含报告标记）
    await restoredPanel
      .locator('[data-testid="subagent-elapsed"]')
      .first()
      .waitFor({ timeout: 10_000 });
    const restoredBody = restoredPanel.getByTestId("subagent-body-block");
    await restoredBody.waitFor({ timeout: 10_000 });
    // focus 直跳详情页（拆页导航 ADR 0032），正文折叠块可直接交互
    await restoredBody.getByTestId("subagent-body-toggle").click();
    const restoredBodyText = await restoredBody
      .getByTestId("subagent-body-content")
      .textContent();
    assert(
      restoredBodyText?.includes(REPORT_MARKER) === true,
      `重启后正文折叠块缺失报告轮（快照新路径未重建）：${restoredBodyText}`
    );
    console.log("[e2e] 重启后嵌套卡片恢复（持久化验证）");

    await closeApp(app);
    console.log("[e2e] 工单 13 子代理冒烟通过 ✅");
  } catch (error) {
    console.error("[e2e] 子代理冒烟失败 ❌", error);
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
