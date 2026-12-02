import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { transcribeVoice } from "../../src/voice/voice-service";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const windowsTest =
  process.platform === "win32" && process.arch === "x64" ? it : it.skip;

windowsTest("首次语音输入会创建尚不存在的数据目录", async () => {
  const root = mkdtempSync(join(tmpdir(), "codexlike-voice-test-"));
  const dataDir = join(root, "nested", "home");
  const wav = new Uint8Array(44);
  wav.set(new TextEncoder().encode("RIFF"), 0);
  wav.set(new TextEncoder().encode("WAVE"), 8);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockRejectedValue(new Error("offline fixture"))
  );
  try {
    await expect(
      transcribeVoice({
        dataDir,
        wav,
        language: "zh",
        signal: new AbortController().signal,
        onProgress: () => {},
      })
    ).rejects.toThrow("offline fixture");
    expect(existsSync(join(dataDir, "voice"))).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    expect(dirname(resolve(root))).toBe(resolve(tmpdir()));
    expect(basename(root)).toMatch(/^codexlike-voice-test-/);
    rmSync(root, { recursive: true, force: true });
  }
});

windowsTest("中文语音输入将语言选择传给本地识别程序", async () => {
  const root = mkdtempSync(join(tmpdir(), "codexlike-voice-test-"));
  const voiceDir = join(root, "voice");
  const engineDir = join(voiceDir, "whisper-b5454");
  mkdirSync(engineDir, { recursive: true });
  writeFileSync(join(engineDir, "whisper-cli.exe"), "");
  const modelPath = join(voiceDir, "ggml-base.bin");
  writeFileSync(modelPath, "");
  truncateSync(modelPath, 147_951_465);
  const child = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockImplementation((_, args) => {
    const output = args?.[args.indexOf("-of") + 1];
    if (typeof output !== "string") throw new Error("缺少识别输出路径");
    writeFileSync(`${output}.txt`, "React 项目");
    queueMicrotask(() => child.emit("close", 0));
    return child as unknown as ReturnType<typeof spawn>;
  });
  const wav = new Uint8Array(44);
  wav.set(new TextEncoder().encode("RIFF"), 0);
  wav.set(new TextEncoder().encode("WAVE"), 8);
  try {
    await expect(
      transcribeVoice({
        dataDir: root,
        wav,
        language: "zh",
        signal: new AbortController().signal,
        onProgress: () => {},
      })
    ).resolves.toBe("React 项目");
    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toContain("zh");
  } finally {
    vi.mocked(spawn).mockReset();
    rmSync(root, { recursive: true, force: true });
  }
});
