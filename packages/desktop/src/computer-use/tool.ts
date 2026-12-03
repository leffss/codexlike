import { execFile } from "node:child_process";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ToolDefinition, ToolResult } from "@codexlike/agent-core";
import windowsScript from "./windows.ps1";

interface Application {
  id: number;
  name: string;
  started: string;
}

type WindowAction = (
  | { action: "observe" | "activate" | "screenshot" | "close" }
  | { action: "type"; text: string }
  | { action: "key"; keys: number[] }
  | ({ action: "click" } & ({ control: string } | { x: number; y: number }))
) & { window?: string };

type ComputerUseAction =
  | { action: "list" }
  | { action: "open"; executable: string }
  | { action: "select"; processId: number }
  | WindowAction;

type NativeRequest =
  | { action: "list" }
  | { action: "open"; executable: string; systemNotepad: boolean }
  | (WindowAction & { app: Application });

interface NativeResult {
  apps?: Application[];
  app?: Application;
  window?: string;
  png?: string;
  result?: string;
  error?: string;
}

const bootstrap = Buffer.from(
  `
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
try {
  $payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $result = & ([ScriptBlock]::Create($payload.script)) $payload.request
  ConvertTo-Json -InputObject $result -Depth 8 -Compress
} catch {
  ConvertTo-Json -InputObject @{ error = $_.Exception.Message } -Compress
}
`,
  "utf16le"
).toString("base64");

function runWindows(
  request: NativeRequest & { hostId: number },
  signal: AbortSignal
): Promise<NativeResult> {
  signal.throwIfAborted();
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
  return new Promise((resolveResult, reject) => {
    const child = execFile(
      powershell,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", bootstrap],
      {
        windowsHide: true,
        timeout: 20_000,
        maxBuffer: 24 * 1024 * 1024,
      },
      (error, stdout) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) return reject(signal.reason);
        if (error)
          return reject(
            new Error("Windows 桌面操作未能完成，可能已超时或窗口图像过大")
          );
        try {
          const result = JSON.parse(stdout) as NativeResult;
          if (result.error) throw new Error(result.error);
          resolveResult(result);
        } catch (cause) {
          reject(cause);
        }
      }
    );
    const abort = () => {
      child.kill();
    };
    signal.addEventListener("abort", abort, { once: true });
    child.stdin?.on("error", () => {
      /* Child exit is reported by execFile. */
    });
    child.stdin?.end(JSON.stringify({ script: windowsScript, request }));
  });
}

const keyCodes: Record<string, number> = {
  CTRL: 17,
  SHIFT: 16,
  ALT: 18,
  ENTER: 13,
  TAB: 9,
  ESC: 27,
  SPACE: 32,
  BACKSPACE: 8,
  DELETE: 46,
  LEFT: 37,
  UP: 38,
  RIGHT: 39,
  DOWN: 40,
  HOME: 36,
  END: 35,
  PAGEUP: 33,
  PAGEDOWN: 34,
};

function parseShortcut(shortcut: string): number[] {
  const names = shortcut
    .toUpperCase()
    .split("+")
    .map((name) => name.trim());
  const modifiers = names.slice(0, -1);
  const last = names.at(-1) ?? "";
  const code = /^[A-Z0-9]$/.test(last)
    ? last.charCodeAt(0)
    : /^F([1-9]|1[0-2])$/.test(last)
      ? 111 + Number(last.slice(1))
      : keyCodes[last];
  if (
    !code ||
    [16, 17, 18].includes(code) ||
    modifiers.length > 3 ||
    new Set(modifiers).size !== modifiers.length ||
    modifiers.some((name) => !["CTRL", "SHIFT", "ALT"].includes(name))
  ) {
    throw new Error("请提供一个按键或有效组合，例如 Enter、Ctrl+Shift+S");
  }
  return [...modifiers.map((name) => keyCodes[name]!), code];
}

function isWindowCoordinate(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 0x7fffffff
  );
}

function parseAction(raw: unknown): ComputerUseAction {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error("桌面控制需要操作参数");
  const { action, executable, processId, window, text, keys, control, x, y } =
    raw as Record<string, unknown>;
  if (
    window !== undefined &&
    (typeof window !== "string" || !/^\d{1,20}$/.test(window))
  )
    throw new Error("请使用观察结果中的窗口标识");
  switch (action) {
    case "list":
      return { action };
    case "open":
      if (typeof executable === "string" && executable.length <= 1024)
        return { action, executable };
      throw new Error("请提供应用的可执行文件名或路径");
    case "select":
      if (isWindowCoordinate(processId) && processId > 0)
        return { action, processId };
      throw new Error("请提供应用的进程 ID");
    case "observe":
    case "activate":
    case "screenshot":
    case "close":
      return { action, window };
    case "type":
      if (typeof text === "string" && text.length > 0 && text.length <= 4096)
        return { action, window, text };
      throw new Error("请提供 1–4096 个字符");
    case "key":
      if (typeof keys === "string" && keys.length <= 64)
        return { action, window, keys: parseShortcut(keys) };
      throw new Error("请提供快捷键");
    case "click":
      if (
        typeof control === "string" &&
        control.length <= 256 &&
        /^-?\d+(\.-?\d+)*$/.test(control)
      )
        return { action, window, control };
      if (isWindowCoordinate(x) && isWindowCoordinate(y))
        return { action, window, x, y };
      throw new Error("请提供控件 ID，或目标窗口内的 x 和 y");
    default:
      throw new Error("未知桌面控制操作");
  }
}

