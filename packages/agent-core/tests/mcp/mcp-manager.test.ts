import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { runTool } from "../../src/tools/registry";

import {
  DEFAULT_MCP_CALL_TIMEOUT_SECONDS,
  DEFAULT_MCP_CONNECT_TIMEOUT_SECONDS,
} from "../../src/task/execution-settings";
import {
  createMcpManager,
  MCP_DEFAULT_CALL_TIMEOUT_MS,
  MCP_DEFAULT_CONNECT_TIMEOUT_MS,
  type McpManager,
  type McpManagerOptions,
  type McpServerConfig,
} from "../../src/mcp/manager";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** fake MCP server 夹具的绝对路径（node 子进程直接运行） */
const FIXTURE = join(__dirname, "fixtures", "fake-mcp-server.mjs");

function fakeServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "srv-1",
    name: "fake",
    command: process.execPath,
    args: [FIXTURE],
    env: {},
    ...overrides,
  };
}

/** 收集本文件创建的 manager，测试结束后统一断开全部子进程 */
const managers: McpManager[] = [];

function newManager(
  options: Omit<McpManagerOptions, "servers"> &
    Partial<Pick<McpManagerOptions, "servers">> = {}
): McpManager {
  const manager = createMcpManager({
    servers: () => [],
    ...options,
  });
  managers.push(manager);
  return manager;
}

afterAll(async () => {
  await Promise.all(managers.map((manager) => manager.close()));
});

describe("McpManager 工具发现（连接 stdio server → listTools）", () => {
  it("启动失败的 stderr 不泄露配置凭据", async () => {
    const servers = [
      fakeServer({
        args: [FIXTURE, "die-immediately"],
        env: { FAKE_TOKEN: "fixture-private-stderr" },
      }),
    ];
    const manager = newManager({ servers: () => servers });
    const state = await manager.connect("srv-1");
    expect(state.status).toBe("failed");
    expect(state.error).not.toContain("fixture-private-stderr");
  });

  it("连接成功后发现工具，名称加 mcp_<server>_ 前缀，schema 与说明透传", async () => {
    const servers = [fakeServer()];
    const manager = newManager({ servers: () => servers });
    const state = await manager.connect("srv-1");

    expect(state.status).toBe("connected");
    expect(state.error).toBeNull();
    expect(state.tools.map((tool) => tool.name)).toEqual([
      "mcp_fake_echo",
      "mcp_fake_slow_echo",
      "mcp_fake_crash",
    ]);

    const echo = state.tools.find((tool) => tool.name === "mcp_fake_echo");
    expect(echo).toMatchObject({
      serverId: "srv-1",
      serverName: "fake",
      originalName: "echo",
      description: "回显输入文本",
    });
    expect(echo?.parameters).toEqual({
      type: "object",
      properties: { text: { type: "string", description: "要回显的文本" } },
      required: ["text"],
    });
  });

  it("发现的工具适配为 ToolDefinition：调用经 stdio 往返、结果回填", async () => {
    const manager = newManager({ servers: () => [fakeServer()] });
    await manager.connect("srv-1");

    const echo = manager.tools().find((tool) => tool.name === "mcp_fake_echo");
    expect(echo).toBeDefined();
    expect(echo?.permission).toBe("command");

    const workspace = mkdtempSync(join(tmpdir(), "codexlike-mcp-"));
    const result = await runTool(
      echo!,
      { text: "你好 MCP" },
      {
        workspacePath: workspace,
        approvalMode: "assist",
        taskId: "mcp-test",
      }
    );
    expect(result).toEqual({ output: "echo: 你好 MCP", isError: false });
  });

  it("server 名称归一化为前缀：非法字符转下划线、小写", async () => {
    const manager = newManager({
      servers: () => [fakeServer({ id: "srv-2", name: "My Server.v2" })],
    });
    const state = await manager.connect("srv-2");
    expect(state.tools.map((tool) => tool.originalName)).toContain("echo");
    expect(
      manager
        .tools()
        .map((tool) => tool.name)
        .join(" ")
    ).toContain("mcp_my_server_v2_echo");
  });
});

