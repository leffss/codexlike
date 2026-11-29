// Actual /chat/completions request body for a goal after long tool arguments and output.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assert,
  closeApp,
  createMockProfile,
  launchApp,
  prepareDraft,
} from "./helpers.mjs";
import {
  GOAL_VERIFICATION_MARKER,
  startGoalMockProvider,
} from "./goal-stub.mjs";

const CONTENT = "write-secret-".repeat(7000);
const GOAL = "核对工具输出中的构建失败证据";
const OUTPUT = "ERROR: build failed\n" + "终端长输出🙂\n".repeat(7000);
const byteLength = (value) => Buffer.byteLength(value, "utf8");

async function main() {
  const { server, port, seenBodies } = await startGoalMockProvider({
    work(ctx, { index }) {
      if (index === 1)
        return ctx.toolCallRound("goal-write", "write_file", {
          path: "large.txt",
          content: CONTENT,
        });
      if (index === 2)
        return ctx.toolCallRound("goal-command", "run_terminal_command", {
          command: "node fail.js",
        });
      ctx.textRound("已执行构建检查");
    },
    verdict(ctx) {
      ctx.verdictRound({
        passed: true,
        reason: "失败证据已记录",
        nextAction: "",
      });
    },
  });
  const homeDir = mkdtempSync(join(tmpdir(), "codexlike-goal-evidence-"));
  const workspaceDir = join(homeDir, "workspace");
  mkdirSync(workspaceDir);
  writeFileSync(
    join(workspaceDir, "fail.js"),
    `process.stdout.write(${JSON.stringify(OUTPUT)}); process.exitCode = 7;\n`
  );

  let app;
  try {
    const opened = await launchApp({ homeDir });
    app = opened.app;
    const window = opened.window;
    await createMockProfile(window, { name: "Mock", port });
    await prepareDraft(window, { approvalMode: "assist" });
    await window.getByTestId("composer-input").fill(`/goal ${GOAL}`);
    await window.getByTestId("composer-send").click();
    for (
      let tick = 0;
      tick < 200 &&
      !seenBodies.some((body) => body.includes(GOAL_VERIFICATION_MARKER));
      tick++
    )
      await new Promise((resolve) => setTimeout(resolve, 100));
    const body = seenBodies.find((value) =>
      value.includes(GOAL_VERIFICATION_MARKER)
    );
    assert(body, "没有收到完成判定 HTTP 请求");
    const parsed = JSON.parse(body);
    assert(
      !parsed.tools || parsed.tools.length === 0,
      "完成判定 HTTP 请求不应带 tools"
    );
    const input = parsed.messages.findLast(
      (message) => message.role === "user"
    )?.content;
    assert(typeof input === "string", "判定 user 消息缺失");
    assert(input.includes("ERROR: build failed"), "判定缺少直接失败证据");
    assert(input.includes("退出码 7"), "判定缺少真实退出码");
    assert(
      !input.includes("write-secret-".repeat(20)),
      "写入内容不应重复注入判定"
    );
    assert(!input.includes("read_tool_result"), "无工具判定不应要求补读");
    assert(byteLength(body) < 12_000, "判定 HTTP 请求超过预期有界体积");

    // Reconstruct the pre-06 verifier from the same persisted rows and HTTP envelope.
    const db = new DatabaseSync(join(homeDir, "task-workbench.db"));
    try {
      const taskId = db
        .prepare("SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1")
        .get().id;
      const messages = db
        .prepare(
          "SELECT role, content, created_at FROM messages WHERE task_id = ?"
        )
        .all(taskId);
      const calls = db
        .prepare(
          "SELECT tool_name, arguments, output, is_error, created_at FROM tool_calls WHERE task_id = ?"
        )
        .all(taskId);
      const timeline = [
        ...messages
          .filter((message) => message.role !== "error")
          .map((message) => ({
            at: message.created_at,
            line: `[${message.role}]\n${message.content}`,
          })),
        ...calls.map((call) => ({
          at: call.created_at,
          line: [
            `[tool] ${call.tool_name}${call.is_error ? "（执行失败）" : ""}`,
            `参数：${call.arguments}`,
            `结果：${call.output.length <= 4000 ? call.output : `${call.output.slice(0, 4000)}…（已截断，共 ${call.output.length} 字符）`}`,
          ].join("\n"),
        })),
      ].sort((left, right) =>
        left.at < right.at ? -1 : left.at > right.at ? 1 : 0
      );
      const oldInput = [
        "【目标】",
        GOAL,
        "",
        "【完整消息历史】（自任务开始，按时间顺序）",
        ...timeline.map((item) => item.line),
      ].join("\n\n");
      const oldBody = JSON.stringify({
        ...parsed,
        messages: parsed.messages.map((message) =>
          message.role === "user" ? { ...message, content: oldInput } : message
        ),
      });
      assert(calls.length === 2, `预期两次工具调用，实际 ${calls.length}`);
      console.log(
        `[e2e] HTTP 判定请求：旧实现同记录重建 ${oldBody.length} 字符 / ${byteLength(oldBody)}B / 约 ${Math.ceil(oldBody.length / 4)} tokens；新实现 ${body.length} 字符 / ${byteLength(body)}B / 约 ${Math.ceil(body.length / 4)} tokens（字符/4 粗估）`
      );
      console.log(
        `[e2e] 结果捕获 ${byteLength(OUTPUT)}B；默认补读 0B，按引用读取另计；判定无 tools、保留错误与退出码`
      );
    } finally {
      db.close();
    }
    console.log("[e2e] 目标完成判定真实 HTTP 请求体有界 ✅");
  } finally {
    if (app) await closeApp(app);
    server.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("[e2e] 目标完成判定 HTTP 请求体验证失败 ❌", error);
  process.exitCode = 1;
});
