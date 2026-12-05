import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createTerminalSessionTools,
  TERMINAL_USAGE_POLICY,
} from "../../src/tools/terminal-sessions";
import type { TerminalSessionManager } from "../../src/terminal/manager";
import type { TerminalSessionRecord } from "../../src/terminal/types";

/**
 * TerminalSessionManager 的 fake：只实现五工具用到的面（spawn/write/read/
 * kill/session/sessionsFor/hasUnreadOutput），记录调用参数、返回脚本化结果。工具级单测经它驱动拒绝
 * 路径与参数组装（先例：browser-tools 的 fake manager 注入）。
 */
function fakeManager(
  overrides: Partial<
    Pick<
      TerminalSessionManager,
      | "spawn"
      | "write"
      | "read"
      | "kill"
      | "session"
      | "sessionsFor"
      | "hasUnreadOutput"
    >
  > = {}
): TerminalSessionManager & {
  spawned: Parameters<TerminalSessionManager["spawn"]>[0][];
  written: { sessionId: string; data: string }[];
  killed: string[];
} {
  const spawned: Parameters<TerminalSessionManager["spawn"]>[0][] = [];
  const written: { sessionId: string; data: string }[] = [];
  const killed: string[] = [];
  const manager = {
    spawned,
    written,
    killed,
    spawn(request: Parameters<TerminalSessionManager["spawn"]>[0]) {
      spawned.push(request);
      return { ok: true, sessionId: "session-1" };
    },
    write(sessionId: string, data: string) {
      written.push({ sessionId, data });
      return { ok: true };
    },
    async read(sessionId: string, options?: { waitMs?: number }) {
      void sessionId;
      void options;
      return { data: "", status: "running" as const };
    },
    kill(sessionId: string) {
      killed.push(sessionId);
      return { ok: true };
    },
    session(sessionId: string): TerminalSessionRecord | undefined {
      void sessionId;
      return undefined;
    },
    sessionsFor(taskId: string): TerminalSessionRecord[] {
      void taskId;
      return [];
    },
    hasUnreadOutput(sessionId: string): boolean {
      void sessionId;
      return false;
    },
    ...overrides,
  };
  return manager as TerminalSessionManager & typeof manager;
}

/** 工具执行上下文（五工具只用到 taskId / workspacePath / signal / executorId） */
function context(
  overrides: Partial<{
    taskId: string;
    workspacePath: string;
    signal: AbortSignal;
    /** 子代理视角（主任务不设，工具层按 null 处理） */
    executorId: string;
  }> = {}
) {
  return {
    workspacePath: "C:\\work\\demo",
    approvalMode: "assist" as const,
    taskId: "task-1",
    ...overrides,
  };
}

/** 造一条会话记录（session() 的脚本化返回值） */
function record(
  overrides: Partial<TerminalSessionRecord> = {}
): TerminalSessionRecord {
  return {
    sessionId: "session-1",
    taskId: "task-1",
    name: "powershell · 1",
    shell: "powershell",
    origin: "agent",
    status: "running",
    createdAt: "2026-11-21T08:00:00.000Z",
    ...overrides,
  };
}

/** 五件工具中的 spawn_terminal（首位）：取不到即测试装配错误 */
function spawnToolOf(
  tools: ReturnType<typeof createTerminalSessionTools>
): (typeof tools)[number] {
  const tool = tools.find((item) => item.name === "spawn_terminal");
  if (tool === undefined) throw new Error("spawn_terminal 应存在");
  return tool;
}

describe("spawn_terminal（工具级，fake 管理器）", () => {
  it("无初始命令：以本任务 agent 来源与工作区 cwd 发起 spawn，输出携带会话标识", async () => {
    const manager = fakeManager();
    const spawnTerminal = spawnToolOf(
      createTerminalSessionTools({
        manager,
        shell: () => "git-bash",
      })
    );

    const result = await spawnTerminal.execute({}, context());

    expect(result.isError).toBe(false);
    expect(result.output).toContain("session-1");
    expect(manager.spawned).toHaveLength(1);
    expect(manager.spawned[0]).toMatchObject({
      taskId: "task-1",
      origin: "agent",
      cwd: "C:\\work\\demo",
      shell: "git-bash",
    });
    expect(manager.spawned[0]!.initialCommand).toBeUndefined();
  });

  it("带初始命令：原样透传给管理器", async () => {
    const manager = fakeManager();
    const spawnTerminal = spawnToolOf(
      createTerminalSessionTools({
        manager,
        shell: () => "powershell",
      })
    );

    const result = await spawnTerminal.execute(
      { command: "pnpm build" },
      context()
    );

    expect(result.isError).toBe(false);
    expect(manager.spawned[0]!.initialCommand).toBe("pnpm build");
  });

  it("超上限等管理器拒绝：isError 结果携带中文 reason 原文", async () => {
    const manager = fakeManager({
      spawn: () => ({
        ok: false,
        reason:
          "该任务同时存活的终端会话已达上限 5，请等待现有会话退出，或先终止不再需要的会话再试。",
      }),
    });
    const spawnTerminal = spawnToolOf(createTerminalSessionTools({ manager }));

    const result = await spawnTerminal.execute({}, context());

    expect(result.isError).toBe(true);
    expect(result.output).toContain("已达上限 5");
  });

  it("spawn 携带创建者身份：主任务 null、子代理 executorId", async () => {
    const manager = fakeManager();
    const spawnTerminal = spawnToolOf(createTerminalSessionTools({ manager }));

    await spawnTerminal.execute({}, context());
    await spawnTerminal.execute({}, context({ executorId: "subagent-1" }));

    expect(manager.spawned.map((item) => item.executorId)).toEqual([
      null,
      "subagent-1",
    ]);
  });

  it("任务内已有其他运行中会话：spawn 结果附复用/收尾提醒", async () => {
    const manager = fakeManager({
      sessionsFor: () => [
        record({ sessionId: "existing-1", name: "git-bash · 1" }),
      ],
    });
    const spawnTerminal = spawnToolOf(createTerminalSessionTools({ manager }));

    const result = await spawnTerminal.execute({}, context());

    expect(result.isError).toBe(false);
    expect(result.output).toContain("另有 1 个运行中会话");
    expect(result.output).toContain("existing-1");
    expect(result.output).toContain("复用");
  });

  it("超上限拒绝：附上全部运行中会话的 id / 名称 / 创建者", async () => {
    const manager = fakeManager({
      spawn: () => ({
        ok: false,
        code: "capacity",
        reason:
          "该任务同时存活的终端会话已达上限 5，请等待现有会话退出，或先终止不再需要的会话再试。",
      }),
      sessionsFor: () => [
        record({ sessionId: "existing-1", name: "git-bash · 1" }),
        record({
          sessionId: "existing-2",
          name: "git-bash · 2",
          executorId: "subagent-1",
        }),
      ],
    });
    const spawnTerminal = spawnToolOf(createTerminalSessionTools({ manager }));

    const result = await spawnTerminal.execute({}, context());

    expect(result.isError).toBe(true);
    expect(result.output).toContain("已达上限 5");
    expect(result.output).toContain("existing-1");
    expect(result.output).toContain("existing-2");
    expect(result.output).toContain("由你启动");
    expect(result.output).toContain("由子代理启动");
  });

  it("env 白名单过滤：宿主完整环境变量只透传基础项（与 run_terminal_command 同款）", async () => {
    const manager = fakeManager();
    const spawnTerminal = spawnToolOf(
      createTerminalSessionTools({
        manager,
        env: { PATH: "/usr/bin", SECRET_TOKEN: "leak-me", LANG: "zh_CN.UTF-8" },
      })
    );

    await spawnTerminal.execute({}, context());

    expect(manager.spawned[0]!.env).toEqual({
      PATH: "/usr/bin",
      LANG: "zh_CN.UTF-8",
    });
  });
});

