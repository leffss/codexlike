import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assert,
  closeApp,
  launchApp,
  prepareDraft,
  startMockProvider,
} from "./helpers.mjs";

function windowsPowerShell(command) {
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    }
  ).trim();
}

function windowClosed(handle) {
  assert(/^\d+$/.test(handle), "需要已观察到的窗口标识");
  return (
    windowsPowerShell(
      `Add-Type 'using System; using System.Runtime.InteropServices; public static class WindowCheck { [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr handle); }'; -not [WindowCheck]::IsWindow([IntPtr]${handle})`
    ) === "True"
  );
}

const desktop = windowsPowerShell(
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Environment]::GetFolderPath('DesktopDirectory')"
);
assert(desktop && existsSync(desktop), "应定位到用户的 Windows 桌面目录");
const filename = `CodexLike-${randomUUID()}.txt`;
const destination = join(desktop, filename);
const content = `桌面控制验收 ${randomUUID()}`;
assert(!existsSync(destination), "随机验收文件名必须为空闲路径");
const foundNotepad =
  windowsPowerShell(
    "[bool](Get-Process notepad -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0)"
  ) === "True";

const homeDir = mkdtempSync(join(tmpdir(), "codexlike-computer-use-"));
mkdirSync(join(homeDir, "workspace"));
let testWindow;
let initialWindow;
let saveDialog;
let saveButton;
let finished = false;
let savedBeforeClosing = false;
let mockFailure;

function verifyFile() {
  return (
    existsSync(destination) &&
    readFileSync(destination, "utf8").replace(/^\uFEFF/, "") === content
  );
}

function observeResult(output) {
  const window = /"window":"(\d+)"/.exec(output)?.[1];
  const title = /"title":("(?:[^"\\]|\\.)*")/.exec(output)?.[1];
  // Controls near the root stay visible even when the model's tool projection is truncated.
  const controls = Array.from(
    output.matchAll(/\{(?:"(?:[^"\\]|\\.)*"|[^"{}])*\}/g),
    ([entry]) => JSON.parse(entry)
  );
  return { window, title, controls };
}

