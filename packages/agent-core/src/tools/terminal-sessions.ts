/**
 * 终端会话五工具（ADR 0033 票05 / 复用与收尾修订）：spawn_terminal /
 * terminal_write / terminal_read / terminal_kill / terminal_list。会话进程
 * 能力经 TerminalSessionManager（宿主级单例，desktop 装配注入）承载，本文件
 * 只做工具语义：所有权过滤（write 限创建者、kill 限创建者或主任务兜底、
 * read/list 覆盖本任务任意会话）、参数组装与中文结果格式化。
 *
 * 审批不在本文件：任务循环（agent-task.ts）按 definition.permission 与
 * commandOfToolInput 统一拦审批门（decideApproval / isRiskyCommand）——
 * spawn 的初始命令与 write 的输入字段名定为 `command`（与
 * run_terminal_command 相同字段），审批卡即可显示命令原文并按同款黑名单
 * 判定风险，不发明新机制。
 */
import type { TerminalSessionManager } from "../terminal/manager";
import type {
  TerminalReadResult,
  TerminalSessionRecord,
} from "../terminal/types";
import {
  expectString,
  optionalNumber,
  optionalString,
  parseToolArgs,
} from "./args";
import { filterEnv, type TerminalShell } from "./terminal";
import { defineTool } from "./define-tool";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./types";

/** spawn_terminal 工具名（策略注入按此名判定工具表是否含终端工具组） */
export const SPAWN_TERMINAL = "spawn_terminal";

export interface TerminalSessionToolsOptions {
  /** 终端会话管理器（宿主级单例，createTerminalSessionManager 产物） */
  manager: TerminalSessionManager;
  /**
   * shell 偏好（spawn 用）：静态值或逐次解析函数。宿主注入与
   * run_terminal_command 同源的 resolver（shell 跟随执行设置）。
   */
  shell?: TerminalShell | (() => TerminalShell);
  /** 宿主完整环境变量；spawn 时按白名单过滤（不透传全部，spec 约定） */
  env?: Record<string, string | undefined>;
}

/** terminal_read 单次返回给模型的输出字符上限（与 browser_read / 终端输出同档） */
const TERMINAL_READ_MAX_CHARS = 30_000;

/** terminal_list includeExited=true 时追加的已退出会话条数上限（回看用） */
const TERMINAL_LIST_EXITED_LIMIT = 10;

/**
 * terminal_read 等待模式（ADR 0042「终端等待模式」）：none 立即返回当前
 * 增量（缺省）；output 有新输出即返回；idle 看到输出后等它安静下来——
 * 从最后一次观察到输出的时刻起算静默窗口，满 READ_IDLE_SILENCE_MS 返回，
 * 等待期间完全没有输出则一直等到超时。会话退出无论模式立即返回。
 */
type TerminalWaitFor = "none" | "output" | "idle";

const TERMINAL_WAIT_MODES: readonly TerminalWaitFor[] = [
  "none",
  "output",
  "idle",
];

/** output 模式缺省等待毫秒数（等第一段新输出的最长预算） */
const DEFAULT_OUTPUT_WAIT_MS = 10_000;
/** output 模式等待毫秒数上限 */
const MAX_OUTPUT_WAIT_MS = 60_000;
/** idle 模式缺省等待毫秒数（完全无输出时等满；有输出则按静默窗口返回） */
const DEFAULT_IDLE_WAIT_MS = 60_000;
/** idle 模式等待毫秒数上限（10 分钟） */
const MAX_IDLE_WAIT_MS = 600_000;
/**
 * idle 模式的静默窗口：最后一次观察到输出后的无输出持续时间。2 秒是启发式
 * 信号（命令结束 ≠ 会话退出），结果文案必须明确「会话仍在运行」。
 */
const READ_IDLE_SILENCE_MS = 2_000;
/**
 * wait 读取的分片粒度：中断响应以分为片单位（abort 后挂着的最后一个分片
 * 最多再推进 250ms 水位），单次长等待不可中断地吞掉整个窗口。
 */
const READ_WAIT_SLICE_MS = 250;

/**
 * 仅供拥有终端会话工具的模型使用：工具描述只讲单工具契约，「何时选用会话
 * 而非一次性命令」的横切边界由本策略段承担（与 PLAN_USAGE_POLICY /
 * SUBAGENT_DELEGATION_POLICY 同构）。条件注入——宿主未注入 manager（工具表
 * 无终端工具组）时不注入，不向模型描述不存在的工具。注入路径：主任务由
 * agent-task 随每轮系统提示注入；子代理由 task/subagent 随
 * SUBAGENT_SYSTEM_PROMPT 静态注入（子代理工具集 = 主任务全量工具剔除
 * spawn_subagent，桌面装配下同样持有终端工具组）。
 */