describe("terminal_write（工具级，fake 管理器）", () => {
  it("本任务 agent 自启会话：未以换行结尾的输入自动补回车（Enter）提交", async () => {
    const manager = fakeManager({
      session: (sessionId) =>
        sessionId === "session-1" ? record({ sessionId }) : undefined,
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalWrite = tools.find((tool) => tool.name === "terminal_write")!;

    const result = await terminalWrite.execute(
      { sessionId: "session-1", command: "pnpm test" },
      context()
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain("已写入");
    // 模型漏掉结尾换行是高频手误：工具层补 Enter（PTY 的 Enter 键是 \r），
    // 否则命令停在提示符行、主代理永远读不到输出
    expect(manager.written).toEqual([
      { sessionId: "session-1", data: "pnpm test\r" },
    ]);
  });

  it("已以 CR/LF 结尾的输入：不重复补回车（避免一次写入提交两行）", async () => {
    const manager = fakeManager({
      session: (sessionId) =>
        sessionId === "session-1" ? record({ sessionId }) : undefined,
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalWrite = tools.find((tool) => tool.name === "terminal_write")!;

    await terminalWrite.execute(
      { sessionId: "session-1", command: "y\n" },
      context()
    );
    await terminalWrite.execute(
      { sessionId: "session-1", command: "y\r" },
      context()
    );

    expect(manager.written.map((item) => item.data)).toEqual(["y\n", "y\r"]);
  });

  it("控制字符（Ctrl+C \\u0003）：原样写入，不追加回车（按键不是一行命令）", async () => {
    const manager = fakeManager({
      session: (sessionId) =>
        sessionId === "session-1" ? record({ sessionId }) : undefined,
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalWrite = tools.find((tool) => tool.name === "terminal_write")!;

    const result = await terminalWrite.execute(
      { sessionId: "session-1", command: "\u0003" },
      context()
    );

    expect(result.isError).toBe(false);
    expect(manager.written).toEqual([
      { sessionId: "session-1", data: "\u0003" },
    ]);
  });

  it("其他代理启动的会话：拒绝写入（write 仅限创建者）", async () => {
    const manager = fakeManager({
      session: () => record({ executorId: "subagent-1", name: "git-bash · 2" }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalWrite = tools.find((tool) => tool.name === "terminal_write")!;

    const result = await terminalWrite.execute(
      { sessionId: "session-1", command: "pnpm build" },
      context()
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("不是你启动的会话");
    expect(manager.written).toEqual([]);
  });

  it("子代理写入自己启动的会话：放行", async () => {
    const manager = fakeManager({
      session: () => record({ executorId: "subagent-1" }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalWrite = tools.find((tool) => tool.name === "terminal_write")!;

    const result = await terminalWrite.execute(
      { sessionId: "session-1", command: "pnpm test" },
      context({ executorId: "subagent-1" })
    );

    expect(result.isError).toBe(false);
    expect(manager.written).toEqual([
      { sessionId: "session-1", data: "pnpm test\r" },
    ]);
  });

  it("用户手开的会话：中文拒绝且不触碰管理器 write", async () => {
    const manager = fakeManager({
      session: () => record({ origin: "user", name: "git-bash · 1" }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalWrite = tools.find((tool) => tool.name === "terminal_write")!;

    const result = await terminalWrite.execute(
      { sessionId: "session-1", command: "ls\n" },
      context()
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("用户手动创建");
    expect(result.output).toContain("只读");
    expect(manager.written).toEqual([]);
  });

  it("其他任务的 agent 会话：拒绝（所有权是本任务 agent 自启，不是任意 origin=agent）", async () => {
    const manager = fakeManager({
      session: () => record({ taskId: "task-other" }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalWrite = tools.find((tool) => tool.name === "terminal_write")!;

    const result = await terminalWrite.execute(
      { sessionId: "session-1", command: "ls\n" },
      context()
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("不属于当前任务");
    expect(manager.written).toEqual([]);
  });

  it("会话不存在：中文拒绝", async () => {
    const manager = fakeManager({ session: () => undefined });
    const tools = createTerminalSessionTools({ manager });
    const terminalWrite = tools.find((tool) => tool.name === "terminal_write")!;

    const result = await terminalWrite.execute(
      { sessionId: "ghost", command: "ls\n" },
      context()
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("不存在");
  });

  it("已退出会话：管理器拒绝 reason 原文透传（isError）", async () => {
    const manager = fakeManager({
      session: () => record({ status: "exited", exitCode: 1 }),
      write: () => ({
        ok: false,
        reason: "终端会话已退出，无法写入：powershell · 1",
      }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalWrite = tools.find((tool) => tool.name === "terminal_write")!;

    const result = await terminalWrite.execute(
      { sessionId: "session-1", command: "ls\n" },
      context()
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("已退出，无法写入");
  });
});

describe("terminal_read（工具级，fake 管理器）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("缺省立即读：不带等待参数，有增量时原样返回数据", async () => {
    const readOptions: ({ waitMs?: number } | undefined)[] = [];
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        readOptions.push(options);
        return { data: "hello\n", status: "running" };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain("hello");
    // 立即读语义：单次调用、不携带等待（管理器 waitMs 缺省 0）
    expect(readOptions).toEqual([undefined]);
  });

  it("waitFor='none'：忽略 timeoutMs，立即读一次不进入等待", async () => {
    const readOptions: ({ waitMs?: number } | undefined)[] = [];
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        readOptions.push(options);
        return { data: "", status: "running" };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      { sessionId: "session-1", waitFor: "none", timeoutMs: 60_000 },
      context()
    );

    expect(result.isError).toBe(false);
    expect(readOptions).toEqual([undefined]);
    expect(result.output).toContain("暂无新输出");
  });

  it("wait=false 且无 waitFor：等同 none，立即返回当前增量", async () => {
    const readOptions: ({ waitMs?: number } | undefined)[] = [];
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        readOptions.push(options);
        return { data: "now\n", status: "running" };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      { sessionId: "session-1", wait: false, timeoutMs: 60_000 },
      context()
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain("now");
    expect(readOptions).toEqual([undefined]);
  });

  it("wait=true（idle）无输出：按 timeoutMs 分片等待，超时返回等待提示（分片 ≤250ms）", async () => {
    const readOptions: ({ waitMs?: number } | undefined)[] = [];
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        readOptions.push(options);
        // 模拟管理器 wait 语义：waitMs 内无新输出则等满才返回
        await new Promise((resolve) =>
          setTimeout(resolve, options?.waitMs ?? 0)
        );
        return { data: "", status: "running" };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const startedAt = Date.now();
    const result = await terminalRead.execute(
      { sessionId: "session-1", wait: true, timeoutMs: 1500 },
      context()
    );
    const elapsed = Date.now() - startedAt;

    expect(result.isError).toBe(false);
    expect(result.output).toContain("暂无新输出");
    expect(result.output).toContain("会话仍在运行");
    expect(result.output).toContain("等待超时");
    // 真实时钟 + 250ms 分片会有累计漂移：容差断言保留「等待约 1.5 秒」语义
    expect(result.output).toMatch(/1\.[456] 秒/);
    // 分片轮询：单次等待 ≤250ms，总耗时贴近 timeoutMs 而非单次挂死
    expect(readOptions.length).toBeGreaterThanOrEqual(5);
    for (const option of readOptions) {
      expect(option?.waitMs).toBeLessThanOrEqual(250);
    }
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    expect(elapsed).toBeLessThan(10_000);
  }, 15_000);

  it("waitFor='output'：出现新输出立即返回，不做静默等待", async () => {
    let calls = 0;
    const manager = fakeManager({
      session: () => record(),
      read: async () => {
        calls += 1;
        if (calls === 1) return { data: "", status: "running" as const };
        return { data: "progress 50%\n", status: "running" as const };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const startedAt = Date.now();
    const result = await terminalRead.execute(
      { sessionId: "session-1", waitFor: "output", timeoutMs: 30_000 },
      context()
    );
    const elapsed = Date.now() - startedAt;

    expect(result.isError).toBe(false);
    expect(result.output).toContain("progress 50%");
    expect(result.output).not.toContain("静默");
    expect(calls).toBe(2);
    expect(elapsed).toBeLessThan(1_000);
  }, 15_000);

  it("waitFor='output' 超时：缺省等满 10 秒，返回等待时长与会话仍在运行", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        await new Promise((resolve) =>
          setTimeout(resolve, options?.waitMs ?? 0)
        );
        return { data: "", status: "running" as const };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    let settled = false;
    const pending = terminalRead
      .execute({ sessionId: "session-1", waitFor: "output" }, context())
      .then((value) => {
        settled = true;
        return value;
      });
    await vi.advanceTimersByTimeAsync(9_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);

    const result = await pending;
    expect(result.isError).toBe(false);
    expect(result.output).toContain("暂无新输出");
    expect(result.output).toContain("等待超时");
    expect(result.output).toContain("10.0 秒");
    expect(result.output).toContain("会话仍在运行");
  }, 20_000);

  it("waitFor='output' 超上限 timeoutMs：按 60 秒夹紧", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        await new Promise((resolve) =>
          setTimeout(resolve, options?.waitMs ?? 0)
        );
        return { data: "", status: "running" as const };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    let settled = false;
    const pending = terminalRead
      .execute(
        { sessionId: "session-1", waitFor: "output", timeoutMs: 5_000_000 },
        context()
      )
      .then((value) => {
        settled = true;
        return value;
      });
    await vi.advanceTimersByTimeAsync(59_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);

    const result = await pending;
    expect(result.isError).toBe(false);
    expect(result.output).toContain("60.0 秒");
    expect(result.output).toContain("等待超时");
  }, 20_000);

  it("waitFor='idle'：输出后静默 2 秒才返回，分片输出累积", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let calls = 0;
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        calls += 1;
        if (calls === 1) {
          return { data: "line1\n", status: "running" as const };
        }
        if (calls === 2) {
          return { data: "line2\n", status: "running" as const };
        }
        await new Promise((resolve) =>
          setTimeout(resolve, options?.waitMs ?? 0)
        );
        return { data: "", status: "running" as const };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    let settled = false;
    const pending = terminalRead
      .execute(
        { sessionId: "session-1", waitFor: "idle", timeoutMs: 60_000 },
        context()
      )
      .then((value) => {
        settled = true;
        return value;
      });
    await vi.advanceTimersByTimeAsync(1_750);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(250);

    const result = await pending;
    expect(result.isError).toBe(false);
    expect(result.output).toContain("line1");
    expect(result.output).toContain("line2");
    expect(result.output).toContain("静默 2 秒");
    expect(result.output).toContain("会话仍在运行");
    expect(result.output).not.toContain("退出码");
  }, 20_000);

  it("waitFor='idle' 等待期间完全无输出：一直等到缺省 60 秒超时", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        await new Promise((resolve) =>
          setTimeout(resolve, options?.waitMs ?? 0)
        );
        return { data: "", status: "running" as const };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    let settled = false;
    const pending = terminalRead
      .execute({ sessionId: "session-1", waitFor: "idle" }, context())
      .then((value) => {
        settled = true;
        return value;
      });
    await vi.advanceTimersByTimeAsync(59_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);

    const result = await pending;
    expect(result.isError).toBe(false);
    expect(result.output).toContain("暂无新输出");
    expect(result.output).toContain("等待超时");
    expect(result.output).toContain("60.0 秒");
    expect(result.output).toContain("会话仍在运行");
  }, 20_000);

  it("waitFor='idle' 超上限 timeoutMs：按 10 分钟夹紧", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        await new Promise((resolve) =>
          setTimeout(resolve, options?.waitMs ?? 0)
        );
        return { data: "", status: "running" as const };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    let settled = false;
    const pending = terminalRead
      .execute(
        { sessionId: "session-1", waitFor: "idle", timeoutMs: 999_999_999 },
        context()
      )
      .then((value) => {
        settled = true;
        return value;
      });
    await vi.advanceTimersByTimeAsync(599_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);

    const result = await pending;
    expect(result.isError).toBe(false);
    expect(result.output).toContain("600.0 秒");
    expect(result.output).toContain("等待超时");
  }, 30_000);

  it("waitFor='idle' 输出后一直无静默直到超时：返回已累积输出并标注仍在运行", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let calls = 0;
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        calls += 1;
        if (calls === 1) {
          return { data: "started\n", status: "running" as const };
        }
        await new Promise((resolve) =>
          setTimeout(resolve, options?.waitMs ?? 0)
        );
        return { data: "", status: "running" as const };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    let settled = false;
    const pending = terminalRead
      .execute(
        { sessionId: "session-1", waitFor: "idle", timeoutMs: 1_000 },
        context()
      )
      .then((value) => {
        settled = true;
        return value;
      });
    await vi.advanceTimersByTimeAsync(900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);

    const result = await pending;
    expect(result.isError).toBe(false);
    expect(result.output).toContain("started");
    expect(result.output).toContain("等待超时");
    expect(result.output).toContain("1.0 秒");
    expect(result.output).toContain("会话仍在运行");
  }, 20_000);

  it("等待中会话退出：无论模式立即返回输出与退出码", async () => {
    let calls = 0;
    const manager = fakeManager({
      session: () => record(),
      read: async () => {
        calls += 1;
        if (calls === 1) return { data: "", status: "running" as const };
        return {
          data: "bye\n",
          status: "exited" as const,
          exitCode: 3,
        };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const startedAt = Date.now();
    const result = await terminalRead.execute(
      { sessionId: "session-1", waitFor: "idle", timeoutMs: 60_000 },
      context()
    );
    const elapsed = Date.now() - startedAt;

    expect(result.isError).toBe(false);
    expect(result.output).toContain("bye");
    expect(result.output).toContain("会话已退出");
    expect(result.output).toContain("退出码：3");
    expect(calls).toBe(2);
    expect(elapsed).toBeLessThan(1_000);
  }, 15_000);

  it("wait=true 等同 waitFor='idle'：输出后同样静默 2 秒", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let calls = 0;
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        calls += 1;
        if (calls === 1) {
          return { data: "built\n", status: "running" as const };
        }
        await new Promise((resolve) =>
          setTimeout(resolve, options?.waitMs ?? 0)
        );
        return { data: "", status: "running" as const };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    let settled = false;
    const pending = terminalRead
      .execute(
        { sessionId: "session-1", wait: true, timeoutMs: 30_000 },
        context()
      )
      .then((value) => {
        settled = true;
        return value;
      });
    await vi.advanceTimersByTimeAsync(1_750);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(250);

    const result = await pending;
    expect(result.output).toContain("built");
    expect(result.output).toContain("静默 2 秒");
  }, 20_000);

  it("waitFor 优先于 wait：wait=true + waitFor='none' 立即返回", async () => {
    const readOptions: ({ waitMs?: number } | undefined)[] = [];
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        readOptions.push(options);
        return { data: "", status: "running" };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      {
        sessionId: "session-1",
        wait: true,
        waitFor: "none",
        timeoutMs: 30_000,
      },
      context()
    );

    expect(result.isError).toBe(false);
    expect(readOptions).toEqual([undefined]);
  });

  it("waitFor 优先于 wait：wait=false + waitFor='output' 仍等到新输出", async () => {
    let calls = 0;
    const manager = fakeManager({
      session: () => record(),
      read: async () => {
        calls += 1;
        if (calls === 1) return { data: "", status: "running" as const };
        return { data: "ready\n", status: "running" as const };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      {
        sessionId: "session-1",
        wait: false,
        waitFor: "output",
        timeoutMs: 30_000,
      },
      context()
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain("ready");
    expect(calls).toBe(2);
  }, 15_000);

  it("waitFor 非法取值：中文参数错误（isError），不读取会话", async () => {
    let readCalls = 0;
    const manager = fakeManager({
      session: () => record(),
      read: async () => {
        readCalls += 1;
        return { data: "", status: "running" };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      { sessionId: "session-1", waitFor: "forever" },
      context()
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("waitFor");
    expect(result.output).toContain("none / output / idle");
    expect(readCalls).toBe(0);
  });

  it("已退出会话可读：不拒绝，输出附退出说明（帮用户诊断场景）", async () => {
    const manager = fakeManager({
      session: () => record({ status: "exited", exitCode: 2 }),
      read: async () => ({ data: "panic: boom\n", status: "exited" }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain("panic: boom");
    expect(result.output).toContain("已退出");
  });

  it("水位前内容被淘汰（truncated）：输出附缺失警告", async () => {
    const manager = fakeManager({
      session: () => record(),
      read: async () => ({
        data: "tail\n",
        status: "running",
        truncated: true,
      }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.output).toContain("已被丢弃");
    expect(result.output).toContain("tail");
  });

  it("用户手开的会话可读（read 任意会话，帮用户诊断）", async () => {
    const manager = fakeManager({
      session: () => record({ origin: "user", name: "git-bash · 1" }),
      read: async () => ({
        data: "command not found: lss\n",
        status: "running",
      }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain("command not found");
  });

  it("跨任务会话：拒绝读取", async () => {
    const manager = fakeManager({
      session: () => record({ taskId: "task-other" }),
      read: async () => {
        throw new Error("不应读取");
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("不属于当前任务");
  });

  it("单次增量超上限：保尾部并注明省略字符数", async () => {
    const big = "x".repeat(40_000) + "END";
    const manager = fakeManager({
      session: () => record(),
      read: async () => ({ data: big, status: "running" }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const result = await terminalRead.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.output).toContain("仅显示最后");
    expect(result.output.endsWith("END")).toBe(true);
    expect(result.output.length).toBeLessThan(40_000);
  });

  it("执行中 abort：立即返回中断结果，会话仍在运行（中断不杀会话）", async () => {
    const manager = fakeManager({
      session: () => record(),
      read: async (_sessionId, options) => {
        // 模拟 waitMs 内无新输出：管理器按 waitMs 定时返回
        await new Promise((resolve) =>
          setTimeout(resolve, options?.waitMs ?? 0)
        );
        return { data: "", status: "running" };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const controller = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => controller.abort(), 50);
    const result = await terminalRead.execute(
      { sessionId: "session-1", wait: true, timeoutMs: 30_000 },
      context({ signal: controller.signal })
    );
    const elapsed = Date.now() - startedAt;

    expect(result.isError).toBe(true);
    expect(result.output).toContain("已被用户中断");
    expect(result.output).toContain("会话仍在运行");
    expect(elapsed).toBeLessThan(5_000);
  });

  it("中断发生在已读到输出之后：保留中断前输出（含在飞分片）与中断标记，后续读取不重复", async () => {
    let calls = 0;
    let releaseInFlight: (() => void) | undefined;
    let markInFlight: (() => void) | undefined;
    const inFlightStarted = new Promise<void>((resolve) => {
      markInFlight = resolve;
    });
    const manager = fakeManager({
      session: () => record(),
      read: async () => {
        calls += 1;
        if (calls === 1) {
          return { data: "step1\n", status: "running" as const };
        }
        if (calls === 2) {
          // 在飞分片（deferred，不排 setTimeout）：abort 到达后数据才返回。
          // 管理器 read 不会被 abort 取消，它仍会推进水位——工具必须把它
          // 并入中断结果，否则该分片已消费的输出永久丢失。
          markInFlight?.();
          return new Promise<{ data: string; status: "running" }>((resolve) => {
            releaseInFlight = () =>
              resolve({ data: "step2\n", status: "running" });
          });
        }
        return { data: "step3\n", status: "running" as const };
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const controller = new AbortController();
    const pending = terminalRead.execute(
      { sessionId: "session-1", wait: true, timeoutMs: 30_000 },
      context({ signal: controller.signal })
    );
    await inFlightStarted;
    controller.abort();
    releaseInFlight?.();

    const result = await pending;
    expect(result.isError).toBe(true);
    // 输出在前、中断标记在后
    expect(result.output).toContain("step1");
    expect(result.output).toContain("step2");
    expect(result.output).toContain("以上是中断前已读到的输出");
    expect(result.output).toContain("会话仍在运行");
    expect(result.output.indexOf("step2")).toBeLessThan(
      result.output.indexOf("以上是中断前已读到的输出")
    );
    // captured 快照同样包含已读输出（可回看），不只错误文案
    expect(result.captured?.output).toContain("step1");
    expect(result.captured?.output).toContain("step2");

    // 后续读取从正确水位继续：不重复返回中断前已读内容
    const next = await terminalRead.execute(
      { sessionId: "session-1" },
      context()
    );
    expect(next.isError).toBe(false);
    expect(next.output).toContain("step3");
    expect(next.output).not.toContain("step1");
    expect(next.output).not.toContain("step2");
    expect(calls).toBe(3);
  });

  it("无输出时中断：返回明确中断提示（isError），不产生空结果", async () => {
    let releaseInFlight: (() => void) | undefined;
    let markInFlight: (() => void) | undefined;
    const inFlightStarted = new Promise<void>((resolve) => {
      markInFlight = resolve;
    });
    const manager = fakeManager({
      session: () => record(),
      read: async () => {
        markInFlight?.();
        // 在飞分片延后到 abort 之后才返回空增量（真实 manager 的分片定时）
        return new Promise<{ data: string; status: "running" }>((resolve) => {
          releaseInFlight = () => resolve({ data: "", status: "running" });
        });
      },
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const controller = new AbortController();
    const pending = terminalRead.execute(
      { sessionId: "session-1", wait: true, timeoutMs: 30_000 },
      context({ signal: controller.signal })
    );
    await inFlightStarted;
    controller.abort();
    releaseInFlight?.();

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.output).toBe("已被用户中断，读取未完成；会话仍在运行。");
    // 快照不是空串：中断提示同样可回看
    expect(result.captured?.output).toContain("已被用户中断");
  });

  it("立即读恰逢中断：在飞读取的输出同样保留（abort 不丢水位已消费内容）", async () => {
    let releaseInFlight: (() => void) | undefined;
    const manager = fakeManager({
      session: () => record(),
      read: async () =>
        new Promise<{ data: string; status: "running" }>((resolve) => {
          releaseInFlight = () =>
            resolve({ data: "instant\n", status: "running" });
        }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const controller = new AbortController();
    const pending = terminalRead.execute(
      { sessionId: "session-1" },
      context({ signal: controller.signal })
    );
    controller.abort();
    releaseInFlight?.();

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.output).toContain("instant");
    expect(result.output).toContain("已被用户中断");
  });

  it("立即读恰逢中断且会话已退出：按已退出口径说明，不误报仍在运行", async () => {
    let releaseInFlight: (() => void) | undefined;
    const manager = fakeManager({
      session: () => record({ status: "exited", exitCode: 3 }),
      read: async () =>
        new Promise<{ data: string; status: "exited"; exitCode: number }>(
          (resolve) => {
            releaseInFlight = () =>
              resolve({
                data: "final output\n",
                status: "exited",
                exitCode: 3,
              });
          }
        ),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalRead = tools.find((tool) => tool.name === "terminal_read")!;

    const controller = new AbortController();
    const pending = terminalRead.execute(
      { sessionId: "session-1", waitFor: "none" },
      context({ signal: controller.signal })
    );
    controller.abort();
    releaseInFlight?.();

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.output).toContain("final output");
    expect(result.output).toContain("会话已退出");
    expect(result.output).toContain("退出码：3");
    expect(result.output).not.toContain("仍在运行");
  });
});

describe("terminal_list（工具级，fake 管理器）", () => {
  function listTool(manager: TerminalSessionManager) {
    const tool = createTerminalSessionTools({ manager }).find(
      (item) => item.name === "terminal_list"
    );
    if (tool === undefined) throw new Error("terminal_list 应存在");
    return tool;
  }

  it("默认只列运行中会话：标注创建者、最近输出与未读", async () => {
    const manager = fakeManager({
      sessionsFor: () => [
        record({
          sessionId: "own-1",
          name: "git-bash · 1",
          executorId: null,
          lastOutputAt: "2026-12-03T10:00:00.000Z",
        }),
        record({
          sessionId: "sub-1",
          name: "git-bash · 2",
          executorId: "subagent-1",
        }),
        record({
          sessionId: "user-1",
          name: "git-bash · 3",
          origin: "user",
        }),
        record({
          sessionId: "gone-1",
          name: "git-bash · 4",
          status: "exited",
          exitedAt: "2026-12-03T09:00:00.000Z",
        }),
      ],
      hasUnreadOutput: (sessionId) => sessionId === "own-1",
    });

    const result = await listTool(manager).execute({}, context());

    expect(result.isError).toBe(false);
    expect(result.output).toContain("运行中 3 个");
    expect(result.output).toContain("sessionId=own-1");
    expect(result.output).toContain("由你启动");
    expect(result.output).toContain("2026-12-03T10:00:00.000Z");
    expect(result.output).toContain("未读输出=有");
    expect(result.output).toContain("由子代理启动");
    expect(result.output).toContain("用户手开");
    // 已退出会话默认不入列（回看需 includeExited=true）
    expect(result.output).not.toContain("gone-1");
  });

  it("includeExited=true：追加最近 10 条已退出会话（按退出时间倒序）", async () => {
    const exited = Array.from({ length: 12 }, (_, index) =>
      record({
        sessionId: `exited-${index}`,
        name: `git-bash · ${index + 1}`,
        status: "exited",
        exitedAt: `2026-12-03T00:${String(index).padStart(2, "0")}:00.000Z`,
      })
    );
    const manager = fakeManager({ sessionsFor: () => exited });

    const result = await listTool(manager).execute(
      { includeExited: true },
      context()
    );

    expect(result.output).toContain("已退出 10 个");
    expect(result.output).toContain("sessionId=exited-11");
    expect(result.output).not.toContain("sessionId=exited-0；");
    expect(result.output).not.toContain("sessionId=exited-1；");
    // 倒序：最新的排在前
    expect(result.output.indexOf("exited-11")).toBeLessThan(
      result.output.indexOf("exited-10")
    );
  });

  it("子代理视角：主任务会话标「由主任务启动」，其他子代理标「由其他子代理启动」", async () => {
    const manager = fakeManager({
      sessionsFor: () => [
        record({ sessionId: "main-1", name: "git-bash · 1", executorId: null }),
        record({
          sessionId: "own-1",
          name: "git-bash · 2",
          executorId: "subagent-1",
        }),
        record({
          sessionId: "other-1",
          name: "git-bash · 3",
          executorId: "subagent-2",
        }),
      ],
    });

    const result = await listTool(manager).execute(
      {},
      context({ executorId: "subagent-1" })
    );

    expect(result.output).toContain("由你启动");
    expect(result.output).toContain("由主任务启动");
    expect(result.output).toContain("由其他子代理启动");
  });

  it("空任务：返回暂无会话", async () => {
    const result = await listTool(fakeManager()).execute({}, context());

    expect(result.isError).toBe(false);
    expect(result.output).toContain("暂无终端会话");
  });
});

describe("terminal_kill（工具级，fake 管理器）", () => {
  it("本任务 agent 自启会话：调用管理器 kill，输出提示快照可回看", async () => {
    const manager = fakeManager({ session: () => record() });
    const tools = createTerminalSessionTools({ manager });
    const terminalKill = tools.find((tool) => tool.name === "terminal_kill")!;

    const result = await terminalKill.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain("已发送终止信号");
    expect(manager.killed).toEqual(["session-1"]);
  });

  it("主任务兜底终止子代理遗留会话：放行（kill 监督者权限）", async () => {
    const manager = fakeManager({
      session: () => record({ executorId: "subagent-1" }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalKill = tools.find((tool) => tool.name === "terminal_kill")!;

    const result = await terminalKill.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.isError).toBe(false);
    expect(manager.killed).toEqual(["session-1"]);
  });

  it("子代理终止自己启动的会话：放行；终止其他子代理的会话：拒绝", async () => {
    const ownManager = fakeManager({
      session: () => record({ executorId: "subagent-1" }),
    });
    const ownKill = createTerminalSessionTools({ manager: ownManager }).find(
      (tool) => tool.name === "terminal_kill"
    )!;
    const ownResult = await ownKill.execute(
      { sessionId: "session-1" },
      context({ executorId: "subagent-1" })
    );

    expect(ownResult.isError).toBe(false);
    expect(ownManager.killed).toEqual(["session-1"]);

    const otherManager = fakeManager({
      session: () => record({ executorId: "subagent-2" }),
    });
    const otherKill = createTerminalSessionTools({
      manager: otherManager,
    }).find((tool) => tool.name === "terminal_kill")!;
    const otherResult = await otherKill.execute(
      { sessionId: "session-1" },
      context({ executorId: "subagent-1" })
    );

    expect(otherResult.isError).toBe(true);
    expect(otherResult.output).toContain("不是你启动的");
    expect(otherManager.killed).toEqual([]);
  });

  it("用户手开会话：中文拒绝且不触发 kill", async () => {
    const manager = fakeManager({
      session: () => record({ origin: "user", name: "git-bash · 1" }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalKill = tools.find((tool) => tool.name === "terminal_kill")!;

    const result = await terminalKill.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("用户手动创建");
    expect(manager.killed).toEqual([]);
  });

  it("其他任务会话：拒绝", async () => {
    const manager = fakeManager({
      session: () => record({ taskId: "task-other" }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalKill = tools.find((tool) => tool.name === "terminal_kill")!;

    const result = await terminalKill.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("不属于当前任务");
    expect(manager.killed).toEqual([]);
  });

  it("重复 kill 已退出会话：管理器拒绝 reason 原文透传（非幂等成功）", async () => {
    const manager = fakeManager({
      session: () => record({ status: "exited", exitCode: 0 }),
      kill: () => ({
        ok: false,
        reason: "终端会话已退出，无需终止：powershell · 1",
      }),
    });
    const tools = createTerminalSessionTools({ manager });
    const terminalKill = tools.find((tool) => tool.name === "terminal_kill")!;

    const result = await terminalKill.execute(
      { sessionId: "session-1" },
      context()
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("已退出，无需终止");
  });
});

describe("中断纪律（abort 不杀会话）", () => {
  it("spawn/write/kill 在已 abort 的上下文中短路：不触碰管理器", async () => {
    const manager = fakeManager();
    const tools = createTerminalSessionTools({ manager });
    const [spawnTerminal, terminalWrite, terminalRead, terminalKill] = tools;
    const controller = new AbortController();
    controller.abort();

    const spawnResult = await spawnTerminal!.execute(
      {},
      context({ signal: controller.signal })
    );
    const writeResult = await terminalWrite!.execute(
      { sessionId: "session-1", command: "y\n" },
      context({ signal: controller.signal })
    );
    const killResult = await terminalKill!.execute(
      { sessionId: "session-1" },
      context({ signal: controller.signal })
    );

    expect(spawnResult.output).toContain("已被用户中断");
    expect(writeResult.output).toContain("已被用户中断");
    expect(killResult.output).toContain("已被用户中断");
    expect(manager.spawned).toEqual([]);
    expect(manager.written).toEqual([]);
    expect(manager.killed).toEqual([]);
  });
});

describe("描述与策略文案（ADR 0042 票 03 路由）", () => {
  function readToolOf(tools: ReturnType<typeof createTerminalSessionTools>) {
    const tool = tools.find((item) => item.name === "terminal_read");
    if (tool === undefined) throw new Error("terminal_read 应存在");
    return tool;
  }

  function propertyDescription(
    tool: ReturnType<typeof createTerminalSessionTools>[number],
    name: string
  ): string {
    // parameters 是开放的 JSON Schema 记录，这里按工具测试需要收窄
    const properties = tool.parameters["properties"] as
      Record<string, { description?: string }> | undefined;
    const description = properties?.[name]?.description;
    if (description === undefined) {
      throw new Error(`参数 ${name} 缺少 description`);
    }
    return description;
  }

  it("terminal_read 描述说明 none / output / idle 三模式与适用场景", () => {
    const description = readToolOf(
      createTerminalSessionTools({ manager: fakeManager() })
    ).description;

    // 三种模式与各自语义
    expect(description).toContain("none");
    expect(description).toContain("output");
    expect(description).toContain("idle");
    expect(description).toContain("立即返回");
    expect(description).toContain("有新输出即返回");
    expect(description).toContain("静默 2 秒");
    expect(description).toContain("会话退出");
    // 适用场景：交互/流式 vs 会自己结束的长命令
    expect(description).toContain("交互式程序");
    expect(description).toContain("watch");
    expect(description).toContain("构建");
    expect(description).toContain("测试");
    expect(description).toContain("e2e");
    // wait=true 是兼容别名，推荐显式 waitFor
    expect(description).toContain("兼容别名");
    expect(description).toContain("waitFor");
    // 超时口径按 output / idle 分列
    expect(description).toContain("output 缺省 10 秒");
    expect(description).toContain("上限 60 秒");
    expect(description).toContain("idle 缺省 60 秒");
    expect(description).toContain("上限 600 秒");
  });

  it("terminal_read 参数描述同步三模式与分模式超时口径", () => {
    const read = readToolOf(
      createTerminalSessionTools({ manager: fakeManager() })
    );

    const waitDescription = propertyDescription(read, "wait");
    expect(waitDescription).toContain("idle");
    expect(waitDescription).toContain("兼容");

    const waitForDescription = propertyDescription(read, "waitFor");
    expect(waitForDescription).toContain("none");
    expect(waitForDescription).toContain("output");
    expect(waitForDescription).toContain("idle");
    expect(waitForDescription).toContain("交互式程序");
    expect(waitForDescription).toContain("构建");

    const timeoutDescription = propertyDescription(read, "timeoutMs");
    expect(timeoutDescription).toContain("output 缺省");
    expect(timeoutDescription).toContain("idle 缺省");
  });

  it('spawn_terminal 描述补充初始命令可用 waitFor:"idle" 等安静', () => {
    const description = spawnToolOf(
      createTerminalSessionTools({ manager: fakeManager() })
    ).description;

    expect(description).toContain("会自己结束");
    expect(description).toContain('terminal_read waitFor:"idle"');
    expect(description).toContain("安静");
  });

  it("终端策略写清路由：短命令 run_terminal_command、有限长命令 idle、交互/流式 output", () => {
    expect(TERMINAL_USAGE_POLICY).toContain("run_terminal_command");
    expect(TERMINAL_USAGE_POLICY).toContain("ls");
    expect(TERMINAL_USAGE_POLICY).toContain("cat");
    expect(TERMINAL_USAGE_POLICY).toContain('waitFor:"idle"');
    expect(TERMINAL_USAGE_POLICY).toContain('waitFor:"output"');
    expect(TERMINAL_USAGE_POLICY).toContain("构建");
    expect(TERMINAL_USAGE_POLICY).toContain("测试");
    expect(TERMINAL_USAGE_POLICY).toContain("e2e");
    expect(TERMINAL_USAGE_POLICY).toContain("交互式程序");
    expect(TERMINAL_USAGE_POLICY).toContain("watch");
    expect(TERMINAL_USAGE_POLICY).toContain("常驻服务");
    // 静默/超时只是「仍在运行」的观察，不是命令结束
    expect(TERMINAL_USAGE_POLICY).toContain("会话仍在运行");
    expect(TERMINAL_USAGE_POLICY).toContain("不代表命令结束");
    // 旧「长命令追进展带 wait=true」措辞已被路由策略替换
    expect(TERMINAL_USAGE_POLICY).not.toContain("wait=true");
  });
});

describe("createTerminalSessionTools 装配形状", () => {
  it("五件工具名称与权限类别：spawn/write 是 command、read/list 只读、kill 是 write", () => {
    const tools = createTerminalSessionTools({ manager: fakeManager() });
    expect(tools.map((tool) => [tool.name, tool.permission])).toEqual([
      ["spawn_terminal", "command"],
      ["terminal_write", "command"],
      ["terminal_read", "readonly"],
      ["terminal_kill", "write"],
      ["terminal_list", "readonly"],
    ]);
  });

  it("命令类工具的命令字段名是 command（审批门 commandOfToolInput 的提取键）", () => {
    const tools = createTerminalSessionTools({ manager: fakeManager() });
    for (const name of ["spawn_terminal", "terminal_write"]) {
      const tool = tools.find((item) => item.name === name)!;
      expect(tool.parameters.properties).toHaveProperty("command");
    }
  });

  it("spawn_terminal 描述写清与 run_terminal_command 的边界（一次性执行 vs 持续会话）", () => {
    const spawnTerminal = spawnToolOf(
      createTerminalSessionTools({ manager: fakeManager() })
    );
    expect(spawnTerminal.description).toContain("run_terminal_command");
    expect(spawnTerminal.description).toContain("不等待命令完成");
    expect(spawnTerminal.description).toContain("一次性执行");
  });

  it("终端策略写清复用优先与工作单元收尾（模型行为契约）", () => {
    expect(TERMINAL_USAGE_POLICY).toContain("terminal_list");
    expect(TERMINAL_USAGE_POLICY).toContain("复用");
    expect(TERMINAL_USAGE_POLICY).toContain("terminal_kill");
    expect(TERMINAL_USAGE_POLICY).toContain("一段终端工作");
  });
});
