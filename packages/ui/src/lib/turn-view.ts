import { PLAN_TOOL_NAME } from "./plan-view";
import { isTerminalSubagentState } from "./subagent-status";
import type {
  MessageSegment,
  ThinkingSegment,
  ToolCallSegment,
  UserSegment,
} from "./task-view";
import {
  TERMINAL_READ_TOOL,
  terminalReadSessionId,
} from "./terminal-read-view";

/**
 * 轮次聚合（ADR 0011 呈现分层第三层、ADR 0015 逐段呈现，GLOSSARY「轮次」「过程段」）。
 *
 * 渲染三层中的后两层在此纯函数完成：按 turnId 把时序消息段序列聚成轮，
 * 轮内段保持事件原序平铺（过程段逐段自带工时：活动段默认展开、完成后
 * 自动收起——开合默认值由各段卡片组件推导，用户手动开合是渲染层内存态，
 * 不进数据层，见 collapse-memory）。
 */

/** 轮次呈现视图：分组结果（轮内段保持事件原序，呈现层不再重排） */
export interface TurnView {
  /** 轮次标签（分组 key） */
  turnId: string;
  /** 轮内用户消息段（轮次起点，始终显示；兜底轮为 null） */
  user: UserSegment | null;
  /** 轮内全部非用户消息段（时序原序：过程段、穿透段、最终正文） */
  segments: MessageSegment[];
  /** 轮仍在运行（流态正文/思考、运行中工具卡或子代理任一成立） */
  running: boolean;
  /** 轮内最后一段正文（最终正文）的段 id：操作栏只挂这一段，其余正文段是过程段 */
  finalAssistantId: string | null;
}

/** 段处于流态或运行中（轮次"运行中"判据；流式过程实时可见） */
function isSegmentRunning(segment: MessageSegment): boolean {
  if (segment.kind === "assistant" || segment.kind === "thinking")
    return segment.streaming === true;
  if (segment.kind === "tool-call") return segment.running === true;
  if (segment.kind === "subagent")
    return !isTerminalSubagentState(segment.state);
  return false;
}

/**
 * 时序消息段序列 → 轮次视图列表。
 * 分组按 turnId 连续聚簇（段序即事件序，轮内段天然相邻）；
 * 用户消息段是轮次起点但不是轮内成员（始终单独呈现）。
 *
 * lastTurnRunning：宿主执行态（任务 activity.running）。段级运行标记在
 * 工具回填后、下一段事件前的间隙会全部静止，宿主态补上这个缺口——
 * 最后一轮在宿主仍执行期间保持运行态，操作栏不提前出现。
 */
export function groupTurns(
  segments: MessageSegment[],
  options: { lastTurnRunning?: boolean } = {}
): TurnView[] {
  const clusters: MessageSegment[][] = [];
  for (const segment of segments) {
    const last = clusters[clusters.length - 1];
    if (last !== undefined && last[0]?.turnId === segment.turnId) {
      last.push(segment);
    } else {
      clusters.push([segment]);
    }
  }
  return clusters.map((cluster, index) => {
    const user = cluster.find((segment) => segment.kind === "user") ?? null;
    // 最终正文 = 轮内最后一段正文（操作栏锚点；无正文轮为 null）
    let finalAssistantId: string | null = null;
    for (const segment of cluster) {
      if (segment.kind === "assistant") finalAssistantId = segment.id;
    }
    const running =
      cluster.some(isSegmentRunning) ||
      (options.lastTurnRunning === true && index === clusters.length - 1);
    return {
      turnId: cluster[0]?.turnId ?? "",
      user,
      segments: cluster.filter((segment) => segment.kind !== "user"),
      running,
      finalAssistantId,
    };
  });
}

/**
 * 共享时长文案（各段卡耗时与底部运行行工时同源）：满分钟统一
 * 「N 分 [M 秒]」（秒四舍五入）；60 秒内的秒位呈现按 tenths 切换——
 * true 保留一位小数（工具卡耗时），false 四舍五入整数（运行行工时）。
 */
