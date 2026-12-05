// 一次性统计：工具调用源头分布，用于设计「源头减量」。
// 用法：node .scratch/source-reduction/stats.mjs [dbPath]
import { DatabaseSync } from "node:sqlite";

const dbPath =
  process.argv[2] ?? "C:/Users/leffss/.codexlike/task-workbench.db";
const db = new DatabaseSync(dbPath, { readOnly: true });
const q = (sql, ...args) => db.prepare(sql).all(...args);

const pct = (a, b) => (b === 0 ? "0%" : ((a / b) * 100).toFixed(1) + "%");
const median = (xs) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const parse = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

console.log("== 1. 全部主任务工具调用（按次数） ==");
const mainTools = q(
  `select tool_name, count(*) n, sum(is_error) errs, count(distinct task_id) tasks
   from tool_calls group by tool_name order by n desc`
);
const mainTotal = mainTools.reduce((a, r) => a + r.n, 0);
for (const r of mainTools)
  console.log(
    `${r.tool_name}\t${r.n}\t${pct(r.n, mainTotal)}\terr=${r.errs}\ttasks=${r.tasks}`
  );
console.log("total main tool calls:", mainTotal);

console.log("\n== 2. 全部子代理工具调用 ==");
try {
  const subTools = q(
    `select tool_name, count(*) n, sum(is_error) errs from subagent_tool_calls group by tool_name order by n desc`
  );
  const subTotal = subTools.reduce((a, r) => a + r.n, 0);
  for (const r of subTools)
    console.log(`${r.tool_name}\t${r.n}\t${pct(r.n, subTotal)}\terr=${r.errs}`);
  console.log("total subagent tool calls:", subTotal);
} catch (e) {
  console.log("subagent_tool_calls 不可用:", e.message);
}

console.log(
  "\n== 3. 多步任务样本（主任务工具数 >= 20，按最近活动排序，取 12 个） =="
);
const sampleTasks = q(
  `select t.id, t.title, count(tc.id) n, max(tc.created_at) last
   from tasks t join tool_calls tc on tc.task_id = t.id
   group by t.id having n >= 20 order by last desc limit 12`
);
for (const t of sampleTasks)
  console.log(`${t.id}\t${t.n}\t${t.last}\t${t.title}`);

const ids = sampleTasks.map((t) => t.id);
const placeholders = ids.map(() => "?").join(",");

console.log("\n== 4. 样本任务的工具构成 ==");
const sampleMix = q(
  `select tool_name, count(*) n from tool_calls where task_id in (${placeholders})
   group by tool_name order by n desc`,
  ...ids
);
const sampleTotal = sampleMix.reduce((a, r) => a + r.n, 0);
for (const r of sampleMix)
  console.log(`${r.tool_name}\t${r.n}\t${pct(r.n, sampleTotal)}`);
console.log("sample total:", sampleTotal);

const rows = q(
  `select id, task_id, tool_name, arguments, output, is_error, created_at
   from tool_calls where task_id in (${placeholders}) order by task_id, created_at`,
  ...ids
);

console.log("\n== 5. 重复调用（同任务内 tool_name+arguments 完全相同） ==");
{
  const map = new Map();
  for (const r of rows) {
    const key = r.task_id + "\u0000" + r.tool_name + "\u0000" + r.arguments;
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  let dupExtra = 0;
  const offenders = [];
  for (const [key, n] of map) {
    if (n > 1) {
      dupExtra += n - 1;
      const [taskId, tool, args] = key.split("\u0000");
      offenders.push({ taskId, tool, n, args });
    }
  }
  console.log(
    `完全重复的多余调用: ${dupExtra} / ${rows.length} (${pct(dupExtra, rows.length)})`
  );
  offenders.sort((a, b) => b.n - a.n);
  for (const o of offenders.slice(0, 15)) {
    console.log(
      `  x${o.n}\t${o.tool}\t${o.args.slice(0, 160).replace(/\n/g, " ")}`
    );
  }
}

console.log("\n== 6. terminal_read 行为 ==");
{
  const trs = rows.filter((r) => r.tool_name === "terminal_read");
  const withWait = trs.filter((r) => parse(r.arguments)?.wait === true).length;
  const emptyOut = trs.filter(
    (r) => !r.output || r.output.trim() === ""
  ).length;
  const outLens = trs.map((r) => (r.output ?? "").length);
  console.log(
    `count=${trs.length} wait=true ${withWait} (${pct(withWait, trs.length)}) emptyOutput=${emptyOut} (${pct(emptyOut, trs.length)}) outputLen median=${median(outLens)} max=${Math.max(0, ...outLens)} totalChars=${outLens.reduce((a, b) => a + b, 0)}`
  );
  // 同一 task+session 的连续读取间隔
  const bySession = new Map();
  for (const r of trs) {
    const sid = parse(r.arguments)?.sessionId ?? "?";
    const key = r.task_id + "\u0000" + sid;
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key).push(Date.parse(r.created_at));
  }
  const gaps = [];
  for (const ts of bySession.values()) {
    ts.sort((a, b) => a - b);
    for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1]);
  }
  console.log(
    `sessions=${bySession.size} gap median=${median(gaps)}ms p90=${[...gaps].sort((a, b) => a - b)[Math.floor(gaps.length * 0.9)]}ms max=${Math.max(0, ...gaps)}ms`
  );
  console.log(`gaps<2s ${gaps.filter((g) => g < 2000).length}/${gaps.length}`);
}