const steps = [
  { id: "open", call: () => ({ action: "open", executable: "notepad.exe" }) },
  {
    id: "startup",
    call: () => ({ action: "observe" }),
    verify(output) {
      initialWindow = observeResult(output).window;
      assert(initialWindow, "应获取到打开的记事本窗口");
    },
  },
  {
    id: "new-window",
    call: () => ({
      action: "key",
      keys: "Ctrl+Shift+N",
      window: initialWindow,
    }),
  },
  {
    id: "blank",
    call: () => ({ action: "observe" }),
    verify(output) {
      const { window, title, controls } = observeResult(output);
      const emptyDocument = controls.some(
        ({ type, value, focused }) =>
          (type === "ControlType.Document" || type === "ControlType.Edit") &&
          focused &&
          value?.trim() === ""
      );
      assert(
        window &&
          window !== initialWindow &&
          (emptyDocument || /^"(?:Untitled|无标题)\s*[-–]/i.test(title ?? "")),
        "未确认独立的新建空白窗口，已跳过输入"
      );
      testWindow = window;
      assert(
        controls.some(({ id }) => id),
        "观察结果应包含 Windows 控件树"
      );
    },
  },
  {
    id: "screenshot",
    call: () => ({ action: "screenshot", window: testWindow }),
  },
  {
    id: "type",
    call: () => ({ action: "type", text: content, window: testWindow }),
  },
  {
    id: "save-as",
    call: () => ({ action: "key", keys: "Ctrl+Shift+S", window: testWindow }),
  },
  {
    id: "dialog",
    call: () => ({ action: "observe" }),
    verify(output) {
      const { window, controls } = observeResult(output);
      saveButton = controls.find(
        ({ type, name, automationId }) =>
          (type === "ControlType.Button" || type === "ControlType.Pane") &&
          (automationId === "1" || /^(?:Save|保存)(?:\([A-Z]\))?$/i.test(name))
      )?.id;
      assert(
        window && window !== testWindow && saveButton,
        "未确认另存为对话框，已跳过路径输入"
      );
      saveDialog = window;
    },
  },
  {
    id: "filename",
    call: () => ({ action: "type", text: destination, window: saveDialog }),
  },
  {
    id: "save",
    call: () => ({ action: "click", control: saveButton, window: saveDialog }),
  },
  {
    id: "verify-file",
    call: () => ({ action: "observe", window: testWindow }),
    verify(output) {
      const { window, title } = observeResult(output);
      savedBeforeClosing =
        window === testWindow && !!title?.includes(filename) && verifyFile();
      assert(savedBeforeClosing, "关闭前未能确认窗口和已保存文件");
    },
  },
  { id: "close", call: () => ({ action: "close", window: testWindow }) },
  {
    id: "close-startup",
    call: () =>
      !foundNotepad && !windowClosed(initialWindow)
        ? { action: "close", window: initialWindow }
        : null,
  },
];
const dispatched = [];

const { server, port, seenBodies } = await startMockProvider(
  (ctx, { body }) => {
    const previous = JSON.parse(body).messages.findLast(
      (message) => message.role === "tool"
    );
    const output =
      typeof previous?.content === "string" ? previous.content : "";
    try {
      const prior = dispatched.at(-1);
      if (output.startsWith("工具 computer_use 执行失败"))
        throw new Error(`${prior?.id}: ${output}`);
      prior?.verify?.(output);
      const next = steps[dispatched.length];
      const args = next?.call();
      if (next && args) {
        dispatched.push(next);
        ctx.toolCallRound(`desktop-${next.id}`, "computer_use", args);
        return;
      }
    } catch (error) {
      mockFailure = error.message;
    }
    ctx.textChunksRound(["记事本流程结束"]);
  }
);

let app;
try {
  const launched = await launchApp({
    homeDir,
    env: { CODEXLIKE_ATTACH_TOOL_IMAGES: "1" },
  });
  app = launched.app;
  const window = launched.window;
  await window.getByTestId("settings-open").click();
  await window.getByTestId("profile-create").click();
  const form = window.locator("form");
  await form.getByLabel("名称").fill("Mock");
  await form.getByLabel("baseURL").fill(`http://127.0.0.1:${port}/v1`);
  await form.getByLabel("API Key").fill("sk-e2e");
  await form.getByLabel("模型 1").fill("mock-model");
  await form.getByRole("button", { name: /保存|创建/ }).click();
  await window.getByText("Mock").first().waitFor();
  await window.getByTestId("settings-back").click();
  await prepareDraft(window, { approvalMode: "assist" });
  await window
    .getByTestId("composer-input")
    .fill(`用记事本写入随机文字并另存为桌面上的 ${filename}，确认后关闭记事本`);
  await window.getByTestId("composer-send").click();

  const approval = window.getByTestId("interaction-panel");
  await approval.getByText(/notepad\.exe/i).waitFor({ timeout: 12_000 });
  assert(
    (await approval.getByTestId("approval-approve-task").count()) === 0,
    "桌面控制审批不能授予通用任务自动批准"
  );
  await approval.getByTestId("approval-approve").click();
  await window
    .getByText("记事本流程结束", { exact: true })
    .waitFor({ timeout: 90_000 });
  const results = await window.evaluate(async () => {
    const [task] = await window.codexlike.tasks.list();
    const history = await window.codexlike.tasks.messages(task.id);
    return history.flatMap((entry) =>
      entry.kind === "tool-call" ? [entry.call] : []
    );
  });
  assert(
    !mockFailure &&
      results.length === dispatched.length &&
      results.every((result) => !result.isError),
    `${mockFailure ?? "记事本工具调用失败"}：${JSON.stringify(results.map(({ output, isError }) => (isError ? output : output.slice(0, 100))))}`
  );
  assert(
    savedBeforeClosing && verifyFile(),
    "关闭前后都应能从用户桌面读回原文"
  );
  assert(
    seenBodies.some((body) => body.includes("data:image/png;base64,")),
    "支持图片的模型应收到目标窗口 PNG"
  );
  assert(windowClosed(testWindow), "应关闭已经保存的记事本窗口");
  if (!foundNotepad)
    assert(windowClosed(initialWindow), "应关闭本次测试打开的启动窗口");
  // ADR 0041：每个请求只下发一个 computer_use 调用 → 单调用轮不套组头，
  // 直接定位原工具卡（跨轮同名单卡不再走旧「连续同类」分组）。
  assert(
    (await window.getByTestId("tool-call-group").count()) === 0,
    "单调用轮次不应渲染工具组头"
  );
  const screenshotCard = window
    .locator('[data-testid="tool-call-card"][data-tool-name="computer_use"]')
    .filter({ hasText: "screenshot" })
    .first();
  await screenshotCard.getByTestId("tool-call-toggle").click();
  await window.getByTestId("tool-call-screenshot").waitFor();
  finished = true;
  console.log(`[e2e] 已保存并核验 ${destination}，随后关闭了记事本窗口`);
} finally {
  if (app) await closeApp(app);
  await new Promise((resolve) => server.close(resolve));
  if (!finished && verifyFile()) unlinkSync(destination);
  rmSync(homeDir, { recursive: true, force: true, maxRetries: 3 });
}