export const TERMINAL_USAGE_POLICY = [
  "## 终端会话策略",
  "- 终端会话是任务内可复用的工作台：开始一段终端工作先用 terminal_list 查看已有会话，优先 terminal_write 到本任务中由你启动、确认空闲的会话，不要为每条命令新建；仅当需要并发、隔离或现有会话都在忙时才 spawn_terminal；一次性短命令（ls、cat 等拿输出即走）仍直接 run_terminal_command，不背上会话生命周期；",
  "- 一段终端工作（可跨轮、多条命令）尽量共用一个会话；这段工作不再需要交互、也不需要后台存活时，先 terminal_read 确认没有未读输出，再 terminal_kill 收尾（连带结束子进程树）；需跨轮/后台存活的长命令是明确例外；",
  '- 会话输出用 terminal_read 增量读取（已读内容不重复返回），等待模式按任务形态选：短命令（ls、cat 等一次性拿输出）用 run_terminal_command；会自己结束的长命令（构建、测试、e2e）用 spawn_terminal + terminal_read waitFor:"idle" 一次等到静默；交互式程序、watch、常驻服务用 waitFor:"output" 拿首段输出；静默或超时只说明「会话仍在运行」，不代表命令结束，可再次 terminal_read 继续等待；交互应答与追加命令用 terminal_write，未以换行结尾的输入会自动补回车（控制字符原样写入）；退出后的会话仍可 terminal_read 回看最后输出；',
  "- 任务中断不终止会话：中断后命令继续在后台跑，回来用 terminal_read 接着读；",
  "- 归属：terminal_list 标注每个会话的创建者。terminal_write 仅限你启动的会话；terminal_kill 你启动的会话，主任务可兜底清理子代理遗留；用户手开的会话只读，可 terminal_read 协助诊断。",
].join("\n");

function fail(message: string): ToolResult {
  return { output: message, isError: true };
}

/**
 * terminal_write 的提交语义：模型漏掉结尾换行时命令停在提示符行、永不执行
 * （主代理随后 terminal_read 只能读到空增量）。工具层补一次回车——PTY 的
 * Enter 键是 CR（\r），与 desktop 适配器 initialCommand 同口径。
 * 末字符是控制字符（CR/LF 本身、Ctrl+C \u0003、Tab、ESC 等）的输入视为
 * 按键操作，原样写入、不补回车。
 */
function withSubmitKey(data: string): string {
  const last = data.charCodeAt(data.length - 1);
  if (last < 0x20 || last === 0x7f) return data;
  return `${data}\r`;
}

function resolveShell(options: TerminalSessionToolsOptions): TerminalShell {
  const shell =
    typeof options.shell === "function" ? options.shell() : options.shell;
  return shell ?? "git-bash";
}

/** 当前执行者身份：主任务（上下文未设 executorId）归一为 null，子代理为其 id */
function currentExecutorId(context: ToolExecutionContext): string | null {
  return context.executorId ?? null;
}

/** 会话创建者归一：用户手开与旧记录缺省按 null 处理（只影响 agent 会话） */
function sessionExecutorId(record: TerminalSessionRecord): string | null {
  return record.executorId ?? null;
}

/** 创建者相对当前执行者的标签（terminal_list 与 spawn 提醒共用） */
function creatorLabel(
  record: TerminalSessionRecord,
  context: ToolExecutionContext
): string {
  if (record.origin === "user") return "用户手开";
  const creator = sessionExecutorId(record);
  const current = currentExecutorId(context);
  if (creator === current) return "由你启动";
  if (creator === null) return "由主任务启动";
  return current === null ? "由子代理启动" : "由其他子代理启动";
}

/**
 * 任务与来源判定（ADR 0033 关键边界）：write/kill 的对象必须是本任务内
 * agent 来源的会话；用户手开会话对 agent 只读。创建者归属由调用方按动作
 * 追加判定。read 不走本函数（本任务内任意来源/状态可读）。
 */
function requireTaskAgentSession(
  manager: TerminalSessionManager,
  sessionId: string,
  context: ToolExecutionContext
): { record: TerminalSessionRecord } | ToolResult {
  const record = manager.session(sessionId);
  if (record === undefined) {
    return fail(
      `终端会话不存在：${sessionId}。可用会话以工具结果或 terminal_read 返回的标识为准。`
    );
  }
  if (record.taskId !== context.taskId) {
    return fail(
      `终端会话 ${record.name} 不属于当前任务（归属：${record.taskId}），无法操作。`
    );
  }
  if (record.origin !== "agent") {
    return fail(
      `终端会话「${record.name}」由用户手动创建，只读不可操作（写入或终止需由用户在终端面板完成）。`
    );
  }
  return { record };
}

