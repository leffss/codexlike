// 一次性统计：read_file 重复读与投影截断的关系。
// 用法：node .scratch/source-reduction/readfile-stats.mjs [dbPath]
import { DatabaseSync } from "node:sqlite";

const dbPath =
  process.argv[2] ?? "C:/Users/leffss/.codexlike/task-workbench.db";
const db = new DatabaseSync(dbPath, { readOnly: true });
const q = (sql, ...args) => db.prepare(sql).all(...args);
const parse = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
const pct = (a, b) => (b === 0 ? "0%" : ((a / b) * 100).toFixed(1) + "%");

const rows = q(
  `select tc.id, tc.task_id, tc.arguments, tc.output, tc.created_at, s.record
   from tool_calls tc left join tool_result_snapshots s on s.tool_call_id = tc.id
   where tc.tool_name = 'read_file' order by tc.task_id, tc.created_at`
);

console.log("== read_file 总览 ==");
console.log(
  "calls:",
  rows.length,
  "with snapshot:",
  rows.filter((r) => r.record).length
);

let clipped = 0;
let fullBytesTotal = 0;
let projectedTotal = 0;
const clippedRows = [];
for (const r of rows) {
  if (!r.record) continue;
  const rec = parse(r.record);
  const full = rec?.output ?? "";
  const fullBytes = rec?.outputBytes ?? Buffer.byteLength(full);
  const projected = r.output ?? "";
  fullBytesTotal += fullBytes;
  projectedTotal += Buffer.byteLength(projected);
  if (fullBytes > 8192 && projected.includes("投影已省略")) {
    clipped++;
    clippedRows.push({
      ...r,
      fullBytes,
      fullChars: full.length,
      projectedChars: projected.length,
      path: parse(r.arguments)?.path,
    });
  }
}
console.log(
  `投影截断（>8KiB 且出现省略提示）: ${clipped} / ${rows.length} (${pct(clipped, rows.length)})`
);
console.log(
  `回灌模型总量: full=${fullBytesTotal} bytes → projected=${projectedTotal} bytes (${pct(projectedTotal, fullBytesTotal)})`
);
const ratios = clippedRows
  .map((r) => r.projectedChars / r.fullChars)
  .sort((a, b) => a - b);
const medianRatio = ratios.length
  ? ratios[Math.floor(ratios.length / 2)]
  : null;
console.log(
  `截断样本 projected/full 字符比中位数: ${medianRatio === null ? "n/a" : (medianRatio * 100).toFixed(1) + "%"}`
);
console.log("截断最多的路径:");
const byPath = new Map();
for (const r of clippedRows) byPath.set(r.path, (byPath.get(r.path) ?? 0) + 1);
for (const [p, n] of [...byPath].sort((a, b) => b[1] - a[1]).slice(0, 10))
  console.log(`  x${n}\t${p}`);

console.log("\n== 投影截断后模型是否补读 ==");
let afterClipTotal = 0;
let afterClipReadToolResult = 0;
let afterClipReRead = 0;
for (let i = 0; i < rows.length; i++) {
  const r = clippedRows.find((x) => x.id === rows[i].id);
  if (!r) continue;
  afterClipTotal++;
  const path = parse(r.arguments)?.path;
  const next = rows.slice(i + 1, i + 4); // 同任务后续最多 3 次工具调用内看（仅 read_file 序列）
  if (next.some((x) => x.tool_name === "read_tool_result"))
    afterClipReadToolResult++;
  if (next.some((x) => parse(x.arguments)?.path === path && x.id !== r.id))
    afterClipReRead++;
}
console.log(
  `截断样本 ${afterClipTotal}；随后 3 次工具调用内出现 read_tool_result: ${afterClipReadToolResult}；再次 read_file 同路径: ${afterClipReRead}`
);

// 注意：上面的 next 只含 read_file，无法看到 read_tool_result；改查全量表。
const allCalls = q(
  `select task_id, tool_name, arguments, created_at from tool_calls order by task_id, created_at`
);
let afterClipReadToolResult2 = 0;
let afterClipReRead2 = 0;
for (const r of clippedRows) {
  const taskCalls = allCalls.filter((x) => x.task_id === r.task_id);
  const idx = taskCalls.findIndex(
    (x) => x.created_at === r.created_at && x.tool_name === "read_file"
  );
  if (idx < 0) continue;
  const next = taskCalls.slice(idx + 1, idx + 5);
  if (next.some((x) => x.tool_name === "read_tool_result"))
    afterClipReadToolResult2++;
  if (
    next.some(
      (x) => x.tool_name === "read_file" && parse(x.arguments)?.path === r.path
    )
  )
    afterClipReRead2++;
}
console.log(
  `（全量口径）随后 4 次工具调用内 read_tool_result: ${afterClipReadToolResult2}；再次 read_file 同路径: ${afterClipReRead2}`
);

console.log("\n== 重复读分类（同任务同 path）==");
const byTaskPath = new Map();
for (const r of rows) {
  const a = parse(r.arguments) ?? {};
  const key = r.task_id + "\u0000" + (a.path ?? "?");
  if (!byTaskPath.has(key)) byTaskPath.set(key, []);
  byTaskPath.get(key).push({ ...r, args: a });
}
let exactDup = 0;
let chunked = 0;
let repeats = 0;
let afterEdit = 0;
let noEdit = 0;
for (const [key, list] of byTaskPath) {
  if (list.length < 2) continue;
  repeats += list.length - 1;
  const sigs = new Map();
  for (const x of list) {
    const sig = JSON.stringify([x.args.offset ?? null, x.args.limit ?? null]);
    sigs.set(sig, (sigs.get(sig) ?? 0) + 1);
  }
  let exact = 0;
  for (const n of sigs.values()) if (n > 1) exact += n - 1;
  exactDup += exact;
  chunked += list.length - 1 - exact;

  // 检查两次读之间是否有写该文件的工具调用
  const taskCalls = allCalls.filter((x) => x.task_id === list[0].task_id);
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1];
    const cur = list[i];
    const between = taskCalls.filter(
      (x) => x.created_at > prev.created_at && x.created_at < cur.created_at
    );
    const touched = between.some((x) => {
      if (x.tool_name === "write_file")
        return parse(x.arguments)?.path === cur.args.path;
      if (x.tool_name === "apply_patch") {
        const text = String(parse(x.arguments)?.patch ?? "");
        return text.includes(cur.args.path);
      }
      return false;
    });
    if (touched) afterEdit++;
    else noEdit++;
  }
}
console.log(`重复读次数（按 path 的额外读）: ${repeats}`);
console.log(
  `  完全相同参数（同 offset/limit）: ${exactDup} (${pct(exactDup, repeats)})`
);
console.log(`  不同分段参数（分块读）: ${chunked} (${pct(chunked, repeats)})`);
console.log(
  `  两次读之间有写/补丁: ${afterEdit} (${pct(afterEdit, repeats)})=编辑后复核`
);
console.log(
  `  两次读之间无写/补丁: ${noEdit} (${pct(noEdit, repeats)})=重复探索/分块读`
);

console.log("\n== 重复读 top（按 path 聚合）==");
const top = [...byTaskPath]
  .filter(([, l]) => l.length > 2)
  .sort((a, b) => b[1].length - a[1].length);
for (const [key, l] of top.slice(0, 12)) {
  const [taskId, path] = key.split("\u0000");
  console.log(`x${l.length}\t${path}\t${taskId.slice(0, 8)}`);
}
