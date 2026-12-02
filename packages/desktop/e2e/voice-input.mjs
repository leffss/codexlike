// 语音输入覆盖首条消息之前和已有任务的真实 Electron 输入路径。
// 仅替换麦克风音频源与识别结果；按钮、预加载桥和 IPC 仍按生产路径运行。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  assert,
  closeApp,
  createMockProfile,
  launchApp,
  startMockProvider,
} from "./helpers.mjs";

const root = mkdtempSync(join(tmpdir(), "codexlike-e2e-voice-"));
const provider = await startMockProvider((ctx) => ctx.textRound("收到"));
let app;
try {
  const launched = await launchApp({ homeDir: join(root, "home") });
  app = launched.app;
  const window = launched.window;
  const clipboardPermission = await window.evaluate(
    async () =>
      (await navigator.permissions.query({ name: "clipboard-write" })).state
  );
  assert(
    clipboardPermission === "granted",
    "麦克风权限处理不能阻断已有的复制能力"
  );
  await createMockProfile(window, { name: "Voice Mock", port: provider.port });
  await window.getByTestId("new-task").click();
  await window.getByTestId("new-task-start").waitFor();

  // 替换 IPC 服务端的识别结果，验证 renderer → preload → main 的输入路径。
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("voice:transcribe");
    ipcMain.handle("voice:transcribe", (_event, _requestId, wav, language) => {
      if (
        !(wav instanceof Uint8Array) ||
        Buffer.from(wav.subarray(0, 4)).toString() !== "RIFF"
      ) {
        throw new Error("语音输入未生成 WAV");
      }
      if (language === "zh") return "你好 hello";
      if (language === "auto") return "hello world";
      throw new Error("语音输入未传递语言选择");
    });
  });
  await window.evaluate(() => {
    const stream = { getTracks: () => [{ stop() {} }] };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => stream },
    });
    window.MediaRecorder = class {
      static isTypeSupported() {
        return true;
      }
      state = "inactive";
      mimeType = "audio/webm;codecs=opus";
      ondataavailable = null;
      onstop = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        queueMicrotask(() => {
          this.ondataavailable?.({ data: new Blob(["voice fixture"]) });
          this.onstop?.();
        });
      }
    };
    window.AudioContext = class {
      async decodeAudioData() {
        return { duration: 1 };
      }
      async close() {}
    };
    window.OfflineAudioContext = class {
      destination = {};
      createBufferSource() {
        return { buffer: null, connect() {}, start() {} };
      }
      async startRendering() {
        return { getChannelData: () => new Float32Array(16_000) };
      }
    };
  });

  const input = window.getByTestId("composer-input");
  await input.fill("已有文字");
  await window.getByTestId("composer-voice").click();
  await window
    .getByTestId("voice-status")
    .filter({ hasText: "录音中" })
    .waitFor();
  await window.getByTestId("composer-voice").click();
  await window.waitForFunction(
    () =>
      document.querySelector('[data-testid="composer-input"]')?.value ===
      "已有文字\n你好 hello"
  );
  assert(
    (await window.evaluate(
      async () => (await window.codexlike.tasks.list()).length
    )) === 0,
    "语音识别只追加到新建任务输入，不能自动发送或创建任务"
  );

  await window.getByTestId("composer-send").click();
  await window.getByTestId("message-assistant").waitFor();
  await window.getByTestId("voice-language").click();
  await window.getByTestId("voice-language-option-auto").click();
  await window.getByTestId("composer-voice").click();
  await window
    .getByTestId("voice-status")
    .filter({ hasText: "录音中" })
    .waitFor();
  await window.getByTestId("composer-voice").click();
  await window.waitForFunction(
    () =>
      document.querySelector('[data-testid="composer-input"]')?.value ===
      "hello world"
  );
  console.log("[e2e] 新建与已有任务语音输入按所选语言回填草稿 ✅");
} finally {
  await closeApp(app);
  provider.server.closeAllConnections();
  await new Promise((resolve) => provider.server.close(resolve));
  assert(
    dirname(resolve(root)) === resolve(tmpdir()) &&
      basename(root).startsWith("codexlike-e2e-voice-"),
    "临时目录清理目标必须位于系统临时目录"
  );
  rmSync(root, { recursive: true, force: true });
}