/** write 归属：仅创建者本人（其他代理启动的会话不可写，避免写进正在跑的 shell） */
function requireWritableSession(
  manager: TerminalSessionManager,
  sessionId: string,
  context: ToolExecutionContext
): { record: TerminalSessionRecord } | ToolResult {
  const owned = requireTaskAgentSession(manager, sessionId, context);
  if ("output" in owned) return owned;
  if (sessionExecutorId(owned.record) !== currentExecutorId(context)) {
    return fail(
      `终端会话「${owned.record.name}」不是你启动的会话，无法写入（写入仅限创建者；用户与他人启动的会话只读）。`
    );
  }
  return owned;
}

/**
 * kill 归属：创建者本人，或主任务代理兜底清理子代理遗留（写入风险高于
 * 清理，kill 单独放开主任务监督者权限；子代理之间不能互杀）。
 */
function requireKillableSession(
  manager: TerminalSessionManager,
  sessionId: string,
  context: ToolExecutionContext
): { record: TerminalSessionRecord } | ToolResult {
  const owned = requireTaskAgentSession(manager, sessionId, context);
  if ("output" in owned) return owned;
  const current = currentExecutorId(context);
  if (sessionExecutorId(owned.record) !== current && current !== null) {
    return fail(
      `终端会话「${owned.record.name}」不是你启动的会话，无法终止（子代理只能终止自己的会话；主任务可兜底清理）。`
    );
  }
  return owned;
}

/** 中断短路（与 run_terminal_command 同款）：已 abort 的调用不再启动副作用 */
function abortedBeforeStart(context: ToolExecutionContext): boolean {
  return context.signal?.aborted === true;
}

/**
 * 把 Promise 与中断信号合并：signal 触发（或已触发）时立即得到 "aborted"，
 * 否则等待 promise 正常结果。listener 一次性移除，不残留。
 */
function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T | "aborted"> {
  if (signal === undefined) return promise;
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve("aborted");
      return;
    }
    const onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    });
  });
}

/** 等待结束原因：exited 由会话状态决定，其余说明等待为何返回 */
type ReadWaitSettled = "output" | "silence" | "timeout" | "exited";

/** formatReadOutput 的等待附加信息（none 立即读不携带） */
interface ReadWaitNote {
  settled: ReadWaitSettled;
  /** 实际等待毫秒数：超时文案必须交代等了多久 */
  waitedMs: number;
}

/**
 * 数据段：淘汰/超长警告 + 正文（超长保尾部——增量读取的语义是「追最新
 * 进展」；preview=false 给 captured 快照，不截断）。结果文案与中断文案共用。
 */
function readDataLines(result: TerminalReadResult, preview: boolean): string[] {
  const lines: string[] = [];
  // 水位之前的未读被缓冲上限淘汰：警告前置（数据起点之前有缺失）
  if (result.truncated === true) {
    lines.push("[警告：会话环形缓冲超过上限，本次读取之前的部分输出已被丢弃]");
  }
  let data = result.data;
  if (preview && data.length > TERMINAL_READ_MAX_CHARS) {
    const omitted = data.length - TERMINAL_READ_MAX_CHARS;
    data = data.slice(data.length - TERMINAL_READ_MAX_CHARS);
    lines.push(
      `[输出超长：已省略前 ${omitted} 字符，仅显示最后 ${TERMINAL_READ_MAX_CHARS} 字符]`
    );
    lines.push(data);
  } else if (data.length > 0) {
    lines.push(data);
  }
  return lines;
}

/**
 * read 的截断格式化：超长保尾部（增量读取的语义是「追最新进展」），附中文标记。
 * wait 说明本次等待为何结束：静默/超时结果必须明确「会话仍在运行」——持久
 * shell 的命令结束只回提示符，静默不等于命令结束。
 */
