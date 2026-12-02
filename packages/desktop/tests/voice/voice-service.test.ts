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
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { transcribeVoice } from "../../src/voice/voice-service";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const windowsTest =
  process.platform === "win32" && process.arch === "x64" ? it : it.skip;

function pcmWav(seconds: number): Uint8Array {
  const wav = new Uint8Array(44 + seconds * 16_000 * 2);
  const view = new DataView(wav.buffer);
  wav.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, wav.length - 8, true);
  wav.set(new TextEncoder().encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  wav.set(new TextEncoder().encode("data"), 36);
  view.setUint32(40, wav.length - 44, true);
  return wav;
}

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

windowsTest(
  "默认使用 turbo 量化模型，并将中文选择传给本地识别程序",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "codexlike-voice-test-"));
    const voiceDir = join(root, "voice");
    const engineDir = join(voiceDir, "whisper-b5454");
    mkdirSync(engineDir, { recursive: true });
    writeFileSync(join(engineDir, "whisper-cli.exe"), "");
    for (const [name, bytes] of [
      ["ggml-base.bin", 147_951_465],
      ["ggml-small.bin", 487_601_967],
      ["ggml-large-v3-turbo-q5_0.bin", 574_041_195],
    ] as const) {
      const modelPath = join(voiceDir, name);
      writeFileSync(modelPath, "");
      truncateSync(modelPath, bytes);
    }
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
    const wav = pcmWav(5);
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
      expect(vi.mocked(spawn).mock.calls[0]?.[1]).toContain(
        join(voiceDir, "ggml-large-v3-turbo-q5_0.bin")
      );
      expect(vi.mocked(spawn).mock.calls[0]?.[1]).toContain("zh");
      const args = vi.mocked(spawn).mock.calls[0]?.[1];
      expect(args?.[args.indexOf("-t") + 1]).toBe(
        String(Math.min(8, availableParallelism()))
      );
      expect(args?.[args.indexOf("-ac") + 1]).toBe("768");

      await transcribeVoice({
        dataDir: root,
        wav: pcmWav(30),
        language: "zh",
        signal: new AbortController().signal,
        onProgress: () => {},
      });
      expect(vi.mocked(spawn).mock.calls[1]?.[1]).not.toContain("-ac");
    } finally {
      vi.mocked(spawn).mockReset();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