export function formatDurationCn(durationMs: number, tenths = false): string {
  if (tenths && durationMs < 60_000) {
    return `${(durationMs / 1000).toFixed(1)} 秒`;
  }
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`;
}

/** 底部「运行中」运行行的工时文案（秒四舍五入；满分钟分解为分+秒） */
export function formatWorkDuration(durationMs: number): string {
  return formatDurationCn(durationMs);
}

/**
 * 连续同类工具统计分组的序列条目。
 *
 * 旧同类组（`kind: "group"`，旧数据 / 无轮次 id）与工具轮组
 * （`kind: "round-group"`，ADR 0041）是两种判别形态：轮组不携带工具名、
 * 失败标记等旧组字段，组头只由 `toolRound` 身份驱动。
 */
export type ToolSequenceItem =
  | { kind: "single"; segment: ToolCallSegment }
  | {
      kind: "group";
      toolName: string;
      segments: ToolCallSegment[];
      /** 组内含失败卡（组头提示，失败详情展开原卡可查） */
      hasError: boolean;
    }
  | {
      /**
       * 按工具轮次成组（ADR 0041）：组头「第 N 轮工具调用 · M 个调用」。
       * 同一轮次被失败卡/锚点/计划/子代理等切出的单卡片段也是轮组
       * （M=1），轮次总调用数为 1 时仍是单卡、不套组头。
       */
      kind: "round-group";
      /** 工具轮次身份：id + 在所属呈现轮次内的序号（1 起） */
      toolRound: { id: string; number: number };
      segments: ToolCallSegment[];
    }
  /** 非工具段（思考/中间正文/子代理/交互/错误/状态）：原样透传，保持时序不丢段 */
  | { kind: "passthrough"; segment: MessageSegment }
  /**
   * terminal_read 轮内锚点（ADR 0033「消息流 read 锚点」）：一轮内对同一
   * 会话的历次读取（含跨思考段）归并一项，calls 保持时序原序、锚点位置 =
   * 首个 read 的时序位置；历次详情展开锚点行可见（数据层段不变，仅呈现收敛）
   */
  | TerminalReadItem
  /**
   * 思考聚合锚点（ADR 0041 二期票 05）：同一呈现轮次内 ≥2 张已完成
   * 思考卡收成一项，位置 = 首张已完成思考卡；segments 保持时序原序，
   * 展开后逐张渲染原思考卡。流式中的思考卡不参与聚合（保持原卡实时显示）。
   */
  | {
      kind: "thinking-fold";
      /** 呈现轮次 id（开合记忆键 / 键盘可达锚点所属轮） */
      turnId: string;
      segments: ThinkingSegment[];
      /** 各段 endedAt - at 之和；缺打点的段不计入，全部缺失为 null（不显示用时） */
      durationMs: number | null;
    };

/**
 * terminal_read 轮内锚点视图项：sessionId 聚合键 + 历次调用段（时序原序，
 * 单一事实源——计数、最新增量、历次列表均由 calls 现场派生）
 */
export interface TerminalReadItem {
  kind: "terminal-read";
  sessionId: string;
  calls: ToolCallSegment[];
}

/**
 * 段携带的工具轮次 id（工具卡与子代理段；空串按缺失处理，ADR 0041）：
 * spawn_subagent 不产生工具卡，轮次 id 落在子代理段上，编号扫描同样认它。
 */
function segmentToolRoundId(segment: MessageSegment): string | undefined {
  if (segment.kind !== "tool-call" && segment.kind !== "subagent")
    return undefined;
  return segment.toolRoundId === undefined || segment.toolRoundId === ""
    ? undefined
    : segment.toolRoundId;
}

/**
 * 工具卡是否缺省轮次 id（旧数据）：缺省卡继续走「连续同类相邻」分组，
 * 有 id 卡留给 groupToolRounds。
 */
function missingToolRoundId(segment: ToolCallSegment): boolean {
  return segmentToolRoundId(segment) === undefined;
}

/**
 * 轮内段序列 → 连续同类工具统计分组（spec 用户故事 29：「Read × 5」）。
 * 只有相邻、同名且已完成的工具卡合并为组（组头计数，展开仍由原卡片渲染）；
 * 运行中的工具卡实时可见，不进组；非工具段原样透传并打断连续性。
 * 工作计划（update_plan，ADR 0016）排除出分组：相邻两次计划更新各有独立
 * 标记行语义，折成「update_plan × 2」组头会吞掉单次更新摘要。
 * 带工具轮次 id 的卡（ADR 0041 新数据）也不参与同类合并：先保持单卡，
 * 由后续 groupToolRounds 按轮成组；空 id 卡与有 id 卡互为组边界。
 */
export function groupConsecutiveTools(
  segments: MessageSegment[]
): ToolSequenceItem[] {
  const items: ToolSequenceItem[] = [];
  let pending: ToolCallSegment[] = [];

  const flush = () => {
    if (pending.length === 0) return;
    if (pending.length === 1) {
      const [segment] = pending;
      if (segment !== undefined) items.push({ kind: "single", segment });
    } else {
      const [first] = pending;
      if (first !== undefined) {
        items.push({
          kind: "group",
          toolName: first.toolName,
          segments: pending,
          hasError: pending.some((segment) => segment.isError),
        });
      }
    }
    pending = [];
  };

  for (const segment of segments) {
    if (
      segment.kind === "tool-call" &&
      segment.running !== true &&
      segment.toolName !== PLAN_TOOL_NAME &&
      missingToolRoundId(segment)
    ) {
      // 同名相邻的已完成工具卡累计成组；异名先结算前一组
      if (pending[0]?.toolName === segment.toolName) {
        pending.push(segment);
      } else {
        flush();
        pending.push(segment);
      }
      continue;
    }
    flush();
    if (segment.kind === "tool-call") {
      // 运行中或计划更新（各自保持单卡/单行实时可见）：不参与分组
      items.push({ kind: "single", segment });
    } else {
      items.push({ kind: "passthrough", segment });
    }
  }
  flush();
  return items;
}

/**
 * terminal_read 轮内锚点聚合（ADR 0033「消息流 read 锚点」）：分组序列里
 * 同一会话的全部读取调用（single 与 group 形态均展开、跨 passthrough 归并）
 * 收敛为一个 terminal-read 锚点项，位置 = 首个 read 的时序位置；其余段
 * 原样透传保持时序。参数畸形（sessionId 解析失败）的 read 调用退回原卡，
 * 呈现不丢段。无 read 调用时原样返回。
 */
export function foldTerminalReads(
  items: ToolSequenceItem[]
): ToolSequenceItem[] {
  // 第一遍：按会话收集历次调用（时序原序）；无任何 read 时免第二遍
  const callsBySession = new Map<string, ToolCallSegment[]>();
  const collect = (call: ToolCallSegment): void => {
    const sessionId = terminalReadSessionId(call);
    if (sessionId === undefined) return;
    const list = callsBySession.get(sessionId);
    if (list === undefined) callsBySession.set(sessionId, [call]);
    else list.push(call);
  };
  for (const item of items) {
    if (
      item.kind === "single" &&
      item.segment.toolName === TERMINAL_READ_TOOL
    ) {
      collect(item.segment);
    } else if (item.kind === "group" && item.toolName === TERMINAL_READ_TOOL) {
      for (const segment of item.segments) collect(segment);
    }
  }
  if (callsBySession.size === 0) return items;

  // 第二遍：read 段所在项的位置放锚点（item 内逐段判定——group 项可能含
  // 多个会话的调用，各会话锚点按段序依次落位）；已锚定会话的后续项移除；
  // 参数畸形的段退回原卡呈现（段序保真：畸形卡与锚点按原时序穿插）
  const anchored = new Set<string>();
  const output: ToolSequenceItem[] = [];
  for (const item of items) {
    const readCalls: ToolCallSegment[] =
      item.kind === "single" && item.segment.toolName === TERMINAL_READ_TOOL
        ? [item.segment]
        : item.kind === "group" && item.toolName === TERMINAL_READ_TOOL
          ? item.segments
          : [];
    if (readCalls.length === 0) {
      output.push(item);
      continue;
    }
    for (const call of readCalls) {
      const sessionId = terminalReadSessionId(call);
      if (sessionId === undefined) {
        output.push({ kind: "single", segment: call });
        continue;
      }
      if (anchored.has(sessionId)) continue;
      anchored.add(sessionId);
      const calls = callsBySession.get(sessionId) ?? [];
      if (calls.length > 0) {
        output.push({ kind: "terminal-read", sessionId, calls });
      }
    }
  }
  return output;
}

/**
 * 轮内原始段中的工具轮次序号：按带轮次 id 的段（工具卡或子代理段）首次
 * 出现顺序，从 1 起。只含 spawn_subagent 的轮次也占号（ADR 0041 修复）：
 * 否则后续组头序号偏小、实时与恢复视图不一致。
 */
function toolRoundNumbers(segments: MessageSegment[]): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const segment of segments) {
    const roundId = segmentToolRoundId(segment);
    if (roundId === undefined) continue;
    if (!numbers.has(roundId)) numbers.set(roundId, numbers.size + 1);
  }
  return numbers;
}

/** 轮内仍存在运行中工具卡的轮次 id（运行态按整轮判断，不逐卡贪心成组） */
function runningToolRounds(segments: MessageSegment[]): Set<string> {
  const running = new Set<string>();
  for (const segment of segments) {
    if (segment.kind !== "tool-call" || segment.running !== true) continue;
    const roundId = segmentToolRoundId(segment);
    if (roundId !== undefined) running.add(roundId);
  }
  return running;
}

/**
 * 轮内参与按轮分组的工具调用数（按轮次 id 计，含失败卡）：
 * update_plan 与 terminal_read 是独立行/锚点，不算作可成组调用；
 * 用来区分「单调用轮」与「多调用轮被失败切出的单卡片段」。
 */
function roundCallCounts(segments: MessageSegment[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const segment of segments) {
    if (segment.kind !== "tool-call") continue;
    if (
      segment.toolName === PLAN_TOOL_NAME ||
      segment.toolName === TERMINAL_READ_TOOL
    )
      continue;
    const roundId = segmentToolRoundId(segment);
    if (roundId === undefined) continue;
    counts.set(roundId, (counts.get(roundId) ?? 0) + 1);
  }
  return counts;
}

/** 卡是否可进入按轮组（边界判定点：失败/计划/read 锚点/运行态/旧数据） */
function isRoundGroupable(
  segment: ToolCallSegment,
  runningRounds: Set<string>
): boolean {
  if (segment.running === true || segment.isError) return false;
  if (
    segment.toolName === PLAN_TOOL_NAME ||
    segment.toolName === TERMINAL_READ_TOOL
  )
    return false;
  const roundId = segmentToolRoundId(segment);
  if (roundId === undefined) return false;
  return !runningRounds.has(roundId);
}

/**
 * 按工具轮次成组（ADR 0041）：把 foldTerminalReads 输出中相邻的
 * 「同一工具轮次、已完成且成功」的单卡收成一个轮组，组内保持原时序。
 *
 * 单卡片段的两种语义分开处理：轮次总调用数 = 1 时是单调用轮，直接渲染
 * 原卡、不套组头；轮次总调用数 > 1 时（失败卡/锚点/计划/子代理等把轮次
 * 切开后只剩一张成功卡）仍渲染轮组头「第 N 轮工具调用 · 1 个调用」，
 * 让失败前后两个片段都保留轮次身份。轮次序号按原始 segments 中带轮次 id
 * 的段（工具卡或子代理段）首次出现顺序编号（不按渲染组序号现数），
 * 因此失败卡/锚点/计划/spawn 占位不会让编号漂移。
 *
 * 边界：任何非「可成组单卡」的项（旧同类组、其他轮次卡、passthrough、
 * terminal-read 锚点）都先结算当前组；同一轮次只要还有 running 卡，
 * 整轮成员全部逐卡单行显示（实时反馈优先），最后一张结束后下一帧成组。
 * 缺轮次序号（防御：编号来源缺失）时不渲染假轮号，退回原单卡。
 */
export function groupToolRounds(
  items: ToolSequenceItem[],
  segments: MessageSegment[]
): ToolSequenceItem[] {
  const roundNumbers = toolRoundNumbers(segments);
  const runningRounds = runningToolRounds(segments);
  const callCounts = roundCallCounts(segments);
  const output: ToolSequenceItem[] = [];
  let pending: ToolCallSegment[] = [];
  let pendingRoundId: string | null = null;

  const flush = () => {
    if (pending.length === 0) return;
    const roundId = pendingRoundId;
    const number = roundId === null ? undefined : roundNumbers.get(roundId);
    // 多调用轮被失败卡等切出的单卡片段仍保留轮组头；单调用轮保持原卡
    const fragmentOfMultiCallRound =
      pending.length === 1 &&
      roundId !== null &&
      number !== undefined &&
      !runningRounds.has(roundId) &&
      (callCounts.get(roundId) ?? 0) > 1;
    if (
      roundId !== null &&
      number !== undefined &&
      (pending.length > 1 || fragmentOfMultiCallRound)
    ) {
      output.push({
        kind: "round-group",
        toolRound: { id: roundId, number },
        segments: pending,
      });
    } else {
      // 单调用轮 / 缺号防御：原单卡呈现，不产生假轮号
      for (const segment of pending) output.push({ kind: "single", segment });
    }
    pending = [];
    pendingRoundId = null;
  };

  for (const item of items) {
    const segment = item.kind === "single" ? item.segment : null;
    const roundId =
      segment !== null && isRoundGroupable(segment, runningRounds)
        ? segmentToolRoundId(segment)
        : undefined;
    if (roundId !== undefined) {
      if (pendingRoundId !== null && pendingRoundId !== roundId) flush();
      pendingRoundId = roundId;
      pending.push(segment as ToolCallSegment);
      continue;
    }
    flush();
    output.push(item);
  }
  flush();
  return output;
}

/** 思考卡是否已完成（非流式）：流式卡保持原卡实时显示，不参与聚合 */
function isCompletedThinking(
  segment: MessageSegment
): segment is ThinkingSegment {
  return segment.kind === "thinking" && segment.streaming !== true;
}

/** ISO 8601 → epoch ms；缺失 / 非法返回 null（子代理与终端段的时间字段） */
function parseIsoMs(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * 段可解析的起止时刻（epoch ms，全呈现层唯一耗时口径）：
 * - 思考/正文段：数字 `at` → `endedAt`；
 * - 工具卡：数字 `startedAt`（缺省回退 `at`）→ `endedAt`；
 * - 子代理段：ISO `startedAt` → `endedAt`；
 * - 终端段：ISO `createdAt` → `exitedAt`。
 * 缺任一时刻或非法值返回 null（该段不计耗时）；负数不在取值处夹取，
 * 由消费方统一 `Math.max(0, end - start)`。
 */
export function segmentTimeRange(
  segment: MessageSegment
): { start: number; end: number } | null {
  switch (segment.kind) {
    case "subagent": {
      const start = parseIsoMs(segment.startedAt);
      const end = parseIsoMs(segment.endedAt);
      return start === null || end === null ? null : { start, end };
    }
    case "terminal": {
      const start = parseIsoMs(segment.createdAt);
      const end = parseIsoMs(segment.exitedAt);
      return start === null || end === null ? null : { start, end };
    }
    case "assistant":
    case "thinking":
    case "tool-call": {
      const start =
        segment.kind === "tool-call"
          ? (segment.startedAt ?? segment.at)
          : segment.at;
      const end = segment.endedAt;
      return start === undefined || end === undefined ? null : { start, end };
    }
    default:
      return null;
  }
}

/** 段自身耗时（end - start 夹 0；缺字段返回 null） */
function segmentDurationMs(segment: MessageSegment): number | null {
  const range = segmentTimeRange(segment);
  return range === null ? null : Math.max(0, range.end - range.start);
}

/** 已完成思考卡的计时合计（逐段夹 0；全部缺打点返回 null） */
function thinkingFoldDurationMs(segments: ThinkingSegment[]): number | null {
  let total = 0;
  let timed = 0;
  for (const segment of segments) {
    const duration = segmentDurationMs(segment);
    if (duration === null) continue;
    total += duration;
    timed += 1;
  }
  return timed === 0 ? null : total;
}

/**
 * 思考卡按轮聚合（ADR 0041 二期票 05）：同一呈现轮次内 ≥2 张已完成思考卡
 * 收成一个 thinking-fold 锚点，位置 = 首张已完成思考卡的原位置；锚点内
 * segments 保持时序原序，展开后逐张渲染原思考卡。流式中的思考卡不参与
 * 聚合（保持现有实时展开形态、单独显示），结束后下一帧自然并入锚点；
 * 少于 2 张已完成时原样返回，维持现有单卡。
 *
 * 必须在工具成组之后调用：工具分组时思考段仍是 passthrough 组边界
 * （旧数据同类相邻与按轮组都不跨思考段合并），本函数只收拢已定型的
 * 呈现项，不改变票 02/03 锁定的工具分组结果；锚点在序列中的位置本身
 * 就是工具组的边界。
 */
export function foldTurnThinking(
  items: ToolSequenceItem[]
): ToolSequenceItem[] {
  const completed: ThinkingSegment[] = [];
  let firstIndex = -1;
  for (const [index, item] of items.entries()) {
    if (item.kind !== "passthrough" || !isCompletedThinking(item.segment))
      continue;
    if (firstIndex === -1) firstIndex = index;
    completed.push(item.segment);
  }
  if (completed.length < 2) return items;
  const fold: ToolSequenceItem = {
    kind: "thinking-fold",
    turnId: completed[0]?.turnId ?? "",
    segments: completed,
    durationMs: thinkingFoldDurationMs(completed),
  };
  const output: ToolSequenceItem[] = [];
  for (const [index, item] of items.entries()) {
    if (index === firstIndex) output.push(fold);
    if (item.kind === "passthrough" && isCompletedThinking(item.segment))
      continue;
    output.push(item);
  }
  return output;
}

/* ------------------------------------------------------------------ */
/* 只看正文（ADR 0041 二期票 06）：过程段摘要                            */

/** 过程段是否被「只看正文」收起：失败卡、错误、交互、compact 摘要与最终正文除外 */
function isHideableSegment(
  segment: MessageSegment,
  finalAssistantId: string | null
): boolean {
  switch (segment.kind) {
    case "thinking":
      return true;
    case "assistant":
      // 轮内最后一段正文是最终正文，始终直接可见；其余是中间正文过程段
      return segment.id !== finalAssistantId;
    case "tool-call":
      return segment.isError !== true;
    case "subagent":
    case "terminal":
    case "goal-verification":
    case "status":
      return true;
    case "error":
    case "interaction":
    case "compact-summary":
    case "compact-checkpoint":
    case "user":
      return false;
  }
}

/**
 * 呈现序列条目是否可被「只看正文」摘要收起。失败工具卡（含旧数据同类组
 * 与 terminal_read 锚点里的失败卡）与交互/错误/compact 摘要保持常驻，
 * 避免把错误藏进摘要；其余思考、工具、中间正文、子代理/终端标记等过程段
 * 均可收起。
 */
export function isHideableProcessItem(
  item: ToolSequenceItem,
  finalAssistantId: string | null
): boolean {
  switch (item.kind) {
    case "thinking-fold":
      return true;
    case "terminal-read":
      return item.calls.every((call) => call.isError !== true);
    case "group":
      // 旧数据同类组可能含失败卡（ADR 0041 回退）：含失败时整组常驻
      return !item.hasError;
    case "round-group":
      // 轮组只收成功卡，失败卡始终单列常驻
      return true;
    case "single":
      return item.segment.isError !== true;
    case "passthrough":
      return isHideableSegment(item.segment, finalAssistantId);
  }
}

/** 呈现条目覆盖的原始消息段（摘要段数与用时按段统计） */
function itemSegments(item: ToolSequenceItem): MessageSegment[] {
  switch (item.kind) {
    case "single":
    case "passthrough":
      return [item.segment];
    case "group":
    case "round-group":
      return item.segments;
    case "terminal-read":
      return item.calls;
    case "thinking-fold":
      return item.segments;
  }
}

/** 「只看正文」单轮摘要：被收起段数 + 这些段 endedAt - at 之和 + 首个可收起项位置 */
export interface ProcessSummary {
  /** 被收起的消息段数（组/锚点按内部各段累计；常驻可见项不计） */
  count: number;
  /** 被收起段各自 endedAt - at 之和；全部缺打点时为 null（省略用时） */
  durationMs: number | null;
  /** 首个可收起过程项在呈现序列中的下标（摘要行落位） */
  firstIndex: number;
}

/**
 * 计算「只看正文」摘要（ADR 0041 二期票 06）：只统计会被收起的段，
 * 失败卡/交互/错误/compact 摘要/最终正文不计入；没有可收起过程段时返回
 * null（不渲染摘要，轮次保持原样）。摘要默认收起，展开由渲染层记忆。
 */
export function summarizeProcessItems(
  items: ToolSequenceItem[],
  finalAssistantId: string | null
): ProcessSummary | null {
  let count = 0;
  let durationMs = 0;
  let timed = 0;
  let firstIndex = -1;
  for (const [index, item] of items.entries()) {
    if (!isHideableProcessItem(item, finalAssistantId)) continue;
    if (firstIndex === -1) firstIndex = index;
    const segments = itemSegments(item);
    count += segments.length;
    for (const segment of segments) {
      const duration = segmentDurationMs(segment);
      if (duration === null) continue;
      durationMs += duration;
      timed += 1;
    }
  }
  if (firstIndex === -1) return null;
  return {
    count,
    durationMs: timed === 0 ? null : durationMs,
    firstIndex,
  };
}