function formatReadOutput(
  result: TerminalReadResult,
  preview = true,
  wait?: ReadWaitNote
): string {
  const lines = readDataLines(result, preview);
  const hasData = result.data.length > 0;
  if (result.status === "exited") {
    lines.push("[会话已退出——以上是退出前的最后输出，缓冲保留可继续读取]");
    lines.push(
      `[退出码：${result.exitCode ?? "未知"}${result.signal === undefined ? "" : `；信号：${result.signal}`}]`
    );
  } else if (wait?.settled === "timeout") {
    const seconds = (wait.waitedMs / 1000).toFixed(1);
    if (!hasData) {
      // 无输出的超时仍以「[暂无新输出」开头：ui 侧 read 锚点
      // （packages/ui/src/lib/terminal-read-view.ts isNoOutputRead）按此前缀
      // 判定空读，改前缀须两处同步并让超时读不再走空读极简呈现
      lines.push(`[暂无新输出——会话仍在运行；已等待 ${seconds} 秒，等待超时]`);
    } else {
      lines.push(
        `[等待超时：累计等待 ${seconds} 秒——会话仍在运行（不代表命令已结束，可再次 terminal_read 继续读取）]`
      );
    }
  } else if (wait?.settled === "silence") {
    lines.push(
      `[输出已静默 ${READ_IDLE_SILENCE_MS / 1000} 秒——会话仍在运行（静默不代表命令结束，可再次 terminal_read 继续等待）]`
    );
  } else if (!hasData) {
    // 空读标记文案是跨包契约：ui 侧 read 锚点（packages/ui/src/lib/
    // terminal-read-view.ts isNoOutputRead）按前缀「[暂无新输出」判定空读
    // 并在锚点行展开态做极简呈现——改措辞须保留前缀，否则空读静默变
    // 「+N 字符」增量行
    lines.push(
      '[暂无新输出——会话运行中，可用 waitFor:"output" 等待新输出，或 wait=true 等输出安静]'
    );
  }
  return lines.join("\n");
}

/**
 * 中断格式化（ADR 0042「中断语义」）：已读输出在前、中断标记在后；无输出
 * 时只回明确的中断提示（不产生空结果）。会话已退出时按已退出口径说明，
 * 不能说「会话仍在运行」——中断恰好发生在会话退出后的读取上。
 */
function formatInterruptedRead(
  result: TerminalReadResult,
  preview: boolean
): string {
  const lines = readDataLines(result, preview);
  if (result.status === "exited") {
    lines.push("[会话已退出——本次读取因中断提前结束；以上是退出前的输出]");
    lines.push(
      `[退出码：${result.exitCode ?? "未知"}${result.signal === undefined ? "" : `；信号：${result.signal}`}]`
    );
    return lines.join("\n");
  }
  if (result.data.length === 0) {
    lines.push("已被用户中断，读取未完成；会话仍在运行。");
  } else {
    lines.push(
      "[已被用户中断，读取未完成——会话仍在运行；以上是中断前已读到的输出]"
    );
  }
  return lines.join("\n");
}

/** captured 快照（读取结果与中断结果共用截断口径） */
function capturedOf(
  outcome: TerminalReadResult,
  output: string
): NonNullable<ToolResult["captured"]> {
  return {
    output,
    completeness: outcome.truncated ? "source-limited" : "complete",
    ...(outcome.truncated
      ? {
          sourceNote:
            "本次增量之前的未读输出已被会话环形缓冲覆盖，无法从此快照恢复；快照只保留本次实际可用增量。",
        }
      : {}),
  };
}

/**
 * 中断结果：isError 保持 true（中断不是成功）；中断前已读输出同时进入
 * output 与 captured 快照（快照可回看，不只错误文案）。
 */
function interruptedResult(
  partial: TerminalReadResult | undefined
): ToolResult {
  const result: TerminalReadResult = partial ?? {
    data: "",
    status: "running",
  };
  return {
    output: formatInterruptedRead(result, true),
    isError: true,
    captured: capturedOf(result, formatInterruptedRead(result, false)),
  };
}

/** terminal_list 单行：稳定标识 + 展示信息 + 复用/收尾判断依据 */
function formatSessionLine(
  manager: TerminalSessionManager,
  record: TerminalSessionRecord,
  context: ToolExecutionContext
): string {
  const parts = [
    `sessionId=${record.sessionId}`,
    `名称「${record.name}」`,
    ...(record.title === undefined ? [] : [`标题「${record.title}」`]),
    `shell=${record.shell}`,
    `状态=${record.status === "running" ? "运行中" : "已退出"}`,
    `创建者=${creatorLabel(record, context)}`,
    `创建时间=${record.createdAt}`,
    `最近输出=${record.lastOutputAt ?? "无"}`,
    `未读输出=${manager.hasUnreadOutput(record.sessionId) ? "有" : "无"}`,
    ...(record.status === "exited" && record.exitCode !== undefined
      ? [`退出码=${record.exitCode}`]
      : []),
  ];
  return `- ${parts.join("；")}`;
}

/** 紧凑引用（spawn 提醒 / 上限拒绝清单）：id（名称，创建者） */
function formatSessionRef(
  record: TerminalSessionRecord,
  context: ToolExecutionContext
): string {
  return `${record.sessionId}（${record.name}，${creatorLabel(record, context)}）`;
}

