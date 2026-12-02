import { execFile } from "node:child_process";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const samplesDir = resolve(
  process.argv[2] ?? ".scratch/voice-accuracy/samples"
);
const modelDir = join(homedir(), ".codexlike", "voice");
const cli = join(modelDir, "whisper-b5454", "whisper-cli.exe");
const configurations = [
  { name: "base-auto", model: "ggml-base.bin", language: "auto" },
  { name: "base-zh", model: "ggml-base.bin", language: "zh" },
  { name: "small-zh", model: "ggml-small.bin", language: "zh" },
  {
    name: "turbo-q5-zh",
    model: "ggml-large-v3-turbo-q5_0.bin",
    language: "zh",
  },
];

function normalized(text) {
  return Array.from(
    text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\p{P}\p{S}\s]/gu, "")
  );
}

function editDistance(expected, actual) {
  let previous = Array.from({ length: actual.length + 1 }, (_, i) => i);
  for (let i = 1; i <= expected.length; i++) {
    const next = [i];
    for (let j = 1; j <= actual.length; j++) {
      next[j] = Math.min(
        next[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (expected[i - 1] === actual[j - 1] ? 0 : 1)
      );
    }
    previous = next;
  }
  return previous[actual.length];
}

function samplePath(file) {
  if (typeof file !== "string" || !file.toLowerCase().endsWith(".wav")) {
    throw new Error("样本必须是 WAV 文件");
  }
  const path = resolve(samplesDir, file);
  if (!path.startsWith(`${samplesDir}${sep}`) || basename(path) !== file) {
    throw new Error(`样本文件名无效：${file}`);
  }
  return path;
}

async function transcribe(sample, configuration) {
  const temp = await mkdtemp(join(tmpdir(), "codexlike-voice-bench-"));
  const output = join(temp, "result");
  const start = performance.now();
  try {
    await run(
      cli,
      [
        "-m",
        join(modelDir, configuration.model),
        "-f",
        samplePath(sample.file),
        "-l",
        configuration.language,
        "-otxt",
        "-of",
        output,
        "-np",
        "-nt",
      ],
      { cwd: dirname(cli), windowsHide: true, timeout: 180_000 }
    );
    const seconds = Math.round((performance.now() - start) / 100) / 10;
    return { text: (await readFile(`${output}.txt`, "utf8")).trim(), seconds };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const manifest = JSON.parse(
  await readFile(join(samplesDir, "manifest.json"), "utf8")
);
if (!Array.isArray(manifest.samples) || manifest.samples.length === 0) {
  throw new Error("manifest.json 需要非空 samples 数组");
}
const results = [];
for (const sample of manifest.samples) {
  if (
    typeof sample.reference !== "string" ||
    !sample.reference.trim() ||
    !Array.isArray(sample.terms) ||
    sample.terms.some((term) => typeof term !== "string")
  ) {
    throw new Error(`样本 ${sample.file ?? "?"} 缺少 reference 或 terms`);
  }
  const reference = normalized(sample.reference);
  for (const configuration of configurations) {
    const { text: transcript, seconds } = await transcribe(
      sample,
      configuration
    );
    const actual = normalized(transcript);
    results.push({
      file: sample.file,
      configuration: configuration.name,
      reference: sample.reference,
      transcript,
      referenceChars: reference.length,
      charErrors: editDistance(reference, actual),
      termHits: sample.terms.filter((term) =>
        actual.join("").includes(normalized(term).join(""))
      ).length,
      termTotal: sample.terms.length,
      seconds,
    });
  }
}

const summary = configurations.map((configuration) => {
  const rows = results.filter(
    (row) => row.configuration === configuration.name
  );
  const chars = rows.reduce((sum, row) => sum + row.referenceChars, 0);
  const errors = rows.reduce((sum, row) => sum + row.charErrors, 0);
  return {
    configuration: configuration.name,
    charErrors: errors,
    charErrorRate: chars ? Math.round((errors / chars) * 1000) / 10 : null,
    termHits: rows.reduce((sum, row) => sum + row.termHits, 0),
    termTotal: rows.reduce((sum, row) => sum + row.termTotal, 0),
    maxSeconds: Math.max(...rows.map((row) => row.seconds)),
  };
});
const baseZhErrors = summary.find(
  (row) => row.configuration === "base-zh"
).charErrors;
const smallZhErrors = summary.find(
  (row) => row.configuration === "small-zh"
).charErrors;
const smallReductionVsBaseZh = baseZhErrors
  ? Math.round(((baseZhErrors - smallZhErrors) / baseZhErrors) * 1000) / 10
  : null;
const turboZhErrors = summary.find(
  (row) => row.configuration === "turbo-q5-zh"
).charErrors;
const turboReductionVsSmallZh = smallZhErrors
  ? Math.round(((smallZhErrors - turboZhErrors) / smallZhErrors) * 1000) / 10
  : null;
await writeFile(
  join(samplesDir, "results.json"),
  `${JSON.stringify({ summary, smallReductionVsBaseZh, turboReductionVsSmallZh, results }, null, 2)}\n`
);
console.table(summary);
console.log(
  `small 相对 base + 中文的错误字符数下降：${smallReductionVsBaseZh === null ? "基线无错误，无法计算" : `${smallReductionVsBaseZh}%`}`
);
console.log(
  `turbo-q5 相对 small + 中文的错误字符数下降：${turboReductionVsSmallZh === null ? "基线无错误，无法计算" : `${turboReductionVsSmallZh}%`}`
);
console.log(`逐条结果已保存到 ${join(samplesDir, "results.json")}`);
