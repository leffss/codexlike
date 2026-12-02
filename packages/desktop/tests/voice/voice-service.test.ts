import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { transcribeVoice } from "../../src/voice/voice-service";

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