/** waitFor 解析：显式 waitFor 优先于 wait；wait=true 是 idle 的兼容别名 */
function resolveWaitFor(args: Record<string, unknown>): TerminalWaitFor {
  const explicit = optionalString(args, "waitFor");
  if (explicit !== undefined) {
    if (!(TERMINAL_WAIT_MODES as readonly string[]).includes(explicit)) {
      throw new Error(
        `参数 waitFor 只能是 ${TERMINAL_WAIT_MODES.join(" / ")}，收到：${explicit}`
      );
    }
    return explicit as TerminalWaitFor;
  }
  return args["wait"] === true ? "idle" : "none";
}

/** 等待预算：output 缺省 10 秒 / 上限 60 秒；idle 缺省 60 秒 / 上限 10 分钟 */
function waitBudgetOf(
  mode: Exclude<TerminalWaitFor, "none">,
  requestedMs: number | undefined
): number {
  if (mode === "output") {
    return Math.min(requestedMs ?? DEFAULT_OUTPUT_WAIT_MS, MAX_OUTPUT_WAIT_MS);
  }
  return Math.min(requestedMs ?? DEFAULT_IDLE_WAIT_MS, MAX_IDLE_WAIT_MS);
}

/**
 * 等待模式读取（ADR 0042）：按 READ_WAIT_SLICE_MS 分片轮询管理器 read，
 * 分片让中断在 250ms 内生效。
 *
 * - output：任一分片出现新输出即返回；
 * - idle：本轮等待观察到过输出后，从最后一次输出的时刻起算静默窗口，静默
 *   满 READ_IDLE_SILENCE_MS 返回；等待期间完全没有输出则一直等到总预算
 *   （totalMs，按墙钟 deadline 计）耗尽；
 * - 会话真正退出（status=exited）无论模式立即返回；
 * - 分片因输出提前返回不会缩短总等待时长：预算始终按墙钟 deadline 计算。
 *
 * 管理器每次 read 都推进水位，跨分片的增量由本函数拼接（result.data /
 * partial.data）。中断时先收回在飞分片再返回 partial：abort 只让
 * raceWithAbort 放弃等待，不取消管理器 read——它仍会在数据到达/分片到点
 * 时推进水位，不等它 settle 就会把该分片已消费的输出永久丢掉（中断响应
 * 因此最多多一个分片 READ_WAIT_SLICE_MS 的延迟）。
 */
async function readWithWait(
  manager: TerminalSessionManager,
  sessionId: string,
  mode: Exclude<TerminalWaitFor, "none">,
  totalMs: number,
  signal: AbortSignal | undefined
): Promise<
  | { kind: "missing" }
  | {
      kind: "settled";
      result: TerminalReadResult;
      waitedMs: number;
      settled: ReadWaitSettled;
    }
  | { kind: "aborted"; waitedMs: number; partial: TerminalReadResult }
> {
  const startedAt = Date.now();
  const deadline = startedAt + totalMs;
  let data = "";
  let truncated = false;
  let last: TerminalReadResult | undefined;
  let lastOutputAt: number | undefined;
  const accumulated = (): TerminalReadResult => ({
    data,
    status: last?.status ?? "running",
    ...(last?.exitCode === undefined ? {} : { exitCode: last.exitCode }),
    ...(last?.signal === undefined ? {} : { signal: last.signal }),
    ...(truncated ? { truncated: true } : {}),
  });
  while (true) {
    // 已中断：不再启动新分片（上一个分片若在飞，已在下方收回）
    if (signal?.aborted === true) {
      return {
        kind: "aborted",
        waitedMs: Date.now() - startedAt,
        partial: accumulated(),
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        kind: "settled",
        result: accumulated(),
        waitedMs: Date.now() - startedAt,
        settled: "timeout",
      };
    }
    const slice = Math.min(READ_WAIT_SLICE_MS, remaining);
    const inFlight = manager.read(sessionId, { waitMs: slice });
    const outcome = await raceWithAbort(inFlight, signal);
    if (outcome === "aborted") {
      // 收回在飞分片：管理器 read 不会被 abort 取消，它可能已取走增量并
      // 推进了水位——必须等它 settle 并并入 partial，否则数据永久丢失
      // （后续读取从推进后的水位继续，拿不到这一段）。
      const recovered = await inFlight;
      if (recovered !== undefined) {
        last = recovered;
        if (recovered.data.length > 0) data += recovered.data;
        if (recovered.truncated === true) truncated = true;
      }
      return {
        kind: "aborted",
        waitedMs: Date.now() - startedAt,
        partial: accumulated(),
      };
    }
    if (outcome === undefined) return { kind: "missing" };
    last = outcome;
    if (outcome.data.length > 0) {
      data += outcome.data;
      lastOutputAt = Date.now();
    }
    if (outcome.truncated === true) truncated = true;
    if (outcome.status !== "running") {
      return {
        kind: "settled",
        result: accumulated(),
        waitedMs: Date.now() - startedAt,
        settled: "exited",
      };
    }
    if (mode === "output") {
      if (outcome.data.length > 0) {
        return {
          kind: "settled",
          result: accumulated(),
          waitedMs: Date.now() - startedAt,
          settled: "output",
        };
      }
    } else if (
      outcome.data.length === 0 &&
      lastOutputAt !== undefined &&
      Date.now() - lastOutputAt >= READ_IDLE_SILENCE_MS
    ) {
      return {
        kind: "settled",
        result: accumulated(),
        waitedMs: Date.now() - startedAt,
        settled: "silence",
      };
    }
  }
}

