// 一次性验收脚本（ADR 0042 票 05；不进入产品代码/默认测试）。
//
// 组合栈：真实 TerminalSessionManager + fake PtyPort + 真实
// createTerminalSessionTools。断言只对工具结果文本/状态与墙钟耗时，不碰
// 管理器内部；定时器使用真实时钟，单场景控制在秒级。
//
// 运行（仓库根，先 build 非必须——直接经 vitest 加载 src）：
//   pnpm --filter @codexlike/agent-core exec vitest run \
//     --config ../../.scratch/source-reduction/wait-modes.config.mjs
import { describe, expect, it } from "vitest";

import { createTerminalSessionManager } from "../../packages/agent-core/src/terminal/manager";
import type {
  PtyExitEvent,
  PtyPort,
  PtyProcess,
  PtySize,
  PtySpawnRequest,
} from "../../packages/agent-core/src/terminal/pty-port";
import { createTerminalSessionTools } from "../../packages/agent-core/src/tools/terminal-sessions";
import type { ToolExecutionContext } from "../../packages/agent-core/src/tools/types";

/** 一次 PTY 进程实例的 fake：脚本向会话注入输出与退出事件（复刻产品测试） */
class FakePtyProcess implements PtyProcess {
  readonly pid: number | undefined;
  private dataListeners = new Set<(data: string) => void>();
  private exitListeners = new Set<(event: PtyExitEvent) => void>();
  written: string[] = [];
  killed = false;

  constructor(readonly request: PtySpawnRequest, pid: number) {
    this.pid = pid;
  }

  write(data: string): void {
    this.written.push(data);
  }

  resize(_size: PtySize): void {}

  kill(): void {
    this.killed = true;
  }