const executablePath = /^[a-z]:[\\/][^:*?"<>|]+\.exe$/i;

const fail = (output: string): ToolResult => ({ output, isError: true });
const success = (output: string): ToolResult => ({ output, isError: false });

export function createComputerUseTool(options: {
  attachToolImages: boolean;
  screenshotDirFor: (taskId: string) => string;
}): ToolDefinition {
  let owner:
    | {
        signal: AbortSignal;
        release: () => void;
        app?: Application;
        busy: boolean;
      }
    | undefined;

  return {
    name: "computer_use",
    description:
      "Windows 本机软件控制，仅在用户要求操作本地应用时使用。list 列出有窗口的进程（无窗口内容）。select 按 processId 选择已打开应用，open 按本机可执行文件绝对路径或 notepad.exe 打开应用，这两种操作需要用户批准。observe 读取目标窗口控件和文字，activate 切换前台，click 点击 observe 返回的 control 或截图内 x/y，type 输入 Unicode 文字，key 发送如 Ctrl+Shift+S 的快捷键。screenshot 仅截取目标窗口。close 请求正常关闭指定窗口，保留应用的保存确认。可用 window 指定 observe 返回的同应用窗口，默认选择当前前台窗口或目标应用首个窗口。切换应用需重新选择并授权。",
    permission: "readonly", // The per-app manual gate is checked inside this tool, independently of task modes.
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          enum: [
            "list",
            "open",
            "select",
            "observe",
            "activate",
            "click",
            "type",
            "key",
            "screenshot",
            "close",
          ],
        },
        executable: { type: "string", maxLength: 1024 },
        processId: { type: "integer", minimum: 1 },
        window: { type: "string", pattern: "^[0-9]+$" },
        control: { type: "string", pattern: "^-?[0-9]+(\\.-?[0-9]+)*$" },
        x: { type: "integer", minimum: 0 },
        y: { type: "integer", minimum: 0 },
        text: { type: "string", maxLength: 4096 },
        keys: { type: "string", maxLength: 64 },
      },
    },
    async execute(raw, context) {
      const { signal, requestManualApproval } = context;
      if (context.executorId || !signal || !requestManualApproval)
        return fail("桌面控制仅供当前主代理使用");
      if (signal.aborted) return fail("本轮已中断");
      const args = parseAction(raw);
      const request = (details: NativeRequest) =>
        runWindows({ hostId: process.pid, ...details }, signal);
      const list = () => request({ action: "list" });

      if (args.action === "list") {
        const { apps } = await list();
        return success(
          JSON.stringify(
            apps?.map(({ id, name }) => ({ processId: id, name })) ?? []
          )
        );
      }
      if (owner && owner.signal !== signal)
        return fail("另一个任务正在控制桌面，请等待当前轮结束");
      const binding = args.action === "open" || args.action === "select";
      if (!binding && !owner?.app)
        return fail("请先 open 或 select 并获得用户批准");
      if (owner?.busy) return fail("已有桌面操作正在执行");
      if (!owner) {
        const current = { signal, busy: false, release };
        function release() {
          if (owner !== current || current.busy) return;
          signal?.removeEventListener("abort", release);
          owner = undefined;
        }
        owner = current;
        signal.addEventListener("abort", release, { once: true });
      }
      const current = owner;
      current.busy = true;
      try {
        if (args.action === "open") {
          const target = args.executable;
          const systemNotepad = target.toLowerCase() === "notepad.exe";
          if (!systemNotepad && !executablePath.test(target)) {
            return fail("请提供应用的 .exe 绝对路径，或使用 notepad.exe");
          }
          const executable = await realpath(
            systemNotepad
              ? join(
                  process.env.SystemRoot ?? "C:\\Windows",
                  "System32",
                  "notepad.exe"
                )
              : resolve(target)
          );
          if (
            !executablePath.test(executable) ||
            !(await stat(executable)).isFile()
          )
            return fail("应用程序不可用");
          if (
            !(await requestManualApproval(
              `打开并在本轮控制 ${executable} 及其对话框。`
            ))
          )
            return fail("用户未批准打开应用");
          const { app } = await request({
            action: "open",
            executable,
            systemNotepad,
          });
          if (!app) return fail("应用未提供可用窗口");
          current.app = app;
          return success(`已打开 ${app.name}，可用 observe 查看窗口`);
        }
        if (args.action === "select") {
          const { apps } = await list();
          const app = apps?.find(({ id }) => id === args.processId);
          if (!app) return fail("应用已关闭或没有可用窗口，请重新调用 list");
          if (
            (current.app?.id !== app.id ||
              current.app.started !== app.started) &&
            !(await requestManualApproval(
              `在本轮控制 ${app.name}（进程 ${app.id}）及其对话框。`
            ))
          )
            return fail("用户未批准控制应用");
          current.app = app;
          await request({ action: "activate", app });
          return success(`已选择 ${app.name}，可用 observe 查看窗口`);
        }
        if (!current.app) return fail("请先选择并批准目标应用");
        const target = { ...args, app: current.app };
        if (args.action === "screenshot") {
          const { png, window } = await request(target);
          if (!png || !context.toolCallId) return fail("无法保存目标窗口截图");
          const directory = options.screenshotDirFor(context.taskId);
          await mkdir(directory, { recursive: true });
          await writeFile(
            join(directory, `${context.toolCallId}.png`),
            Buffer.from(png, "base64"),
            { signal }
          );
          return {
            ...success(
              options.attachToolImages
                ? `已截取目标窗口 ${window}`
                : `已截取目标窗口 ${window}，当前模型未启用附图。请用 observe 读取窗口。`
            ),
            images: [{ mediaType: "image/png", data: png }],
          };
        }
        const result = await request(target);
        return success(result.result ?? JSON.stringify(result));
      } finally {
        current.busy = false;
        if (signal.aborted || !current.app) current.release();
      }
    },
  };
}