describe("McpManager 逐工具启停", () => {
  it("disabledTools 中的工具不出现在 tools()，其余不受影响；启停逐次解析即时生效", async () => {
    const disabled = new Set(["mcp_fake_echo"]);
    const manager = newManager({
      servers: () => [fakeServer()],
      disabledTools: () => disabled,
    });
    await manager.connect("srv-1");

    expect(
      manager
        .tools()
        .map((tool) => tool.name)
        .sort()
    ).toEqual(["mcp_fake_crash", "mcp_fake_slow_echo"]);

    // 取消禁用：下一次解析即恢复（无需重连）
    disabled.clear();
    expect(manager.tools().map((tool) => tool.name)).toContain("mcp_fake_echo");
  });

  it("两个 server 间工具撞名时后发现的跳过（注册表同名不可重复）", async () => {
    const manager = newManager({
      servers: () => [fakeServer(), fakeServer({ id: "srv-2" })],
    });
    await manager.connect("srv-1");
    await manager.connect("srv-2");

    const names = manager.tools().map((tool) => tool.name);
    expect(names.filter((name) => name === "mcp_fake_echo")).toHaveLength(1);
  });
});

describe("McpManager 韧性：崩溃/超时/启动失败不拖垮调用方", () => {
  it("server 进程崩溃后调用返回中文错误；下一次调用惰性自动重连成功", async () => {
    const manager = newManager({ servers: () => [fakeServer()] });
    await manager.connect("srv-1");

    const crash = manager
      .tools()
      .find((tool) => tool.name === "mcp_fake_crash")!;
    const crashed = await runTool(
      crash,
      {},
      { workspacePath: tmpdir(), taskId: "mcp-test", approvalMode: "assist" }
    );
    expect(crashed.isError).toBe(true);
    expect(crashed.output).toContain("mcp_fake_crash");
    expect(crashed.output).toMatch(/失败|退出|断开/);

    // 进程死掉后状态可见
    await wait(200);
    const state = manager.states().find((item) => item.serverId === "srv-1");
    expect(state?.status).toBe("disconnected");

    // 惰性自动重连：再次调用 echo 自动重建连接并成功
    const echo = manager.tools().find((tool) => tool.name === "mcp_fake_echo");
    expect(echo).toBeDefined();
    const recovered = await runTool(
      echo!,
      { text: "重连成功" },
      {
        workspacePath: tmpdir(),
        approvalMode: "assist",
        taskId: "mcp-test",
      }
    );
    expect(recovered).toEqual({ output: "echo: 重连成功", isError: false });
  });

  it("调用超时返回中文超时错误（不无限等待）", async () => {
    const manager = newManager({
      servers: () => [fakeServer()],
      callTimeoutMs: 300,
    });
    await manager.connect("srv-1");

    const slow = manager
      .tools()
      .find((tool) => tool.name === "mcp_fake_slow_echo")!;
    const result = await runTool(
      slow,
      { text: "慢", delayMs: 10_000 },
      { workspacePath: tmpdir(), taskId: "mcp-test", approvalMode: "assist" }
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("超时");
  });

  it("命令不存在：connect 返回 failed 状态 + 中文原因（不抛出）", async () => {
    const manager = newManager({
      servers: () => [fakeServer({ command: "definitely-not-exist-cmd-xyz" })],
    });
    const state = await manager.connect("srv-1");
    expect(state.status).toBe("failed");
    expect(state.error).toContain("definitely-not-exist-cmd-xyz");
    expect(manager.tools()).toEqual([]);
  });

  it("server 启动即退出（die-immediately）：connect 失败且中文可读，附 server 自己的 stderr", async () => {
    const manager = newManager({
      servers: () => [fakeServer({ args: [FIXTURE, "die-immediately"] })],
    });
    const state = await manager.connect("srv-1");
    expect(state.status).toBe("failed");
    expect(state.error).toMatch(/连接失败|启动失败/);
    // server 崩溃原因在 stderr 里；只报「Connection closed」等于没有诊断信息
    expect(state.error).toContain("fake-mcp-server: 启动即退出");
  });

  it("disconnect 后工具不再提供；states 反映 disconnected", async () => {
    const manager = newManager({ servers: () => [fakeServer()] });
    await manager.connect("srv-1");
    await manager.disconnect("srv-1");

    expect(manager.tools()).toEqual([]);
    expect(manager.states()[0]).toMatchObject({
      serverId: "srv-1",
      status: "disconnected",
    });
  });
});

describe("McpManager 并发生命周期（真实 stdio）", () => {
  const fixtures: { directory: string; manager: McpManager }[] = [];
  const context = {
    workspacePath: tmpdir(),
    taskId: "mcp-lifecycle",
    approvalMode: "assist" as const,
  };

  function recordedPids(directory: string, phase = "started"): number[] {
    return readdirSync(directory)
      .filter((name) => name.endsWith(`.${phase}`))
      .map((name) => Number(name.split(".")[0]));
  }

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  }

  async function until(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("等待 fake stdio 状态超时");
      await wait(10);
    }
  }

  function lifecycle() {
    const directory = mkdtempSync(join(tmpdir(), "codexlike-mcp-lifecycle-"));
    const servers = [
      fakeServer({ env: { FAKE_MCP_LIFECYCLE_DIR: directory } }),
    ];
    const manager = newManager({ servers: () => servers });
    fixtures.push({ directory, manager });
    return { directory, manager, servers };
  }

  afterEach(async () => {
    for (const { directory, manager } of fixtures.splice(0)) {
      writeFileSync(join(directory, "release"), "release");
      await manager.close();
      // 不能按名称杀进程：只处理该测试夹具记录的 PID，红测泄漏也不留残进程。
      for (const pid of recordedPids(directory)) {
        if (alive(pid)) process.kill(pid, "SIGKILL");
      }
      await until(() => recordedPids(directory).every((pid) => !alive(pid)));
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("并发显式 connect 共用发现中的连接，重复重连也只保留一个进程", async () => {
    const { directory, manager } = lifecycle();
    writeFileSync(join(directory, "hold"), "hold");
    const first = manager.connect("srv-1");
    await until(() => recordedPids(directory, "listing").length === 1);
    const second = manager.connect("srv-1");
    const third = manager.connect("srv-1");
    writeFileSync(join(directory, "release"), "release");
    const states = await Promise.all([first, second, third]);

    expect(states.map((state) => state.status)).toEqual([
      "connected",
      "connected",
      "connected",
    ]);
    expect(recordedPids(directory)).toHaveLength(1);
    await Promise.all([manager.connect("srv-1"), manager.connect("srv-1")]);
    expect(recordedPids(directory)).toHaveLength(2);
    expect(recordedPids(directory).filter(alive)).toHaveLength(1);
    await manager.close();
    expect(recordedPids(directory).filter(alive)).toEqual([]);
  });

  it.each(["disconnect", "close", "remove", "retire"] as const)(
    "%s 在发现进行中生效：迟到连接不能复活，仍可显式重新连接",
    async (operation) => {
      const { directory, manager, servers } = lifecycle();
      writeFileSync(join(directory, "hold"), "hold");
      const pending = manager.connect("srv-1");
      await until(() => recordedPids(directory, "listing").length === 1);
      const config = servers[0]!;
      if (operation === "remove") servers.splice(0);
      const closing =
        operation === "close"
          ? manager.close()
          : operation === "retire"
            ? manager.retire("srv-1")
            : manager.disconnect("srv-1");
      writeFileSync(join(directory, "release"), "release");
      await closing;
      const state = await pending;

      expect(state.status).not.toBe("connected");
      expect(manager.tools()).toEqual([]);
      expect(recordedPids(directory).filter(alive)).toEqual([]);
      if (operation === "remove") servers.push(config);
      expect(manager.states()[0]?.status).toBe("disconnected");
      expect((await manager.connect("srv-1")).status).toBe("connected");
      await manager.close();
      expect(recordedPids(directory).filter(alive)).toEqual([]);
    }
  );

  it.each(["disconnect", "close", "retire"] as const)(
    "%s 后缓存的工具不能惰性复活连接",
    async (operation) => {
      const { directory, manager } = lifecycle();
      await manager.connect("srv-1");
      const echo = manager
        .tools()
        .find((tool) => tool.name === "mcp_fake_echo")!;
      if (operation === "close") await manager.close();
      else if (operation === "retire") await manager.retire("srv-1");
      else await manager.disconnect("srv-1");

      const result = await echo.execute({ text: "late" }, context);

      expect(result.isError).toBe(true);
      expect(manager.tools()).toEqual([]);
      expect(manager.states()[0]?.status).toBe("disconnected");
      expect(recordedPids(directory)).toHaveLength(1);
      expect(recordedPids(directory).filter(alive)).toEqual([]);
    }
  );

  it("崩溃后并发调用共享一个重连进程，close 回收全部 PID", async () => {
    const { directory, manager } = lifecycle();
    await manager.connect("srv-1");
    const echo = manager.tools().find((tool) => tool.name === "mcp_fake_echo")!;
    const crash = manager
      .tools()
      .find((tool) => tool.name === "mcp_fake_crash")!;
    await crash.execute({}, context);
    await until(() => manager.states()[0]?.status === "disconnected");

    const results = await Promise.all(
      [1, 2, 3].map(() => echo.execute({ text: "pid" }, context))
    );
    await manager.close();

    expect(results.every((result) => !result.isError)).toBe(true);
    expect(new Set(results.map((result) => result.output)).size).toBe(1);
    expect(recordedPids(directory)).toHaveLength(2);
    expect(recordedPids(directory).filter(alive)).toEqual([]);
  });
});

describe("McpManager 超时注入（执行设置票 07）：函数形态逐次解析", () => {
  it("callTimeoutMs 函数形态生效：慢调用在注入的超时内被掐断", async () => {
    const manager = newManager({
      servers: () => [fakeServer()],
      callTimeoutMs: () => 300,
    });
    await manager.connect("srv-1");

    const slow = manager
      .tools()
      .find((tool) => tool.name === "mcp_fake_slow_echo")!;
    const result = await runTool(
      slow,
      { text: "慢", delayMs: 10_000 },
      { workspacePath: tmpdir(), taskId: "mcp-test", approvalMode: "assist" }
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("超时");
  });

  it("调用超时逐次解析：同一 manager 两次调用各读当时值（无创建时快照）", async () => {
    let callTimeoutMs = 300;
    const manager = newManager({
      servers: () => [fakeServer()],
      callTimeoutMs: () => callTimeoutMs,
    });
    await manager.connect("srv-1");

    const slow = manager
      .tools()
      .find((tool) => tool.name === "mcp_fake_slow_echo")!;
    const timedOut = await runTool(
      slow,
      { text: "慢", delayMs: 10_000 },
      { workspacePath: tmpdir(), taskId: "mcp-test", approvalMode: "assist" }
    );
    expect(timedOut.isError).toBe(true);

    // 设置页调大超时后，下一次调用按新值执行（调用超时不破坏连接）
    callTimeoutMs = 5_000;
    const recovered = await runTool(
      slow,
      { text: "恢复", delayMs: 300 },
      { workspacePath: tmpdir(), taskId: "mcp-test", approvalMode: "assist" }
    );
    expect(recovered).toEqual({ output: "echo: 恢复", isError: false });
  });

  it("解析结果非正有限数回退默认 30s（防宿主注入非法值，与终端 TimeoutOption 同构）", async () => {
    const manager = newManager({
      servers: () => [fakeServer()],
      callTimeoutMs: () => Number.NaN,
    });
    await manager.connect("srv-1");

    const slow = manager
      .tools()
      .find((tool) => tool.name === "mcp_fake_slow_echo")!;
    // 默认 30s 足够 300ms 的慢调用完成
    const result = await runTool(
      slow,
      { text: "默认", delayMs: 300 },
      { workspacePath: tmpdir(), taskId: "mcp-test", approvalMode: "assist" }
    );
    expect(result).toEqual({ output: "echo: 默认", isError: false });
  });

  it("connectTimeoutMs 函数形态逐次解析：小超时连接失败，调大后重连成功", async () => {
    let connectTimeoutMs = 300;
    const manager = newManager({
      servers: () => [
        fakeServer({
          env: { FAKE_MCP_LIST_TOOLS_DELAY_MS: "800" },
        }),
      ],
      connectTimeoutMs: () => connectTimeoutMs,
    });

    // tools/list 被 server 延迟 800ms，300ms 连接超时掐断（连接失败不抛）
    const failed = await manager.connect("srv-1");
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("连接超时");

    // 调大后下一次连接（重连语义）按新值执行
    connectTimeoutMs = 5_000;
    const recovered = await manager.connect("srv-1");
    expect(recovered.status).toBe("connected");
    expect(recovered.tools.map((tool) => tool.originalName)).toContain("echo");
  });

  it("默认值 30s/15s 硬约束：毫秒常量从秒常量同源派生（对外毫秒语义不变）", async () => {
    expect(MCP_DEFAULT_CALL_TIMEOUT_MS).toBe(30_000);
    expect(MCP_DEFAULT_CONNECT_TIMEOUT_MS).toBe(15_000);
    expect(MCP_DEFAULT_CALL_TIMEOUT_MS).toBe(
      DEFAULT_MCP_CALL_TIMEOUT_SECONDS * 1000
    );
    expect(MCP_DEFAULT_CONNECT_TIMEOUT_MS).toBe(
      DEFAULT_MCP_CONNECT_TIMEOUT_SECONDS * 1000
    );
  });
});