  onData(listener: (data: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onExit(listener: (event: PtyExitEvent) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }

  emitExit(event: PtyExitEvent = { exitCode: 0 }): void {
    for (const listener of this.exitListeners) listener(event);
  }
}

/** PtyPort 的 fake：记录 spawn 请求并产出可控的 fake 进程 */
class FakePtyPort implements PtyPort {
  spawned: FakePtyProcess[] = [];
  private nextPid = 1000;

  spawn(request: PtySpawnRequest): PtyProcess {
    const process = new FakePtyProcess(request, this.nextPid++);
    this.spawned.push(process);
    return process;
  }
}

function context(
  overrides: Partial<ToolExecutionContext> = {}
): ToolExecutionContext {
  return {
    taskId: "acceptance-task",
    workspacePath: "C:\\acceptance\\workspace",
    approvalMode: "full-access",
    ...overrides,
  };
}

const SESSION_ID_PATTERN = /sessionId=([^\s，]+)/;

/** 组合栈：真实管理器 + fake 端口 + 真实工具定义 */
function setup() {
  const port = new FakePtyPort();
  const manager = createTerminalSessionManager({ port });
  const tools = createTerminalSessionTools({ manager });
  const tool = (name: string) => {
    const found = tools.find((item) => item.name === name);
    if (found === undefined) throw new Error(`工具未注册：${name}`);
    return found;
  };
  return { port, manager, read: tool("terminal_read"), spawn: tool("spawn_terminal") };
}

function sessionIdOf(output: string): string {
  const matched = SESSION_ID_PATTERN.exec(output);
  if (matched === null) throw new Error(`spawn 结果缺 sessionId：${output}`);
  return matched[1]!;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("终端等待模式验收（真实管理器 + fake PTY，ADR 0042）", () => {
  it("持续输出后静默：idle 在最后一段输出约 2 秒后返回累积输出与会话仍在运行", async () => {
    const { port, read, spawn } = setup();
    const spawned = await spawn.execute(
      { command: "pnpm build" },
      context()
    );
    const sessionId = sessionIdOf(spawned.output);
    const process = port.spawned[0]!;

    const startedAt = Date.now();
    const pending = read.execute(
      { sessionId, waitFor: "idle", timeoutMs: 15_000 },
      context()
    );
    // 每段间隔 300ms：最后一段约 1s 时到达，静默窗口从那一刻起算
    for (let index = 1; index <= 4; index++) {
      await sleep(300);
      process.emitData(`step ${index}\n`);
    }
    const result = await pending;
    const elapsed = Date.now() - startedAt;

    // 红→绿：旧语义（任一输出即返回）在约 300ms 内返回；新语义等静默窗口。
    // 最后一段约 1.2s 到达 + 2s 静默 → 约 3.2s；留出定时器抖动余量。
    expect(elapsed).toBeGreaterThanOrEqual(2_800);
    expect(elapsed).toBeLessThan(6_000);
    expect(result.output).toContain("step 1");
    expect(result.output).toContain("step 4");
    expect(result.output).toContain("输出已静默 2 秒——会话仍在运行");
    expect(result.isError).toBe(false);
  });

  it("完全静默：idle 一直等到 timeoutMs 超时，结果含等待时长与会话仍在运行", async () => {
    const { read, spawn } = setup();
    const spawned = await spawn.execute(
      { command: "pnpm test" },
      context()
    );
    const sessionId = sessionIdOf(spawned.output);

    const startedAt = Date.now();
    const result = await read.execute(
      { sessionId, waitFor: "idle", timeoutMs: 800 },
      context()
    );
    const elapsed = Date.now() - startedAt;

    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(elapsed).toBeLessThan(3_000);
    expect(result.output).toContain("[暂无新输出——会话仍在运行");
    expect(result.output).toContain("等待超时");
  });

  it("会话退出：等待中 fake PTY 触发 exit，立即返回已累积输出与退出码", async () => {
    const { port, read, spawn } = setup();
    const spawned = await spawn.execute(
      { command: "pnpm build" },
      context()
    );
    const sessionId = sessionIdOf(spawned.output);
    const process = port.spawned[0]!;

    const startedAt = Date.now();
    const pending = read.execute(
      { sessionId, waitFor: "idle", timeoutMs: 15_000 },
      context()
    );
    await sleep(120);
    process.emitData("compiling...\n");
    await sleep(120);
    process.emitData("link failed\n");
    await sleep(80);
    process.emitExit({ exitCode: 1 });
    const result = await pending;
    const elapsed = Date.now() - startedAt;

    expect(elapsed).toBeLessThan(1_500);
    expect(result.output).toContain("compiling...");
    expect(result.output).toContain("link failed");
    expect(result.output).toContain("[会话已退出");
    expect(result.output).toContain("[退出码：1");
  });

  it("waitFor='output' 首段输出即返回；none 立即返回", async () => {
    const { port, read, spawn } = setup();
    const spawned = await spawn.execute(
      { command: "pnpm dev" },
      context()
    );
    const sessionId = sessionIdOf(spawned.output);
    const process = port.spawned[0]!;

    const outputStartedAt = Date.now();
    const pendingOutput = read.execute(
      { sessionId, waitFor: "output", timeoutMs: 10_000 },
      context()
    );
    await sleep(200);
    process.emitData("Local: http://localhost:3000/\n");
    const outputResult = await pendingOutput;
    const outputElapsed = Date.now() - outputStartedAt;

    expect(outputElapsed).toBeLessThan(1_500);
    expect(outputResult.output).toContain("Local: http://localhost:3000/");
    // output 模式不追加静默提示（那是 idle 的信号）
    expect(outputResult.output).not.toContain("输出已静默 2 秒");

    // 已读水位后的 none：不等待，立即返回空读提示
    const noneStartedAt = Date.now();
    const noneResult = await read.execute(
      { sessionId, waitFor: "none", timeoutMs: 60_000 },
      context()
    );
    const noneElapsed = Date.now() - noneStartedAt;

    expect(noneElapsed).toBeLessThan(500);
    expect(noneResult.output).toContain("[暂无新输出——会话运行中");
  });

  it("中断保留输出：等待中先有输出、再 abort，结果含已读输出与中断标记", async () => {
    const { port, manager, read, spawn } = setup();
    const spawned = await spawn.execute(
      { command: "pnpm build" },
      context()
    );
    const sessionId = sessionIdOf(spawned.output);
    const process = port.spawned[0]!;
    const controller = new AbortController();

    const pending = read.execute(
      { sessionId, waitFor: "idle", timeoutMs: 15_000 },
      context({ signal: controller.signal })
    );
    await sleep(120);
    process.emitData("partial A\n");
    await sleep(60);
    process.emitData("partial B\n");
    await sleep(120);
    controller.abort();
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(result.output).toContain("partial A");
    expect(result.output).toContain("partial B");
    expect(result.output).toContain(
      "[已被用户中断，读取未完成——会话仍在运行；以上是中断前已读到的输出]"
    );
    // 中断不杀会话（ADR 0033）
    expect(manager.session(sessionId)?.status).toBe("running");
  });
});