console.log("\n== 7. run_terminal_command 行为 ==");
{
  const rts = rows.filter((r) => r.tool_name === "run_terminal_command");
  const cmds = rts.map((r) => parse(r.arguments)?.command ?? "");
  const batched = cmds.filter((c) => /&&|;|\|\|/.test(c)).length;
  const multiLine = cmds.filter((c) => c.includes("\n")).length;
  const lens = cmds.map((c) => c.length);
  console.log(
    `count=${rts.length} containsChain=${batched} (${pct(batched, rts.length)}) multiLine=${multiLine} cmdLen median=${median(lens)} max=${Math.max(0, ...lens)}`
  );
  const firstWords = new Map();
  for (const c of cmds) {
    const m = c.trim().match(/^(?:cd\s+\S+\s*&&\s*)?([^\s;|&]+)/);
    const w = m?.[1] ?? "?";
    firstWords.set(w, (firstWords.get(w) ?? 0) + 1);
  }
  console.log("first token top:");
  for (const [w, n] of [...firstWords]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)) {
    console.log(`  ${w}\t${n}\t${pct(n, rts.length)}`);
  }
  // 同任务内完全相同的命令
  const cmdCount = new Map();
  for (const r of rts) {
    const key = r.task_id + "\u0000" + (parse(r.arguments)?.command ?? "");
    cmdCount.set(key, (cmdCount.get(key) ?? 0) + 1);
  }
  const dupCmdExtra = [...cmdCount.values()]
    .filter((n) => n > 1)
    .reduce((a, n) => a + n - 1, 0);
  console.log(
    `同任务重复命令多余次数: ${dupCmdExtra} / ${rts.length} (${pct(dupCmdExtra, rts.length)})`
  );
}

console.log("\n== 8. read_file 重复路径 ==");
{
  const rfs = rows.filter((r) => r.tool_name === "read_file");
  const pathCount = new Map();
  for (const r of rfs) {
    const p = parse(r.arguments)?.path ?? "?";
    const key = r.task_id + "\u0000" + p;
    pathCount.set(key, (pathCount.get(key) ?? 0) + 1);
  }
  const repeated = [...pathCount.entries()].filter(([, n]) => n > 1);
  const extra = repeated.reduce((a, [, n]) => a + n - 1, 0);
  console.log(
    `read_file=${rfs.length} repeatedPathPairs=${repeated.length} extraReads=${extra} (${pct(extra, rfs.length)})`
  );
  repeated.sort((a, b) => b[1] - a[1]);
  for (const [key, n] of repeated.slice(0, 10)) {
    const [taskId, p] = key.split("\u0000");
    console.log(`  x${n}\t${p}`);
  }
}

console.log("\n== 9. update_plan 频次 ==");
{
  const ups = rows.filter((r) => r.tool_name === "update_plan");
  const perTask = new Map();
  for (const r of ups)
    perTask.set(r.task_id, (perTask.get(r.task_id) ?? 0) + 1);
  console.log(
    `count=${ups.length} tasks=${perTask.size} perTask=${JSON.stringify([...perTask.values()])}`
  );
  // 完全相同的 update_plan 连续调用
  let identical = 0;
  let prev = null;
  for (const r of rows) {
    if (r.tool_name !== "update_plan") {
      prev = null;
      continue;
    }
    if (prev && prev.task_id === r.task_id && prev.arguments === r.arguments)
      identical++;
    prev = r;
  }
  console.log(
    `与上一次 update_plan 参数完全相同: ${identical} (${pct(identical, ups.length)})`
  );
}

console.log("\n== 10. 轮次字段覆盖 ==");
{
  const withRound = q(
    `select count(*) n from tool_calls where tool_round_id is not null`
  )[0].n;
  console.log(`tool_round_id 非空: ${withRound} / ${mainTotal}`);
  const rounds = q(
    `select count(distinct task_id || ':' || tool_round_id) n, count(*) calls from tool_calls where tool_round_id is not null`
  )[0];
  console.log(`已标记轮次: rounds=${rounds.n} calls=${rounds.calls}`);
}
