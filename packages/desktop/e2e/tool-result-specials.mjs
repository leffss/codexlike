// Snapshot write failures must remain visible in existing dedicated surfaces.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assert,
  closeApp,
  createMockProfile,
  launchApp,
  openSubagentDetail,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

const plan = {
  steps: [
    { content: "核对保存故障🧪".repeat(18), status: "in_progress" },
    { content: "保留原操作的实际状态📋".repeat(14), status: "pending" },
  ],
};
const warning = "详情保存失败";
const model = await startMockProvider((ctx, { body }) => {
  const sub = body.includes("CodexLike 的子代理");
  const hasResults = JSON.parse(body).messages.some(
    (message) => message.role === "tool"
  );
  if (hasResults) {
    ctx.textRound(sub ? "故障委派已核对" : "保存故障验收完成");
    return;
  }
  const calls = [
    ["update_plan", plan],
    ["read_file", { path: "note.txt" }],
    ["read_file", { path: "note.txt" }],
    ["read_file", { path: "missing.txt" }],
    ["terminal_read", { sessionId: "missing-terminal" }],
    ...(sub
      ? []
      : [
          ["spawn_subagent", { task: "并行相同故障委派🧪".repeat(160) }],
          ["spawn_subagent", { task: "并行相同故障委派🧪".repeat(160) }],
        ]),
  ];
  ctx.send({
    delta: {
      tool_calls: calls.map(([name, input], index) => ({
        index,
        id: `special-${index}`,
        type: "function",
        function: { name, arguments: JSON.stringify(input) },
      })),
    },
    finish_reason: null,
  });
  setTimeout(() => ctx.finishWith("tool_calls"), 20);
});
const homeDir = mkdtempSync(join(tmpdir(), "tool-result-specials-"));
const workspaceDir = join(homeDir, "workspace");
mkdirSync(workspaceDir);
writeFileSync(join(workspaceDir, "note.txt"), "原操作成功\n");
let app;
try {
  const launched = await launchApp({ homeDir, workspaceDir });
  app = launched.app;
  const window = launched.window;
  await createMockProfile(window, {
    name: "Snapshot failure",
    port: model.port,
  });
  const db = new DatabaseSync(join(homeDir, "task-workbench.db"));
  db.exec(
    "CREATE TRIGGER fail_snapshots BEFORE UPDATE ON tool_result_snapshots BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END"
  );
  db.close();
  await prepareDraft(window, { approvalMode: "assist" });
  await window.getByTestId("composer-input").fill("保存故障验收");
  await window.getByTestId("composer-send").click();
  await window
    .getByTestId("message-assistant")
    .getByText("保存故障验收完成", { exact: true })
    .first()
    .waitFor();
  const stream = window.getByTestId("message-stream");
  const planMarkerText = await stream
    .getByTestId("plan-marker-row")
    .textContent();
  assert(
    planMarkerText.includes(warning),
    `主任务计划标记显示保存故障：${JSON.stringify(planMarkerText)}`
  );
  assert(
    (await window.getByTestId("process-pill-plan").textContent()).includes(
      warning
    ),
    "计划胶囊收起时显示保存故障"
  );
  const group = stream.getByTestId("tool-call-group");
  assert((await group.count()) === 1, "同轮两张成功 read_file 应成一个轮组");
  assert(
    (await group.getAttribute("data-count")) === "2" &&
      (await group.getAttribute("data-round-number")) === "1",
    "轮组应聚合第 1 轮的两张成功 read_file"
  );
  assert(
    (await group.getByTestId("tool-call-round-title").textContent())?.includes(
      "第 1 轮工具调用 · 2 个调用"
    ) === true,
    "轮组头应显示轮次序号与调用数"
  );
  assert(
    (await group.textContent()).includes(warning),
    "主任务收起轮组显示保存故障"
  );
  await group.getByTestId("tool-call-group-toggle").click();
  const success = group.getByTestId("tool-call-card").first();
  assert(
    (await success.getByTestId("tool-call-status").textContent()).includes(
      "操作已执行但详情保存失败"
    ),
    "成功操作保存故障不显示绿色完成"
  );
  assert(
    (
      await success.getByTestId("tool-call-status").getAttribute("class")
    ).includes("text-warn-fg"),
    "成功操作保存故障为警告色"
  );
  // ADR 0041：失败卡析出轮组、组外单列常驻
  const failure = stream
    .locator('[data-testid="tool-call-card"]')
    .filter({ hasText: "missing.txt" });
  assert((await failure.count()) === 1, "失败卡应在组外单列");
  assert(
    await failure.evaluate(
      (node) =>
        node.closest('[data-testid="tool-call-group"]') === null &&
        node.closest('[data-testid="tool-call-group-items"]') === null
    ),
    "失败卡不得被轮组吞掉"
  );
  assert(
    (await failure.getByTestId("tool-call-status").textContent()).includes(
      "失败："
    ),
    "实际失败仍直接显示失败原因"
  );
  assert(
    (await failure.getByTestId("tool-call-status").textContent()).includes(
      warning
    ),
    "失败与保存故障同时可见"
  );
  assert(
    (await stream.getByTestId("terminal-read-status").textContent()).includes(
      warning
    ),
    "终端读取锚点显示保存故障"
  );
  assert(
    (
      await stream
        .getByTestId("subagent-stream-marker-toggle")
        .first()
        .textContent()
    ).includes(warning),
    "委派标记显示报告保存故障"
  );
  const panel = await openSubagentDetail(window);
  assert(
    (await panel.getByTestId("plan-card").textContent()).includes(warning),
    "子代理计划卡收起时显示保存故障"
  );
  assert(
    (await panel.getByTestId("tool-call-group").textContent()).includes(
      warning
    ),
    "子代理收起分组显示保存故障"
  );
  assert(
    (await panel.getByTestId("terminal-read-status").textContent()).includes(
      warning
    ),
    "子代理终端聚合显示保存故障"
  );
  const id = await window.evaluate(
    async () => (await window.codexlike.tasks.list())[0].id
  );
  const result = await window.evaluate(async (taskId) => {
    const view = await window.codexlike.tasks.view(taskId);
    return view.events.flatMap(({ event }) =>
      event.type === "tool-result" ||
      (event.type === "subagent-tool" && event.phase === "result")
        ? [event.call]
        : []
    );
  }, id);
  assert(
    result.every(
      (call) => !call.snapshot && call.resultSaveStatus === "failed"
    ),
    "保存故障不提供不可兑现引用"
  );
  assert(
    result.some((call) => call.toolName === "read_file" && call.isError) &&
      result.some((call) => call.toolName === "read_file" && !call.isError),
    "成功与失败的执行语义未被保存故障改写"
  );
  assert(model.seenBodies.length === 6, "查看故障状态不重跑源操作或请求模型");
  await closeApp(app);
  const restored = await launchApp({ homeDir, workspaceDir });
  app = restored.app;
  await restored.window.getByTestId("task-item").first().click();
  await restored.window
    .getByTestId("subagent-stream-marker-toggle")
    .nth(1)
    .waitFor();
  assert(
    (await restored.window
      .getByTestId("subagent-stream-marker-toggle")
      .count()) === 2,
    "并行相同长委派重启后恰有两个实体，按宿主调用关联"
  );
  console.log(
    "[e2e] 主/子通用卡、分组、计划、终端聚合和委派的保存故障可见且状态准确 ✅"
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await closeApp(app);
  model.server.close();
  rmSync(homeDir, { recursive: true, force: true });
}