/** 读取结果 → 工具结果（output 与 captured 快照共用同一文案与截断口径） */
function readResultOf(
  outcome: TerminalReadResult,
  wait?: ReadWaitNote
): ToolResult {
  return {
    output: formatReadOutput(outcome, true, wait),
    isError: false,
    captured: capturedOf(outcome, formatReadOutput(outcome, false, wait)),
  };
}

/** 五件终端会话工具（createBuiltinTools 在注入管理器时追加进工具表） */
export function createTerminalSessionTools(
  options: TerminalSessionToolsOptions
): ToolDefinition[] {
  const { manager } = options;

  const spawnTerminal = defineTool({
    resultSnapshot: true,
    name: SPAWN_TERMINAL,
    description:
      `启动一个持久终端会话（真 TTY：颜色、光标、交互式程序全保真），可选立即执行一条初始命令。` +
      `立即返回会话标识，不等待命令完成——适合长时间运行的命令（构建、测试、watch、数据迁移）或需要中途交互应答的场景。` +
      `初始命令若会自己结束，可随后用 terminal_read waitFor:"idle" 等它安静下来。` +
      `会话在任务右栏终端面板可见，任务中断也不会被连带终止。` +
      `会话起始目录为任务工作区，shell 类型跟随应用执行设置。` +
      `输出用 terminal_read 增量读取，交互应答用 terminal_write，收尾用 terminal_kill。` +
      `同一任务优先复用已有会话（先 terminal_list 查看）：只有需要并发、隔离或现有会话都在忙时才新开。` +
      `一次性执行拿输出的短命令（ls、cat 等）请用 run_terminal_command，不必背上会话生命周期。`,
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description:
            "可选的初始命令：会话启动后立即执行（如同手动键入）。缺省只启动空闲 shell。",
        },
      },
      required: [],
      additionalProperties: false,
    },
    permission: "command",
    async execute(rawArgs, context) {
      if (abortedBeforeStart(context)) {
        return fail("已被用户中断，未执行");
      }
      const args = parseToolArgs(rawArgs);
      const initialCommand = optionalString(args, "command");
      const outcome = manager.spawn({
        taskId: context.taskId,
        shell: resolveShell(options),
        origin: "agent",
        executorId: context.executorId ?? null,
        cwd: context.workspacePath,
        env: filterEnv(options.env ?? {}),
        ...(initialCommand === undefined ? {} : { initialCommand }),
      });
      if (!outcome.ok) {
        // 超上限是模型最需要「可清理对象」的时刻：附上全部运行中会话
        if (outcome.code === "capacity") {
          const running = manager
            .sessionsFor(context.taskId)
            .filter((item) => item.status === "running");
          const details =
            running.length === 0
              ? ""
              : `当前运行中会话：${running
                  .map((item) => formatSessionRef(item, context))
                  .join("、")}。`;
          return fail(`${outcome.reason}${details}`);
        }
        return fail(outcome.reason);
      }
      const record = manager.session(outcome.sessionId);
      const label = record?.name ?? outcome.sessionId;
      // 新建发生点提醒复用/收尾（排除刚启动的这个会话）
      const others = manager
        .sessionsFor(context.taskId)
        .filter(
          (item) =>
            item.status === "running" && item.sessionId !== outcome.sessionId
        );
      const nudge =
        others.length === 0
          ? ""
          : `\n本任务另有 ${others.length} 个运行中会话：${others
              .map((item) => formatSessionRef(item, context))
              .join(
                "、"
              )}。若非并发需要，建议复用已有会话并收尾多余的自启会话。`;
      return {
        output:
          `终端会话已启动：sessionId=${outcome.sessionId}，名称「${label}」。` +
          (initialCommand === undefined
            ? "会话空闲中，可用 terminal_write 发送命令。"
            : "初始命令已提交，输出用 terminal_read 查看。") +
          "后续调用请携带本 sessionId。" +
          nudge,
        isError: false,
      };
    },
  });

  const terminalWrite = defineTool({
    resultSnapshot: true,
    name: "terminal_write",
    description:
      `向你自己启动的终端会话写入输入：交互应答（y/n 确认）、追加命令、Ctrl+C（\\u0003）等控制字符。` +
      `写入默认按回车提交：未以 CR/LF 结尾的输入自动补一次回车（Enter 键），命令与交互应答无需自行加换行；` +
      `控制字符（如 Ctrl+C）原样写入，不追加回车。` +
      `用户手开与其他代理启动的会话只读不可写。每次写入按当前审批模式逐次审批（等同于执行一条命令）。`,
    parameters: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "目标会话标识（spawn_terminal 返回）",
        },
        command: {
          type: "string",
          description:
            "要写入的输入文本（命令、按键应答等；未以换行结尾会自动补回车提交）",
        },
      },
      required: ["sessionId", "command"],
      additionalProperties: false,
    },
    permission: "command",
    async execute(rawArgs, context) {
      if (abortedBeforeStart(context)) {
        return fail("已被用户中断，未执行");
      }
      const args = parseToolArgs(rawArgs);
      const sessionId = expectString(args, "sessionId");
      const command = expectString(args, "command");
      const owned = requireWritableSession(manager, sessionId, context);
      if ("output" in owned) return owned;
      const outcome = manager.write(sessionId, withSubmitKey(command));
      if (!outcome.ok) {
        return fail(outcome.reason);
      }
      return {
        output: `已写入会话「${owned.record.name}」。输出用 terminal_read 查看。`,
        isError: false,
      };
    },
  });

  const terminalRead = defineTool({
    resultSnapshot: true,
    name: "terminal_read",
    description:
      `读取终端会话自上次读取以来的新增输出（增量水位，不重复返回已读内容）。` +
      `等待模式由 waitFor 指定：none 立即返回当前增量（缺省）；output 有新输出即返回，适合交互式程序、watch、流式观察；` +
      `idle 看到输出后静默 ${READ_IDLE_SILENCE_MS / 1000} 秒返回，等待期间完全没有输出则等到超时，会话退出立即返回，适合会自己结束的长命令（构建、测试、e2e）。` +
      `wait=true 是 idle 的兼容别名，推荐显式 waitFor。` +
      `超时口径按模式分列：output 缺省 ${DEFAULT_OUTPUT_WAIT_MS / 1000} 秒、上限 ${MAX_OUTPUT_WAIT_MS / 1000} 秒；idle 缺省 ${DEFAULT_IDLE_WAIT_MS / 1000} 秒、上限 ${MAX_IDLE_WAIT_MS / 1000} 秒。` +
      `可读取当前任务内的任意会话：包括你自己启动的、用户手开的（帮用户诊断终端问题）、已退出的（缓冲保留，可回看崩溃前的输出）。`,
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "目标会话标识" },
        wait: {
          type: "boolean",
          description:
            '兼容开关（缺省 false）：true 等同 waitFor:"idle"；推荐改用显式 waitFor',
        },
        waitFor: {
          type: "string",
          enum: ["none", "output", "idle"],
          description:
            `等待模式：none 立即返回当前增量（缺省）；output 有新输出即返回（交互式程序、watch、流式观察）；idle 看到输出后静默 ${READ_IDLE_SILENCE_MS / 1000} 秒返回、等待期间完全没有输出则等到超时（会自己结束的长命令：构建、测试、e2e）；会话退出时任何模式都立即返回（wait=true 等同 idle，显式 waitFor 优先于 wait）`,
        },
        timeoutMs: {
          type: "integer",
          description: `等待上限毫秒数（仅 output / idle 生效）：output 缺省 ${DEFAULT_OUTPUT_WAIT_MS}、上限 ${MAX_OUTPUT_WAIT_MS}；idle 缺省 ${DEFAULT_IDLE_WAIT_MS}、上限 ${MAX_IDLE_WAIT_MS}`,
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    permission: "readonly",
    async execute(rawArgs, context) {
      const args = parseToolArgs(rawArgs);
      const sessionId = expectString(args, "sessionId");
      const waitFor = resolveWaitFor(args);
      const requestedTimeout = optionalNumber(args, "timeoutMs");
      const record = manager.session(sessionId);
      if (record === undefined) {
        return fail(`终端会话不存在：${sessionId}。`);
      }
      if (record.taskId !== context.taskId) {
        return fail(
          `终端会话 ${record.name} 不属于当前任务（归属：${record.taskId}），无法读取。`
        );
      }
      // none 忽略 timeoutMs；显式 timeoutMs=0 等同不等待，走立即读
      const waitMs =
        waitFor === "none" ? 0 : waitBudgetOf(waitFor, requestedTimeout);
      if (waitFor === "none" || waitMs === 0) {
        const inFlight = manager.read(sessionId);
        const outcome = await raceWithAbort(inFlight, context.signal);
        if (outcome === "aborted") {
          // 中断即返但保住在飞读取的输出：raceWithAbort 不取消管理器 read，
          // 它可能已取走增量并推进水位——不收回就会永久丢失。
          return interruptedResult(await inFlight);
        }
        if (outcome === undefined) {
          return fail(`终端会话不存在：${sessionId}。`);
        }
        return readResultOf(outcome);
      }
      const waited = await readWithWait(
        manager,
        sessionId,
        waitFor,
        waitMs,
        context.signal
      );
      if (waited.kind === "aborted") {
        // 中断即返：会话留存（ADR 0033），中断前已读输出随结果返回
        return interruptedResult(waited.partial);
      }
      if (waited.kind === "missing") {
        return fail(`终端会话不存在：${sessionId}。`);
      }
      return readResultOf(waited.result, {
        settled: waited.settled,
        waitedMs: waited.waitedMs,
      });
    },
  });

  const terminalKill = defineTool({
    resultSnapshot: true,
    name: "terminal_kill",
    description:
      `终止你自己启动的终端会话（主任务代理也可兜底清理子代理遗留的会话）：发送终止信号并连带终止子进程树（后台跑的构建/测试也会被一并结束）。` +
      `用户手开与其他子代理启动的会话不可终止。终止后该会话的最后输出保留为快照，可用 terminal_read 回看。` +
      `重复终止已退出的会话会得到明确提示（非幂等成功）。`,
    parameters: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "目标会话标识（spawn_terminal 返回）",
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    permission: "write",
    async execute(rawArgs, context) {
      if (abortedBeforeStart(context)) {
        return fail("已被用户中断，未执行");
      }
      const args = parseToolArgs(rawArgs);
      const sessionId = expectString(args, "sessionId");
      const owned = requireKillableSession(manager, sessionId, context);
      if ("output" in owned) return owned;
      const outcome = manager.kill(sessionId);
      if (!outcome.ok) {
        return fail(outcome.reason);
      }
      return {
        output: `已发送终止信号：会话「${owned.record.name}」（${sessionId}）正在退出。退出后可用 terminal_read 回看最后输出。`,
        isError: false,
      };
    },
  });

  const terminalList = defineTool({
    resultSnapshot: true,
    name: "terminal_list",
    description:
      `列出本任务内的终端会话：默认只列运行中会话，includeExited=true 时追加最近 ${TERMINAL_LIST_EXITED_LIMIT} 条已退出会话（回看用，不参与复用）。` +
      `每行包含 sessionId、名称、标题、shell、状态、创建者、创建时间、最近输出时间与未读标记。` +
      `开始一段终端工作前先用本工具查看已有会话，优先 terminal_write 复用自己启动且确认空闲的会话；收尾前也可用它检查是否有遗留的运行中会话。`,
    parameters: {
      type: "object",
      properties: {
        includeExited: {
          type: "boolean",
          description: `是否追加最近 ${TERMINAL_LIST_EXITED_LIMIT} 条已退出会话（缺省 false）`,
        },
      },
      required: [],
      additionalProperties: false,
    },
    permission: "readonly",
    async execute(rawArgs, context) {
      const args = parseToolArgs(rawArgs);
      const includeExited = args["includeExited"] === true;
      const records = manager.sessionsFor(context.taskId);
      const running = records.filter((record) => record.status === "running");
      const exited = includeExited
        ? records
            .filter((record) => record.status === "exited")
            .sort((left, right) =>
              (right.exitedAt ?? "").localeCompare(left.exitedAt ?? "")
            )
            .slice(0, TERMINAL_LIST_EXITED_LIMIT)
        : [];
      if (running.length === 0 && exited.length === 0) {
        return { output: "本任务暂无终端会话。", isError: false };
      }
      const exitedNote = includeExited
        ? `；已退出 ${exited.length} 个${
            exited.length === 0
              ? ""
              : `（最近 ${TERMINAL_LIST_EXITED_LIMIT} 条）`
          }`
        : "";
      const lines = [
        `本任务终端会话：运行中 ${running.length} 个${exitedNote}。`,
      ];
      for (const record of [...running, ...exited]) {
        lines.push(formatSessionLine(manager, record, context));
      }
      if (running.length > 0) {
        lines.push(
          "提示：复用前先确认会话空闲（必要时 terminal_read 看提示符）；不再需要的自启会话用 terminal_kill 收尾。"
        );
      }
      return { output: lines.join("\n"), isError: false };
    },
  });

  return [
    spawnTerminal,
    terminalWrite,
    terminalRead,
    terminalKill,
    terminalList,
  ];
}
