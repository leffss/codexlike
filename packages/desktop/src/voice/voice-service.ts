import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { unzipSync } from "fflate";

import type { VoiceLanguage, VoiceProgress } from "../shared/ipc";

const ENGINE_URL =
  "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-x64.zip";
const ENGINE_SHA256 =
  "6ba69e3482d7826214f90a6a9c84ca07782aec1e1d0c6a7c30c994fd5d816ccb";
const MODEL_URL =
  "https://huggingface.co/ggerganov/whisper.cpp/resolve/fb5ed9369c26eaf08392504d8446da431e0fffb9/ggml-large-v3-turbo-q5_0.bin";
const MODEL_SHA256 =
  "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2";
const MODEL_BYTES = 574_041_195;
export const MAX_VOICE_WAV_BYTES = 4_000_000;

function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("语音识别已取消");
}

async function downloadVerified(
  url: string,
  target: string,
  sha256: string,
  expectedBytes: number | null,
  signal: AbortSignal,
  onProgress: (percent: number | null) => void
): Promise<void> {
  aborted(signal);
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) {
    throw new Error(`下载语音识别组件失败：HTTP ${response.status}`);
  }
  const total = Number(response.headers.get("content-length")) || expectedBytes;
  const partial = `${target}.part`;
  const hash = createHash("sha256");
  let received = 0;
  await mkdir(join(target, ".."), { recursive: true });
  try {
    await pipeline(
      Readable.fromWeb(response.body as never),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk);
          received += chunk.length;
          onProgress(
            total ? Math.min(100, Math.floor((received / total) * 100)) : null
          );
          callback(null, chunk);
        },
      }),
      createWriteStream(partial),
      { signal }
    );
    if (
      hash.digest("hex") !== sha256 ||
      (expectedBytes !== null && received !== expectedBytes)
    ) {
      throw new Error("语音识别组件校验失败，请重试");
    }
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function ensureEngine(
  root: string,
  signal: AbortSignal,
  report: (stage: VoiceProgress["stage"], percent: number | null) => void
): Promise<string> {
  const dir = join(root, "whisper-b5454");
  const exe = join(dir, "whisper-cli.exe");
  if (await exists(exe)) return exe;
  const archive = join(root, "whisper-b5454.zip");
  await downloadVerified(
    ENGINE_URL,
    archive,
    ENGINE_SHA256,
    8_928_640,
    signal,
    (percent) => report("engine", percent)
  );
  try {
    aborted(signal);
    const entries = unzipSync(new Uint8Array(await readFile(archive)));
    await mkdir(dir, { recursive: true });
    for (const [path, bytes] of Object.entries(entries)) {
      const name = basename(path);
      if (name.toLowerCase().endsWith(".dll")) {
        await writeFile(join(dir, name), bytes);
      }
    }
    const cli = entries["Release/whisper-cli.exe"];
    if (!cli) throw new Error("下载的语音识别程序不完整");
    aborted(signal);
    await writeFile(exe, cli);
    return exe;
  } finally {
    await rm(archive, { force: true });
  }
}

async function ensureModel(
  root: string,
  signal: AbortSignal,
  report: (stage: VoiceProgress["stage"], percent: number | null) => void
): Promise<string> {
  const model = join(root, "ggml-large-v3-turbo-q5_0.bin");
  if ((await stat(model).catch(() => null))?.size === MODEL_BYTES) return model;
  await downloadVerified(
    MODEL_URL,
    model,
    MODEL_SHA256,
    MODEL_BYTES,
    signal,
    (percent) => report("model", percent)
  );
  return model;
}

function shortRecordingContextArgs(wav: Uint8Array): string[] {
  // 仅对 UI 生成的 16 kHz 单声道 PCM WAV 使用缩短的上下文。
  // 更长的录音保持完整上下文，否则后半段可能被截断。
  if (wav.length < 44 || wav.length > 44 + 10 * 32_000) return [];
  const header = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  if (
    header.getUint32(16, true) !== 16 ||
    header.getUint16(20, true) !== 1 ||
    header.getUint16(22, true) !== 1 ||
    header.getUint32(24, true) !== 16_000 ||
    header.getUint16(34, true) !== 16 ||
    header.getUint32(40, true) !== wav.length - 44 ||
    Buffer.from(wav.subarray(36, 40)).toString() !== "data"
  ) {
    return [];
  }
  return ["-ac", "768"];
}

async function runWhisper(
  exe: string,
  model: string,
  wav: Uint8Array,
  language: VoiceLanguage,
  signal: AbortSignal
): Promise<string> {
  const temp = await mkdtemp(join(tmpdir(), "codexlike-voice-"));
  const input = join(temp, "input.wav");
  const output = join(temp, "output");
  try {
    await writeFile(input, wav);
    aborted(signal);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        exe,
        [
          "-m",
          model,
          "-f",
          input,
          "-l",
          language,
          "-t",
          String(Math.min(8, availableParallelism())),
          ...shortRecordingContextArgs(wav),
          "-otxt",
          "-of",
          output,
          "-np",
          "-nt",
        ],
        {
          cwd: join(exe, ".."),
          windowsHide: true,
        }
      );
      let stderr = "";
      const stop = () => child.kill();
      signal.addEventListener("abort", stop, { once: true });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      child.once("error", (error) => {
        signal.removeEventListener("abort", stop);
        reject(error);
      });
      child.once("close", (code) => {
        signal.removeEventListener("abort", stop);
        if (signal.aborted) reject(new Error("语音识别已取消"));
        else if (code === 0) resolve();
        else
          reject(
            new Error(`本地语音识别失败：${stderr.trim() || `退出码 ${code}`}`)
          );
      });
    });
    return (await readFile(`${output}.txt`, "utf8")).trim();
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function transcribeVoice(options: {
  dataDir: string;
  wav: Uint8Array;
  language: VoiceLanguage;
  signal: AbortSignal;
  onProgress: (stage: VoiceProgress["stage"], percent: number | null) => void;
}): Promise<string> {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("本地语音识别目前支持 Windows x64");
  }
  const { wav, signal, onProgress } = options;
  if (
    wav.length < 44 ||
    wav.length > MAX_VOICE_WAV_BYTES ||
    Buffer.from(wav.subarray(0, 4)).toString() !== "RIFF" ||
    Buffer.from(wav.subarray(8, 12)).toString() !== "WAVE"
  ) {
    throw new Error("录音格式或时长无效，请重新录音");
  }
  const root = join(options.dataDir, "voice");
  await mkdir(root, { recursive: true });
  const exe = await ensureEngine(root, signal, onProgress);
  const model = await ensureModel(root, signal, onProgress);
  aborted(signal);
  onProgress("transcribing", null);
  return runWhisper(exe, model, wav, options.language, signal);
}
