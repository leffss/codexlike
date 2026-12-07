import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { APICallError } from "ai";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createWriteFileTool } from "../../src/tools/write-file";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ToolDefinition } from "../../src/tools/types";
import type { InteractionRecord } from "../../src/interaction/types";
import { describe, expect, it, vi } from "vitest";

import { createInteractionController } from "../../src/interaction/controller";
import { createTaskManager } from "../../src/task/manager";
import { createSqliteTaskStore } from "../../src/task/persistence";
import type { TaskEvent } from "../../src/task/types";
import type { ProviderProfile } from "../../src/provider/provider-profile";

const profile: ProviderProfile = {
  id: "test",
  name: "测试",
  baseURL: "https://example.com/v1",
  apiKey: "test",
  models: [{ id: "test" }],
};
const questions = [
  {
    id: "target",
    header: "目标",
    question: "选择目标环境？",
    multiSelect: true,
    options: [
      { id: "dev", label: "开发环境" },
      { id: "prod", label: "生产环境" },
    ],
  },
];
const answer = {
  kind: "questions",
  answers: [
    {
      questionId: "target",
      status: "answered",
      selectedOptionIds: ["dev"],
      text: "仅本地",
    },
  ],
};
type Call = { toolCallId: string; toolName: string; input: unknown };
function stream(calls: Call[] | string) {
  return {
    stream: new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        if (typeof calls === "string") {
          controller.enqueue({ type: "text-start", id: "text" });
          controller.enqueue({ type: "text-delta", id: "text", delta: calls });
          controller.enqueue({ type: "text-end", id: "text" });
        } else {
          for (const call of calls)
            controller.enqueue({
              type: "tool-call",
              ...call,
              input: JSON.stringify(call.input),
            });
        }
        controller.enqueue({
          type: "finish",
          finishReason: {
            unified: typeof calls === "string" ? "stop" : "tool-calls",
            raw: undefined,
          },
          usage: {
            inputTokens: {
              total: 1,
              noCache: undefined,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 1, text: undefined, reasoning: undefined },
          },
        });
        controller.close();
      },
    }),
  };
}
function modelFor(...steps: (Call[] | string)[]) {
  let index = 0;
  return new MockLanguageModelV4({
    doStream: async () => stream(steps[Math.min(index++, steps.length - 1)]!),
  });
}
const ask: Call = {
  toolCallId: "model-call",
  toolName: "ask_user_question",
  input: { questions },
};
async function collect(iterable: AsyncIterable<TaskEvent>) {
  const events: TaskEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe("用户交互公开 seam", () => {
  it.each(["settle", "waiting"] as const)(
    "R1：AbortSignal 期间 %s 单次故障不抛 uncaught、不执行工具且结束后可再次发送",
    async (fault) => {
      const store = createSqliteTaskStore(":memory:");
      let fail = false;
      let executed = 0;
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown) => {
        uncaught.push(error);
      };
      process.on("uncaughtExceptionMonitor", onUncaught);
      const model = modelFor(
        [{ toolCallId: "write", toolName: "write", input: {} }],
        "下一轮完成"
      );
      const task = createTaskManager({
        persistence: {
          ...store,
          settleInteraction(...args) {
            if (fail && fault === "settle") {
              fail = false;
              throw new Error("abort 结算保存失败");
            }
            return store.settleInteraction(...args);
          },
          updateTask(...args) {
            if (fail && fault === "waiting" && args[1].status === "streaming") {
              fail = false;
              throw new Error("abort 后置状态保存失败");
            }
            store.updateTask(...args);
          },
        },
        languageModelFor: () => model,
        tools: [
          {
            name: "write",
            description: "受审批的副作用",
            permission: "write",
            parameters: { type: "object" },
            async execute() {
              executed++;
              return { output: "不应执行", isError: false };
            },
          },
        ],
      }).create({ workspacePath: "C:/work", approvalMode: "ask" });
      const abort = new AbortController();
      const events: TaskEvent[] = [];
      let completed = false;
      let failure: unknown;
      const running = (async () => {
        for await (const event of task.sendMessage({
          text: "等待审批后中断",
          profile,
          signal: abort.signal,
        })) {
          events.push(event);
          if (event.type === "interaction-request") {
            fail = true;
            abort.abort();
            expect(
              task.respondInteraction(event.interaction.request.id, {
                kind: "approval",
                decision: "approve",
                scope: "task",
              })
            ).toBe(false);
          }
        }
      })().then(
        () => {
          completed = true;
        },
        (error) => {
          failure = error;
          completed = true;
        }
      );
      try {
        await vi.waitFor(() => expect(completed).toBe(true), { timeout: 500 });
        await running;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(uncaught).toEqual([]);
        expect(failure).toBeUndefined();
        expect(executed).toBe(0);
        expect(events.at(-1)?.type).toBe("assistant-aborted");
        expect(task.pendingInteractions).toEqual([]);
        expect(task.record.status).toBe("idle");
        expect(task.record.autoApprove).toBe(false);
        expect(store.listInteractions(task.id)[0]?.response).toBeNull();
        expect(model.doStreamCalls).toHaveLength(1);
        expect(
          (await collect(task.sendMessage({ text: "下一轮", profile }))).at(-1)
            ?.type
        ).toBe("assistant-done");
      } finally {
        process.removeListener("uncaughtExceptionMonitor", onUncaught);
        store.close();
      }
    }
  );

  it.each(["approve", "reject", "questions"] as const)(
    "F19：%s 结算后任务状态写失败仍唤醒执行，停止与后续发送可完成",
    async (decision) => {
      const store = createSqliteTaskStore(":memory:");
      let failStatus = false;
      let executed = 0;
      const model = modelFor(
        decision === "questions"
          ? [ask]
          : [{ toolCallId: "write", toolName: "write", input: {} }],
        "本轮完成",
        "后续完成"
      );
      const manager = createTaskManager({
        persistence: {
          ...store,
          updateTask(...args) {
            if (failStatus && args[1].status === "streaming") {
              failStatus = false;
              throw new Error("结算后状态写失败");
            }
            store.updateTask(...args);
          },
        },
        languageModelFor: () => model,
        tools: [
          {
            name: "write",
            description: "受审批的写入",
            permission: "write",
            parameters: { type: "object" },
            async execute() {
              executed++;
              return { output: "完成", isError: false };
            },
          },
        ],
      });
      const task = manager.create({
        workspacePath: "C:/work",
        approvalMode: "ask",
      });
      const iterator = task
        .sendMessage({ text: "开始", profile })
        [Symbol.asyncIterator]();
      try {
        let id = "";
        for (
          let next = await iterator.next();
          !next.done;
          next = await iterator.next()
        ) {
          if (next.value.type === "interaction-request") {
            id = next.value.interaction.request.id;
            break;
          }
        }
        expect(id).not.toBe("");
        failStatus = true;
        expect(() =>
          task.respondInteraction(
            id,
            decision === "questions"
              ? answer
              : {
                  kind: "approval",
                  decision,
                }
          )
        ).toThrow("结算后状态写失败");
        expect(store.listInteractions(task.id)[0]?.status).toBe("resolved");
        expect(task.pendingInteractions).toEqual([]);
        const completed: TaskEvent[] = [];
        const draining = (async () => {
          for (
            let next = await iterator.next();
            !next.done;
            next = await iterator.next()
          )
            completed.push(next.value);
        })();
        await vi.waitFor(
          () => expect(completed.at(-1)?.type).toBe("assistant-done"),
          { timeout: 500 }
        );
        await draining;
        expect(executed).toBe(decision === "approve" ? 1 : 0);
        task.cancelInteractions("停止已完成轮");
        const next = await collect(task.sendMessage({ text: "继续", profile }));
        expect(next.at(-1)?.type).toBe("assistant-done");
        expect(task.record.status).toBe("idle");
        if (decision === "questions")
          expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).toContain(
            "仅本地"
          );
      } finally {
        store.close();
      }
    }
  );

  it.each(["autoApproved", "waiting", "emit"] as const)(
    "F19：批量授权提交后 %s 通知失败仍唤醒全部已结算 waiter",
    async (fault) => {
      const store = createSqliteTaskStore(":memory:");
      const task = createTaskManager({ persistence: store }).create({
        workspacePath: "C:/work",
      });
      let committed = false;
      const fail = (point: typeof fault) => {
        if (committed && point === fault)
          throw new Error(`后置通知失败：${point}`);
      };
      const controller = createInteractionController({
        persistence: store,
        now: () => "2026-11-18T00:00:00.000Z",
        answered() {},
        autoApproved() {
          fail("autoApproved");
        },
        waiting() {
          fail("waiting");
        },
        emit() {
          fail("emit");
        },
      });
      const resolved: string[] = [];
      const promises = ["a", "b"].map((id) =>
        controller
          .request({
            id,
            taskId: task.id,
            turnId: "turn",
            toolCallId: `host-${id}`,
            kind: "approval",
            source: { kind: "main" },
            createdAt: "2026-11-18",
            toolName: "write",
            command: "write",
            commandWord: "write",
          })
          .then((record) => {
            resolved.push(record.request.id);
            return record;
          })
      );
      try {
        committed = true;
        expect(() =>
          controller.respond("a", {
            kind: "approval",
            decision: "approve",
            scope: "task",
          })
        ).toThrow("后置通知失败");
        expect(controller.pending).toEqual([]);
        expect(
          store.listInteractions(task.id).map((record) => record.status)
        ).toEqual(["resolved", "resolved"]);
        await vi.waitFor(() => expect(resolved).toEqual(["a", "b"]), {
          timeout: 500,
        });
        expect(
          (await Promise.all(promises)).every(
            (record) => record.response?.kind === "approval"
          )
        ).toBe(true);
      } finally {
        store.close();
      }
    }
  );

  it.each(["false", "throw"] as const)(
    "F19：settleInteraction %s 保留 waiter 与中断通道",
    async (failure) => {
      const store = createSqliteTaskStore(":memory:");
      const task = createTaskManager({ persistence: store }).create({
        workspacePath: "C:/work",
      });
      let fail = true;
      const controller = createInteractionController({
        persistence: {
          ...store,
          settleInteraction(...args) {
            if (!fail) return store.settleInteraction(...args);
            if (failure === "throw") throw new Error("结算保存失败");
            return false;
          },
        },
        now: () => "2026-11-18",
        waiting() {},
        answered() {},
        emit() {},
      });
      const abort = new AbortController();
      let settled = false;
      const pending = controller
        .request(
          {
            id: "request",
            taskId: task.id,
            turnId: "turn",
            toolCallId: "host-call",
            kind: "approval",
            source: { kind: "main" },
            createdAt: "2026-11-18",
            toolName: "write",
            command: "write",
            commandWord: "write",
          },
          abort.signal
        )
        .then((record) => {
          settled = true;
          return record;
        });
      try {
        const respond = () =>
          controller.respond("request", {
            kind: "approval",
            decision: "approve",
          });
        if (failure === "throw") expect(respond).toThrow("结算保存失败");
        else expect(respond()).toBe(false);
        await Promise.resolve();
        expect(settled).toBe(false);
        expect(controller.pending).toHaveLength(1);
        expect(store.listInteractions(task.id)[0]?.status).toBe("pending");
        fail = false;
        abort.abort();
        expect((await pending).status).toBe("cancelled");
        expect(controller.pending).toEqual([]);
      } finally {
        store.close();
      }
    }
  );

  it.each(["answered", "emit"] as const)(
    "F19：单次问答结算后 %s 失败仍返回已保存答案",
    async (fault) => {
      const store = createSqliteTaskStore(":memory:");
      const task = createTaskManager({ persistence: store }).create({
        workspacePath: "C:/work",
      });
      store.insertMessage({
        id: "turn",
        taskId: task.id,
        role: "user",
        content: "选择",
        createdAt: "2026-11-18",
      });
      const controller = createInteractionController({
        persistence: store,
        now: () => "2026-11-18",
        waiting() {},
        answered() {
          if (fault === "answered") throw new Error("回答通知失败");
        },
        emit(event) {
          if (event.type === "interaction-resolved" && fault === "emit")
            throw new Error("事件通知失败");
        },
      });
      const pending = controller.request({
        id: "request",
        taskId: task.id,
        turnId: "turn",
        toolCallId: "host-call",
        kind: "questions",
        questions,
        source: { kind: "main" },
        createdAt: "2026-11-18",
      });
      try {
        expect(() => controller.respond("request", answer)).toThrow("通知失败");
        expect((await pending).response).toEqual(answer);
        expect(store.listMessages(task.id)[0]?.questionAnswers).toHaveLength(1);
        expect(controller.pending).toEqual([]);
      } finally {
        store.close();
      }
    }
  );

  it("F19：关闭迭代器时取消已结算但状态写失败，仍释放 busy 允许再次发送", async () => {
    const store = createSqliteTaskStore(":memory:");
    let failStatus = false;
    const model = modelFor([ask], "后续完成");
    const task = createTaskManager({
      persistence: {
        ...store,
        updateTask(...args) {
          if (failStatus && args[1].status === "streaming") {
            failStatus = false;
            throw new Error("取消后状态写失败");
          }
          store.updateTask(...args);
        },
      },
      languageModelFor: () => model,
    }).create({ workspacePath: "C:/work" });
    try {
      const iterator = task
        .sendMessage({ text: "等待回答", profile })
        [Symbol.asyncIterator]();
      for (
        let next = await iterator.next();
        !next.done;
        next = await iterator.next()
      ) {
        if (next.value.type === "interaction-request") break;
      }
      failStatus = true;
      await expect(iterator.return?.()).rejects.toThrow("取消后状态写失败");
      expect(store.listInteractions(task.id)[0]?.status).toBe("cancelled");
      expect(task.pendingInteractions).toEqual([]);
      const next = await collect(
        task.sendMessage({ text: "再次发送", profile })
      );
      expect(next.at(-1)?.type).toBe("assistant-done");
    } finally {
      store.close();
    }
  });

  it("F19：停止时首个取消通知失败仍取消全部等待并中断本轮，不再请求模型", async () => {
    const store = createSqliteTaskStore(":memory:");
    let failStatus = false;
    const main = modelFor(
      [
        {
          toolCallId: "delegate",
          toolName: "spawn_subagent",
          input: { task: "子代理问答" },
        },
        ask,
      ],
      "后续完成"
    );
    const sub = modelFor([ask], "不应请求");
    const task = createTaskManager({
      persistence: {
        ...store,
        updateTask(...args) {
          if (
            failStatus &&
            (args[1].status === "streaming" ||
              args[1].status === "waiting-user")
          ) {
            failStatus = false;
            throw new Error("取消通知状态写失败");
          }
          store.updateTask(...args);
        },
      },
      languageModelFor: () => main,
      subagents: {
        tools: [],
        languageModelFor: () => sub,
        settings: () => ({ maxConcurrent: 1 }),
        resolveModel: async () => ({ profile, model: profile.models[0]!.id }),
      },
    }).create({ workspacePath: "C:/work" });
    try {
      let requests = 0;
      for await (const event of task.sendMessage({
        text: "并行等待",
        profile,
      })) {
        if (event.type === "interaction-request" && ++requests === 2) {
          failStatus = true;
          expect(() => task.cancelInteractions("用户停止")).toThrow(
            "取消通知状态写失败"
          );
          expect(task.pendingInteractions).toEqual([]);
        }
      }
      expect(
        store.listInteractions(task.id).map((record) => record.status)
      ).toEqual(["cancelled", "cancelled"]);
      expect(main.doStreamCalls).toHaveLength(1);
      expect(sub.doStreamCalls).toHaveLength(1);
      expect(
        (await collect(task.sendMessage({ text: "再次发送", profile }))).at(-1)
          ?.type
      ).toBe("assistant-done");
    } finally {
      store.close();
    }
  });

  it("任务授权与全部当前审批同事务落库，失败回滚且不处理问答或其他任务", () => {
    const directory = mkdtempSync(join(tmpdir(), "approval-atomic-"));
    const path = join(directory, "task.db");
    const store = createSqliteTaskStore(path);
    const manager = createTaskManager({ persistence: store });
    const task = manager.create({ workspacePath: "C:/work" });
    const other = manager.create({ workspacePath: "C:/other" });
    const pending = (id: string, taskId = task.id): InteractionRecord => ({
      request: {
        id,
        taskId,
        turnId: "turn",
        toolCallId: id,
        source: { kind: "main" },
        createdAt: "2026-01-01",
        kind: "approval",
        toolName: "write",
        command: "write",
        commandWord: "write",
      },
      status: "pending",
      response: null,
      resolvedAt: null,
      cancelReason: null,
    });
    store.insertInteraction(pending("a"));
    store.insertInteraction(pending("b"));
    store.insertInteraction({
      ...pending("q"),
      request: { ...pending("q").request, kind: "questions", questions },
    });
    store.insertInteraction(pending("other", other.id));
    const raw = new DatabaseSync(path);
    raw.exec(
      `CREATE TRIGGER fail_batch BEFORE UPDATE ON interactions WHEN OLD.id = 'b' BEGIN SELECT RAISE(ABORT, '批量失败'); END;`
    );
    expect(() =>
      store.approveTaskInteraction(task.id, "a", "2026-01-02")
    ).toThrow("批量失败");
    expect(store.listTasks().find((s) => s.id === task.id)?.autoApprove).toBe(
      false
    );
    expect(store.listInteractions(task.id).map((i) => i.status)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
    raw.exec("DROP TRIGGER fail_batch");
    expect(
      store.approveTaskInteraction(task.id, "other", "2026-01-02")
    ).toBeNull();
    expect(store.approveTaskInteraction(task.id, "q", "2026-01-02")).toBeNull();
    const settled = store.approveTaskInteraction(task.id, "a", "2026-01-02");
    expect(settled?.map((i) => i.response)).toEqual([
      { kind: "approval", decision: "approve", scope: "task" },
      { kind: "approval", decision: "approve", scope: "task" },
    ]);
    expect(store.listTasks().find((s) => s.id === task.id)?.autoApprove).toBe(
      true
    );
    expect(store.listInteractions(task.id)[2]?.status).toBe("pending");
    expect(store.listInteractions(other.id)[0]?.status).toBe("pending");
    store.updateTask(task.id, { autoApprove: false });
    expect(store.approveTaskInteraction(task.id, "a", "2026-01-03")).toBeNull();
    expect(store.listTasks().find((s) => s.id === task.id)?.autoApprove).toBe(
      false
    );
    raw.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  it("控制器先持久化再批量更新内存和事件，失败不唤醒且审批并发入队不遗漏", async () => {
    const store = createSqliteTaskStore(":memory:");
    const task = createTaskManager({ persistence: store }).create({
      workspacePath: "C:/work",
    });
    let fail = true;
    let autoApprove = false;
    const seen: string[] = [];
    const controller = createInteractionController({
      persistence: {
        ...store,
        approveTaskInteraction(...args) {
          if (fail) throw new Error("保存失败");
          return store.approveTaskInteraction(...args);
        },
      },
      now: () => "2026-01-02",
      waiting() {},
      answered() {},
      autoApprove: () => autoApprove,
      autoApproved() {
        expect(store.listTasks()[0]?.autoApprove).toBe(true);
        autoApprove = true;
        seen.push("authorized");
      },
      emit(event) {
        if (event.type === "interaction-resolved") {
          expect(autoApprove).toBe(true);
          seen.push(event.interaction.request.id);
        }
      },
    });
    const request = (id: string) => ({
      kind: "approval" as const,
      id,
      taskId: task.id,
      turnId: "turn",
      toolCallId: id,
      source: { kind: "main" as const },
      createdAt: "2026-01-01",
      toolName: "write",
      command: "write",
      commandWord: "write",
    });
    const a = controller.request(request("a"));
    const b = controller.request({
      ...request("b"),
      source: { kind: "subagent", subagentId: "sub", task: "写入" },
    });
    const q = controller.request({
      ...request("q"),
      kind: "questions",
      questions,
    });
    for (const input of [
      { kind: "approval", decision: "reject", scope: "task" },
      { kind: "approval", decision: "approve", scope: "bad" },
    ]) {
      expect(() => controller.respond("a", input)).toThrow();
    }
    const grant = { kind: "approval", decision: "approve", scope: "task" };
    expect(() => controller.respond("a", grant)).toThrow("保存失败");
    expect(autoApprove).toBe(false);
    expect(seen).toEqual([]);
    expect(controller.pending).toHaveLength(3);
    fail = false;
    expect(controller.respond("a", grant)).toBe(true);
    expect(controller.respond("a", grant)).toBe(false);
    expect(controller.pending.map((r) => r.request.id)).toEqual(["q"]);
    expect(seen).toEqual(["authorized", "a", "b"]);
    expect((await a).response).toEqual(grant);
    expect((await b).response).toEqual(grant);
    // 即使审批门先读到 false、随后授权再入队，也必须立即结算。
    expect((await controller.request(request("late"))).response).toEqual(grant);
    controller.cancel("结束");
    expect((await q).status).toBe("cancelled");
    store.close();
  });
  it("有效审批开启任务授权：当前轮后续与后轮自动批准，撤销即时恢复询问且不改变工具路径模式", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const modes: unknown[] = [];
    const tool: ToolDefinition = {
      name: "write",
      permission: "write",
      description: "写入",
      parameters: { type: "object" },
      async execute(_input, context) {
        modes.push(context.approvalMode);
        return { output: "完成", isError: false };
      },
    };
    const call = (id: string): Call => ({
      toolCallId: id,
      toolName: "write",
      input: {},
    });
    const model = modelFor(
      [call("a"), call("b")],
      "完成",
      [call("c")],
      "完成",
      [call("d"), call("e")],
      "完成"
    );
    const manager = createTaskManager({
      persistence,
      tools: [tool],
      languageModelFor: () => model,
    });
    const task = manager.create({
      workspacePath: "C:/work",
      approvalMode: "ask",
    });
    expect(task.record.autoApprove).toBe(false);
    const events: TaskEvent[] = [];
    let firstId = "";
    for await (const event of task.sendMessage({ text: "开始", profile })) {
      events.push(event);
      if (event.type === "interaction-request") {
        firstId = event.interaction.request.id;
        expect(
          task.respondInteraction(firstId, {
            kind: "approval",
            decision: "approve",
            scope: "task",
          })
        ).toBe(true);
        expect(task.record.autoApprove).toBe(true);
      }
    }
    expect(events.filter((e) => e.type === "interaction-request")).toHaveLength(
      1
    );
    expect(events.find((e) => e.type === "task-auto-approve-changed")).toEqual({
      type: "task-auto-approve-changed",
      taskId: task.id,
      autoApprove: true,
    });
    expect(
      (await collect(task.sendMessage({ text: "后轮", profile }))).some(
        (e) => e.type === "interaction-request"
      )
    ).toBe(false);
    expect(manager.revokeAutoApprove(task.id).autoApprove).toBe(false);
    expect(
      task.respondInteraction(firstId, {
        kind: "approval",
        decision: "approve",
        scope: "task",
      })
    ).toBe(false);
    expect(task.record.autoApprove).toBe(false);
    let count = 0;
    for await (const event of task.sendMessage({
      text: "撤销后",
      profile,
    })) {
      if (event.type === "interaction-request") {
        count++;
        task.respondInteraction(event.interaction.request.id, {
          kind: "approval",
          decision: "approve",
          scope: "once",
        });
      }
    }
    expect(count).toBe(2);
    expect(modes).toEqual(["ask", "ask", "ask", "ask", "ask"]);
    expect(persistence.listApprovals(task.id)).toEqual([]);
    persistence.close();
  });
  it("主子代理排队审批全部放行而问答仍等待，实时授权不改变本轮冻结模式", async () => {
    const store = createSqliteTaskStore(":memory:");
    const modes: unknown[] = [];
    const write: ToolDefinition = {
      name: "write",
      permission: "write",
      description: "写入",
      parameters: { type: "object" },
      async execute(_input, context) {
        modes.push(context.approvalMode);
        return { output: "完成", isError: false };
      },
    };
    const call = (id: string): Call => ({
      toolName: "write",
      toolCallId: id,
      input: {},
    });
    const main = modelFor(
      [
        ...["写入一", "写入二", "问答"].map((task) => ({
          toolName: "spawn_subagent",
          toolCallId: task,
          input: { task },
        })),
        call("main-a"),
        call("main-b"),
      ],
      "汇总"
    );
    const sub = new MockLanguageModelV4({
      doStream: async (options) => {
        const prompt = JSON.stringify(options.prompt);
        if (options.prompt.some((m) => m.role === "tool"))
          return stream("完成");
        // 协议 ID 仅区分脚本调用；持久记录与交互使用运行时独立生成的宿主 ID。
        return stream(
          prompt.includes("问答")
            ? [ask]
            : prompt.includes("写入一")
              ? [call("sub-a1"), call("sub-b1")]
              : [call("sub-a2"), call("sub-b2")]
        );
      },
    });
    const manager = createTaskManager({
      persistence: store,
      tools: [write],
      languageModelFor: () => main,
      subagents: {
        tools: [write],
        languageModelFor: () => sub,
        settings: () => ({ maxConcurrent: 3 }),
        resolveModel: async () => ({
          profile,
          model: profile.models[0]!.id,
        }),
      },
    });
    const task = manager.create({
      workspacePath: "C:/work",
      approvalMode: "ask",
    });
    let count = 0;
    for await (const event of task.sendMessage({ text: "并行", profile })) {
      if (event.type === "interaction-request" && ++count === 4) {
        const pending = task.pendingInteractions;
        expect(
          pending.filter((r) => r.request.kind === "approval")
        ).toHaveLength(3);
        manager.setApprovalMode(task.id, "full-access");
        task.respondInteraction(
          pending.find((r) => r.request.kind === "approval")!.request.id,
          { kind: "approval", decision: "approve", scope: "task" }
        );
        expect(task.pendingInteractions).toHaveLength(1);
        expect(task.pendingInteractions[0]?.request.kind).toBe("questions");
        task.respondInteraction(
          task.pendingInteractions[0]!.request.id,
          answer
        );
      }
    }
    expect(count).toBe(4);
    expect(modes).toEqual(["ask", "ask", "ask", "ask", "ask", "ask"]);
    const approvals = store
      .listInteractions(task.id)
      .filter((r) => r.request.kind === "approval");
    // 反馈2留痕：授权开启后的后续调用即时自动批准并落库（autoApproved 标记
    // 区分用户授权事务的批量通过）；问答仍走用户响应。
    expect(approvals).toHaveLength(6);
    expect(approvals.filter((r) => r.autoApproved === true)).toHaveLength(3);
    expect(manager.messages(task.id)[0]?.questionAnswers).toHaveLength(1);
    expect(task.record.autoApprove).toBe(true);
    store.close();
  });
  it("自动批准开启时本应询问的审批即时放行并留痕：resolved + autoApproved 标记 + 落库（反馈2）", async () => {
    const store = createSqliteTaskStore(":memory:");
    let executed = 0;
    const write: ToolDefinition = {
      name: "write",
      permission: "write",
      description: "写入",
      parameters: { type: "object" },
      async execute() {
        executed++;
        return { output: "完成", isError: false };
      },
    };
    const model = modelFor(
      ["a", "b"].map((id) => ({
        toolName: "write",
        toolCallId: id,
        input: {},
      })),
      "完成"
    );
    const manager = createTaskManager({
      persistence: store,
      tools: [write],
      languageModelFor: () => model,
    });
    const task = manager.create({
      workspacePath: "C:/work",
      approvalMode: "ask",
    });
    // 开启自动批准（任务授权批量批准后的状态；这里模拟已置位）
    store.updateTask(task.id, { autoApprove: true });
    task.record.autoApprove = true;

    const events = await collect(task.sendMessage({ text: "跑", profile }));
    // 不出现等待用户的审批请求；本应询问的调用即时自动批准并执行
    expect(events.some((event) => event.type === "interaction-request")).toBe(
      false
    );
    expect(executed).toBe(2);
    const autoResolved = events.filter(
      (event): event is Extract<TaskEvent, { type: "interaction-resolved" }> =>
        event.type === "interaction-resolved" &&
        event.interaction.request.kind === "approval" &&
        event.interaction.autoApproved === true
    );
    expect(autoResolved).toHaveLength(2);
    expect(task.record.autoApprove).toBe(true);
    // 落库留痕：重启恢复后消息流仍能看到自动批准记录
    const stored = store
      .listInteractions(task.id)
      .filter((r) => r.request.kind === "approval");
    expect(stored).toHaveLength(2);
    expect(
      stored.every((r) => r.status === "resolved" && r.autoApproved === true)
    ).toBe(true);
    store.close();
  });
  it("授权保存失败不执行工具；撤销保存失败保留授权，成功撤销在本轮立即发事件并重新询问", async () => {
    const store = createSqliteTaskStore(":memory:");
    let failGrant = true;
    let failRevoke = true;
    let executed = 0;
    const write: ToolDefinition = {
      name: "write",
      permission: "write",
      description: "写入",
      parameters: { type: "object" },
      async execute() {
        executed++;
        return { output: "完成", isError: false };
      },
    };
    const model = modelFor(
      ["a", "b"].map((id) => ({
        toolName: "write",
        toolCallId: id,
        input: {},
      })),
      "完成"
    );
    const persistence = {
      ...store,
      approveTaskInteraction(
        ...args: Parameters<typeof store.approveTaskInteraction>
      ) {
        if (failGrant) throw new Error("授权保存失败");
        return store.approveTaskInteraction(...args);
      },
      updateTask(...args: Parameters<typeof store.updateTask>) {
        if (args[1].autoApprove === false && failRevoke)
          throw new Error("撤销保存失败");
        return store.updateTask(...args);
      },
    };
    const manager = createTaskManager({
      persistence,
      tools: [write],
      languageModelFor: () => model,
    });
    const task = manager.create({
      workspacePath: "C:/work",
      approvalMode: "ask",
    });
    const other = manager.create({
      workspacePath: "C:/other",
      approvalMode: "ask",
    });
    let count = 0;
    const changes: boolean[] = [];
    for await (const event of task.sendMessage({ text: "执行", profile })) {
      if (event.type === "task-auto-approve-changed")
        changes.push(event.autoApprove);
      if (event.type === "interaction-request") {
        const id = event.interaction.request.id;
        const response = {
          kind: "approval",
          decision: "approve",
          scope: "task",
        };
        if (++count === 1) {
          expect(other.respondInteraction(id, response)).toBe(false);
          expect(() => task.respondInteraction(id, response)).toThrow(
            "授权保存失败"
          );
          expect(executed).toBe(0);
          expect(task.record.autoApprove).toBe(false);
          expect(task.pendingInteractions).toHaveLength(1);
          failGrant = false;
          task.respondInteraction(id, response);
        } else task.respondApproval(id, "always");
      }
      if (event.type === "tool-result" && executed === 1) {
        expect(() => manager.revokeAutoApprove(task.id)).toThrow(
          "撤销保存失败"
        );
        expect(task.record.autoApprove).toBe(true);
        expect(
          store.listTasks().find((s) => s.id === task.id)?.autoApprove
        ).toBe(true);
        failRevoke = false;
        expect(manager.revokeAutoApprove(task.id).autoApprove).toBe(false);
      }
    }
    expect(count).toBe(2);
    expect(changes).toEqual([true, false]);
    expect(executed).toBe(2);
    expect(other.record.autoApprove).toBe(false);
    expect(task.record.autoApprove).toBe(false);
    store.close();
  });
  it("批量授权事务已保存任务等待状态，不在提交后额外写库导致部分放行", async () => {
    const store = createSqliteTaskStore(":memory:");
    let committed = false;
    let executed = false;
    const manager = createTaskManager({
      persistence: {
        ...store,
        approveTaskInteraction(...args) {
          const result = store.approveTaskInteraction(...args);
          committed = result !== null;
          return result;
        },
        updateTask(...args) {
          if (committed) throw new Error("提交后不应再次保存等待状态");
          store.updateTask(...args);
        },
      },
      tools: [
        {
          name: "write",
          permission: "write",
          description: "写入",
          parameters: { type: "object" },
          async execute() {
            executed = true;
            return { output: "完成", isError: false };
          },
        },
      ],
      languageModelFor: () =>
        modelFor([{ toolName: "write", toolCallId: "a", input: {} }], "完成"),
    });
    const task = manager.create({
      workspacePath: "C:/work",
      approvalMode: "ask",
    });
    for await (const event of task.sendMessage({ text: "授权", profile })) {
      if (event.type === "interaction-request") {
        expect(
          task.respondInteraction(event.interaction.request.id, {
            kind: "approval",
            decision: "approve",
            scope: "task",
          })
        ).toBe(true);
        expect(store.listTasks()[0]?.status).toBe("streaming");
        committed = false;
      }
    }
    expect(executed).toBe(true);
    store.close();
  });
  it("自动批准跨重启保留但不重放pending，不提升真实文件访问边界", async () => {
    const directory = mkdtempSync(join(tmpdir(), "approval-restart-"));
    const workspace = join(directory, "workspace");
    mkdirSync(workspace);
    const outside = join(directory, "outside.txt");
    const path = join(directory, "task.db");
    const store = createSqliteTaskStore(path);
    const model = modelFor(
      [
        {
          toolCallId: "first",
          toolName: "write_file",
          input: { path: outside, content: "不应写入" },
        },
      ],
      "完成"
    );
    const manager = createTaskManager({
      persistence: store,
      tools: [createWriteFileTool()],
      languageModelFor: () => model,
    });
    const task = manager.create({
      workspacePath: workspace,
      approvalMode: "ask",
    });
    for await (const event of task.sendMessage({ text: "授权", profile })) {
      if (event.type === "interaction-request")
        task.respondInteraction(event.interaction.request.id, {
          kind: "approval",
          decision: "approve",
          scope: "task",
        });
    }
    expect(existsSync(outside)).toBe(false);
    expect(store.listToolCalls(task.id)[0]?.isError).toBe(true);
    const historical = store.listInteractions(task.id)[0]!;
    store.insertInteraction({
      ...historical,
      request: { ...historical.request, id: "leftover" },
      status: "pending",
      response: null,
      resolvedAt: null,
    });
    manager.setApprovalMode(task.id, "ask");
    task.cancelInteractions("停止");
    expect(task.record.autoApprove).toBe(true);
    store.close();
    const reopened = createSqliteTaskStore(path);
    const restoredModel = modelFor(
      [
        {
          toolCallId: "second",
          toolName: "write_file",
          input: { path: outside, content: "仍不可越界" },
        },
      ],
      "完成"
    );
    const restored = createTaskManager({
      persistence: reopened,
      tools: [createWriteFileTool()],
      languageModelFor: () => restoredModel,
    });
    expect(restoredModel.doStreamCalls).toHaveLength(0);
    expect(
      restored.interactions(task.id).find((r) => r.request.id === "leftover")
        ?.status
    ).toBe("cancelled");
    expect(restored.get(task.id)?.record.autoApprove).toBe(true);
    expect(
      restored.get(task.id)?.respondInteraction("leftover", {
        kind: "approval",
        decision: "approve",
        scope: "task",
      })
    ).toBe(false);
    const events = await collect(
      restored.get(task.id)!.sendMessage({ text: "新轮", profile })
    );
    expect(events.some((e) => e.type === "interaction-request")).toBe(false);
    expect(existsSync(outside)).toBe(false);
    expect(reopened.listToolCalls(task.id).every((c) => c.isError)).toBe(true);
    expect(
      restored.create({ workspacePath: workspace }).record.autoApprove
    ).toBe(false);
    // 未缓存任务也可撤销，返回新记录供空闲UI同步。
    const uncached = createTaskManager({ persistence: reopened });
    expect(uncached.revokeAutoApprove(task.id).autoApprove).toBe(false);
    expect(uncached.get(task.id)?.record.autoApprove).toBe(false);
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  });
  it("主工具落库失败时仍向消费者发送子代理问答取消终态", async () => {
    const store = createSqliteTaskStore(":memory:");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: ToolDefinition = {
      name: "slow",
      permission: "readonly",
      description: "等待",
      parameters: { type: "object" },
      async execute() {
        await gate;
        return { output: "完成", isError: false };
      },
    };
    const main = modelFor(
      [
        {
          toolCallId: "delegate",
          toolName: "spawn_subagent",
          input: { task: "提问" },
        },
        { toolCallId: "slow", toolName: "slow", input: {} },
      ],
      "后续"
    );
    const sub = modelFor([ask], "不应继续");
    const manager = createTaskManager({
      persistence: {
        ...store,
        insertToolCall() {
          throw new Error("模拟工具结果落库失败");
        },
      },
      tools: [slow],
      languageModelFor: () => main,
      subagents: {
        tools: [],
        languageModelFor: () => sub,
        settings: () => ({ maxConcurrent: 1 }),
        resolveModel: async () => ({
          profile,
          model: profile.models[0]!.id,
        }),
      },
    });
    const task = manager.create({ workspacePath: "C:/work" });
    const events: TaskEvent[] = [];
    for await (const event of task.sendMessage({ text: "任务", profile })) {
      events.push(event);
      if (event.type === "interaction-request") release();
    }
    expect(events.at(-1)?.type).toBe("error");
    expect(
      events.find((event) => event.type === "interaction-resolved")
    ).toMatchObject({ interaction: { status: "cancelled", response: null } });
    expect(task.pendingInteractions).toEqual([]);
    expect(store.listInteractions(task.id)[0]?.status).toBe("cancelled");
    expect(sub.doStreamCalls).toHaveLength(1);
    expect(main.doStreamCalls).toHaveLength(1);
    store.close();
  });
  it("单选预设与自定义互斥，非法混合响应后仍可提交纯自定义", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const model = modelFor(
      [
        {
          ...ask,
          input: { questions: [{ ...questions[0], multiSelect: false }] },
        },
      ],
      "完成"
    );
    const task = createTaskManager({
      persistence,
      languageModelFor: () => model,
    }).create({ workspacePath: "C:/work" });
    for await (const event of task.sendMessage({ text: "选择", profile })) {
      if (event.type !== "interaction-request") continue;
      expect(() =>
        task.respondInteraction(event.interaction.request.id, answer)
      ).toThrow("单选");
      expect(task.pendingInteractions).toHaveLength(1);
      task.respondInteraction(event.interaction.request.id, {
        kind: "questions",
        answers: [{ ...answer.answers[0], selectedOptionIds: [] }],
      });
    }
    expect(
      persistence.listMessages(task.id)[0]?.questionAnswers?.[0]?.answers[0]
    ).toMatchObject({ selectedOptions: [], text: "仅本地" });
    persistence.close();
  });
  it("主问答与两个子代理同时等待，停止同步取消全部且下一轮无旧请求", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const main = modelFor(
      [
        {
          toolCallId: "delegate-1",
          toolName: "spawn_subagent",
          input: { task: "任务一" },
        },
        {
          toolCallId: "delegate-2",
          toolName: "spawn_subagent",
          input: { task: "任务二" },
        },
        ask,
      ],
      "下一轮"
    );
    const sub = modelFor([ask]);
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => main,
      subagents: {
        tools: [],
        languageModelFor: () => sub,
        settings: () => ({ maxConcurrent: 2 }),
        resolveModel: async () => ({
          profile,
          model: profile.models[0]!.id,
        }),
      },
    });
    const task = manager.create({ workspacePath: "C:/work" });
    const abort = new AbortController();
    let count = 0;
    for await (const event of task.sendMessage({
      text: "任务",
      profile,
      signal: abort.signal,
    })) {
      if (event.type === "interaction-request" && ++count === 3) {
        expect(task.pendingInteractions).toHaveLength(3);
        abort.abort();
        expect(task.pendingInteractions).toEqual([]);
      }
    }
    expect(count).toBe(3);
    expect(
      persistence.listInteractions(task.id).map((item) => item.status)
    ).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(sub.doStreamCalls).toHaveLength(2);
    expect(main.doStreamCalls).toHaveLength(1);
    expect(manager.messages(task.id)[0]?.questionAnswers).toBeUndefined();
    await collect(task.sendMessage({ text: "新轮", profile }));
    expect(task.pendingInteractions).toEqual([]);
    expect(persistence.listInteractions(task.id)).toHaveLength(3);
    persistence.close();
  });

  it("回答提交后中断仍保留快照，不请求后续模型", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const model = modelFor([ask], "新轮");
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
    });
    const task = manager.create({ workspacePath: "C:/work" });
    const abort = new AbortController();
    for await (const event of task.sendMessage({
      text: "任务",
      profile,
      signal: abort.signal,
    })) {
      if (event.type === "interaction-request") {
        task.respondInteraction(event.interaction.request.id, answer);
        abort.abort();
      }
    }
    expect(persistence.listInteractions(task.id)[0]?.status).toBe("resolved");
    expect(manager.messages(task.id)[0]?.questionAnswers).toHaveLength(1);
    expect(model.doStreamCalls).toHaveLength(1);
    await collect(task.sendMessage({ text: "下一轮", profile }));
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain("仅本地");
    persistence.close();
  });

  it("问答内置名称冲突显式拒绝，不静默覆盖宿主工具", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    let executed = false;
    const model = modelFor([ask]);
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
      tools: [
        {
          name: "ask_user_question",
          permission: "readonly",
          description: "冲突",
          parameters: { type: "object" },
          async execute() {
            executed = true;
            return { output: "错误工具", isError: false };
          },
        },
      ],
    });
    const task = manager.create({ workspacePath: "C:/work" });
    await expect(
      collect(task.sendMessage({ text: "任务", profile }))
    ).rejects.toThrow("工具名称冲突：ask_user_question");
    expect(executed).toBe(false);
    expect(model.doStreamCalls).toHaveLength(0);
    expect(task.pendingInteractions).toEqual([]);
    persistence.close();
  });
  it("旧库迁移后重启即取消所有 pending（含 idle 任务），历史读取不依赖 get", () => {
    const directory = mkdtempSync(join(tmpdir(), "interaction-store-"));
    const path = join(directory, "task.db");
    const raw = new DatabaseSync(path);
    raw.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL, provider_profile_id TEXT, model TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO tasks VALUES ('legacy', '旧任务', 'C:/work', NULL, NULL, 'waiting-approval', '2026-01-01', '2026-01-01');
      INSERT INTO messages VALUES ('turn', 'legacy', 'user', '旧问题', '2026-01-01');`);
    raw.close();
    const first = createSqliteTaskStore(path);
    expect(first.listTasks()[0]?.status).toBe("waiting-user");
    expect(first.listMessages("legacy")[0]?.questionAnswers).toBeUndefined();
    const pending: InteractionRecord = {
      request: {
        kind: "questions",
        questions,
        id: "pending",
        taskId: "legacy",
        turnId: "turn",
        toolCallId: "call",
        source: { kind: "main" },
        createdAt: "2026-01-02",
      },
      status: "pending",
      response: null,
      resolvedAt: null,
      cancelReason: null,
    };
    first.insertInteraction(pending);
    first.updateTask("legacy", { status: "idle" });
    first.close();
    const persistence = createSqliteTaskStore(path);
    const model = modelFor("不应调用");
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
    });
    expect(
      manager.transcript("legacy").find((item) => item.kind === "interaction")
    ).toMatchObject({
      interaction: {
        status: "cancelled",
        response: null,
        cancelReason: expect.stringContaining("重启"),
      },
    });
    expect(manager.get("legacy")?.pendingInteractions).toEqual([]);
    expect(manager.get("legacy")?.respondInteraction("pending", answer)).toBe(
      false
    );
    expect(model.doStreamCalls).toHaveLength(0);
    expect(manager.messages("legacy")).toHaveLength(2);
    expect(manager.messages("legacy")[0]).toMatchObject({
      id: "turn",
      content: "旧问题",
    });
    expect(manager.messages("legacy")[1]).toMatchObject({
      role: "assistant",
      aborted: true,
    });
    persistence.close();
    const reopened = createSqliteTaskStore(path);
    expect(reopened.listInteractions("legacy")[0]?.status).toBe("cancelled");
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("快照提交失败事务回滚 pending，修复所属消息后可原子提交且重复不写入", () => {
    const persistence = createSqliteTaskStore(":memory:");
    const manager = createTaskManager({ persistence });
    const task = manager.create({ workspacePath: "C:/work" });
    const interaction: InteractionRecord = {
      request: {
        kind: "questions",
        questions,
        id: "request",
        taskId: task.id,
        turnId: "missing-turn",
        toolCallId: "call",
        source: { kind: "main" },
        createdAt: "2026-01-02",
      },
      status: "pending",
      response: null,
      resolvedAt: null,
      cancelReason: null,
    };
    persistence.insertInteraction(interaction);
    const final: InteractionRecord = {
      ...interaction,
      status: "resolved",
      resolvedAt: "2026-01-03",
      response: {
        kind: "questions",
        answers: [
          {
            questionId: "target",
            status: "answered",
            selectedOptionIds: ["dev"],
            text: "事务",
          },
        ],
      },
    };
    const snapshot = {
      interactionId: "request",
      source: { kind: "main" as const },
      answers: [
        {
          questionId: "target",
          question: "选择目标环境？",
          status: "answered" as const,
          selectedOptions: ["开发环境"],
          text: "事务",
        },
      ],
    };
    expect(() => persistence.settleInteraction(final, snapshot)).toThrow(
      "用户消息不存在"
    );
    expect(persistence.listInteractions(task.id)[0]?.status).toBe("pending");
    persistence.insertMessage({
      id: "missing-turn",
      taskId: task.id,
      role: "user",
      content: "任务",
      createdAt: "2026-01-01",
    });
    expect(persistence.settleInteraction(final, snapshot)).toBe(true);
    expect(persistence.settleInteraction(final, snapshot)).toBe(false);
    expect(persistence.listMessages(task.id)[0]?.questionAnswers).toEqual([
      snapshot,
    ]);
    expect(persistence.listInteractions(task.id)).toEqual([final]);
    persistence.close();
  });

  it("已 abort 的信号立即收尾，问答不会注册等待或请求模型", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const model = modelFor([ask]);
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
    });
    const task = manager.create({ workspacePath: "C:/work" });
    const abort = new AbortController();
    abort.abort();
    const events = await collect(
      task.sendMessage({ text: "取消任务", profile, signal: abort.signal })
    );
    expect(events.at(-1)?.type).toBe("assistant-aborted");
    expect(model.doStreamCalls).toHaveLength(0);
    expect(persistence.listInteractions(task.id)).toEqual([]);
    persistence.close();
  });
  it("响应严格校验且非法响应不消耗请求；纯文本、多选、跳过可提交", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const richQuestions = [
      { ...questions[0]!, multiSelect: false },
      { ...questions[0]!, id: "multi", multiSelect: true },
      { ...questions[0]!, id: "text", options: [] },
      { ...questions[0]!, id: "skip" },
    ];
    const model = modelFor(
      [{ ...ask, input: { questions: richQuestions } }],
      "完成"
    );
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
    });
    const task = manager.create({ workspacePath: "C:/work" });
    const valid = {
      kind: "questions",
      answers: [
        { ...answer.answers[0]!, text: "" },
        {
          questionId: "multi",
          status: "answered",
          selectedOptionIds: ["dev", "prod"],
          text: "",
        },
        {
          questionId: "text",
          status: "answered",
          selectedOptionIds: [],
          text: "纯文本答案",
        },
        {
          questionId: "skip",
          status: "skipped",
          selectedOptionIds: [],
          text: "",
        },
      ],
    };
    const invalid: unknown[] = [
      null,
      [],
      {},
      { kind: "approval", decision: "approve" },
      answer,
      { ...valid, extra: true },
      ...[
        { ...answer.answers[0], questionId: "missing" },
        { ...answer.answers[0], selectedOptionIds: ["missing"] },
        { ...answer.answers[0], selectedOptionIds: ["dev", "prod"] },
        { ...answer.answers[0], selectedOptionIds: ["dev", "dev"] },
        { ...answer.answers[0], status: "skipped" },
        {
          ...answer.answers[0],
          status: "answered",
          selectedOptionIds: [],
          text: "  ",
        },
        { ...answer.answers[0], text: "x".repeat(8001) },
        { ...answer.answers[0], extra: true },
        { ...answer.answers[0], status: "unknown" },
        { ...answer.answers[0], questionId: "multi" },
      ].map((first) => ({
        ...valid,
        answers: [first, ...valid.answers.slice(1)],
      })),
    ];
    for await (const event of task.sendMessage({ text: "问题", profile })) {
      if (event.type !== "interaction-request") continue;
      for (const response of invalid) {
        expect(() =>
          task.respondInteraction(event.interaction.request.id, response)
        ).toThrow(/[\u4e00-\u9fff]/);
        expect(task.pendingInteractions).toHaveLength(1);
        expect(persistence.listInteractions(task.id)[0]?.status).toBe(
          "pending"
        );
        expect(manager.messages(task.id)[0]?.questionAnswers).toBeUndefined();
      }
      expect(task.respondInteraction("不存在", valid)).toBe(false);
      expect(task.respondInteraction(event.interaction.request.id, valid)).toBe(
        true
      );
    }
    expect(
      manager.messages(task.id)[0]?.questionAnswers?.[0]?.answers
    ).toMatchObject([
      { selectedOptions: ["开发环境"] },
      { selectedOptions: ["开发环境", "生产环境"] },
      { text: "纯文本答案" },
      { status: "skipped" },
    ]);
    persistence.close();
  });

  it("问答参数拒绝未知字段、超限、重复 ID 与必填字段缺失，合法最大 8题×8选项可等待", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const bad: unknown[] = [
      { questions: [] },
      { questions: Array(9).fill(questions[0]) },
      { questions, extra: true },
      { questions: [questions[0], questions[0]] },
      ...[
        { ...questions[0], options: Array(9).fill(questions[0]!.options[0]) },
        {
          ...questions[0],
          options: [questions[0]!.options[0], questions[0]!.options[0]],
        },
        { ...questions[0], id: "x".repeat(65) },
        { ...questions[0], header: "x".repeat(81) },
        { ...questions[0], question: "x".repeat(2001) },
        { ...questions[0], multiSelect: "false" },
        { ...questions[0], options: [{ id: "a", label: "x".repeat(201) }] },
        {
          ...questions[0],
          options: [{ id: "a", label: "a", description: "x".repeat(1001) }],
        },
        { ...questions[0], options: [{ id: "a", label: "a", extra: "x" }] },
        { ...questions[0], id: undefined },
        { ...questions[0], header: undefined },
        { ...questions[0], question: undefined },
        { ...questions[0], multiSelect: undefined },
        { ...questions[0], options: undefined },
        { ...questions[0], options: [{ id: "a" }] },
        { ...questions[0], options: [{ id: "a", description: "无 label" }] },
      ].map((question) => ({ questions: [question] })),
      // 2026-11-16 实跑日志原文：模型首轮丢 question / 丢选项 label，报错后重试才成功——按原文入列锁住拒绝语义
      {
        questions: [
          {
            id: "next_step",
            header: "下一步",
            multiSelect: false,
            options: [
              {
                id: "start_grill",
                description:
                  "先初始化 git 仓库并做首次提交，然后立即开始逐轮访谈，把「现代化的 blog」磨成可实现的规格",
              },
              { id: "grill_only", description: "先进入访谈，git 的事后面再说" },
              {
                id: "already_clear",
                description:
                  "跳过访谈，告诉我你的技术栈和功能清单，我按主流程后半段直接实施",
              },
              {
                id: "explain_more",
                description: "上面推荐的流程还有不清楚的地方",
              },
            ],
          },
        ],
      },
      {
        questions: [
          {
            id: "seam",
            header: "测试缝隙",
            multiSelect: false,
            question: "验收测试挂在哪一层？",
            options: [
              {
                id: "build_output",
                description:
                  "唯一缝隙：astro build + 对产出 HTML 的断言（路由/分组/草稿/主题脚本）。不测组件内部。",
              },
              {
                id: "build_plus_schema",
                description:
                  "构建产物层之外，再加一层 frontmatter zod schema 的单元测试。",
              },
              {
                id: "no_tests",
                description: "spec 里只写手动验收标准，不设自动化测试。",
              },
            ],
          },
        ],
      },
    ];
    const maximum = Array.from({ length: 8 }, (_, index) => ({
      ...questions[0]!,
      id: `q${index}`,
      options: Array.from({ length: 8 }, (_, option) => ({
        id: `o${option}`,
        label: `选项${option}`,
      })),
    }));
    const calls = bad.map((input, index) => ({
      ...ask,
      input,
      toolCallId: `invalid-${index}`,
    }));
    const model = modelFor(
      [...calls, { ...ask, input: { questions: maximum } }],
      "完成"
    );
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
    });
    const task = manager.create({ workspacePath: "C:/work" });
    let requests = 0;
    for await (const event of task.sendMessage({
      text: "验证输入",
      profile,
    })) {
      if (event.type === "interaction-request") {
        requests++;
        expect(persistence.listToolCalls(task.id)).toHaveLength(bad.length);
        expect(
          persistence.listToolCalls(task.id).every((call) => call.isError)
        ).toBe(true);
        task.respondInteraction(event.interaction.request.id, {
          kind: "questions",
          answers: maximum.map((question) => ({
            questionId: question.id,
            status: "answered",
            selectedOptionIds: ["o7"],
            text: "",
          })),
        });
      }
    }
    expect(requests).toBe(1);
    expect(persistence.listInteractions(task.id)).toHaveLength(1);
    persistence.close();
  });

  it.each(["abort", "cancel", "response-then-abort", "return"] as const)(
    "%s 终结等待且不执行后续工具，取消与拒绝不同",
    async (mode) => {
      const persistence = createSqliteTaskStore(":memory:");
      let executed = 0;
      const tool: ToolDefinition = {
        name: "write",
        permission: "write",
        description: "写入",
        parameters: { type: "object" },
        async execute() {
          executed++;
          return { output: "执行", isError: false };
        },
      };
      const model = modelFor(
        [{ toolCallId: "write-1", toolName: "write", input: {} }],
        "不应请求"
      );
      const manager = createTaskManager({
        persistence,
        tools: [tool],
        languageModelFor: () => model,
      });
      const task = manager.create({ workspacePath: "C:/work" });
      task.setApprovalMode("ask");
      const abort = new AbortController();
      const iterator = task
        .sendMessage({ text: "任务", profile, signal: abort.signal })
        [Symbol.asyncIterator]();
      let id = "";
      for (
        let next = await iterator.next();
        !next.done;
        next = await iterator.next()
      ) {
        if (next.value.type === "interaction-request") {
          id = next.value.interaction.request.id;
          break;
        }
      }
      expect(id).not.toBe("");
      expect(() =>
        task.respondInteraction(id, { kind: "approval", decision: "always" })
      ).toThrow("审批决定");
      if (mode === "response-then-abort")
        task.respondInteraction(id, {
          kind: "approval",
          decision: "approve",
        });
      if (mode === "cancel") {
        manager.cancelInteractions("应用已退出");
        persistence.close();
      } else if (mode === "return") await iterator.return?.();
      else abort.abort();
      while (!(await iterator.next()).done) {
        /* 消费收尾 */
      }
      expect(task.pendingInteractions).toEqual([]);
      expect(
        task.respondInteraction(id, {
          kind: "approval",
          decision: "approve",
        })
      ).toBe(false);
      expect(executed).toBe(0);
      expect(model.doStreamCalls).toHaveLength(1);
      if (mode !== "cancel") {
        const interaction = persistence.listInteractions(task.id)[0]!;
        expect(interaction.status).toBe(
          mode === "response-then-abort" ? "resolved" : "cancelled"
        );
        if (mode !== "response-then-abort")
          expect(interaction.response).toBeNull();
        persistence.close();
      }
    }
  );

  it("回答后模型失败仍保留快照，下一轮及恢复上下文不会丢失答案", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const index = step++;
        if (index === 0) return stream([ask]);
        if (index === 1)
          throw new APICallError({
            message: "failed",
            url: "https://example.com",
            requestBodyValues: {},
            statusCode: 401,
          });
        return stream("继续");
      },
    });
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
    });
    const task = manager.create({ workspacePath: "C:/work" });
    const events: TaskEvent[] = [];
    for await (const event of task.sendMessage({ text: "任务", profile })) {
      events.push(event);
      if (event.type === "interaction-request")
        task.respondInteraction(event.interaction.request.id, answer);
    }
    expect(events.at(-1)?.type).toBe("error");
    expect(manager.messages(task.id)[0]?.questionAnswers).toHaveLength(1);
    await collect(task.sendMessage({ text: "重试", profile }));
    expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain("仅本地");
    const restored = createTaskManager({
      persistence,
      languageModelFor: () => model,
    }).get(task.id)!;
    await collect(restored.sendMessage({ text: "恢复", profile }));
    expect(JSON.stringify(model.doStreamCalls[3]?.prompt)).toContain(
      "开发环境"
    );
    persistence.close();
  });
  it("主工具等待期间实时显示并行子代理的审批和问答，回答不依赖轮末 pump", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowTool: ToolDefinition = {
      name: "slow",
      permission: "readonly",
      description: "等待交互",
      parameters: { type: "object" },
      async execute() {
        await gate;
        return { output: "已完成", isError: false };
      },
    };
    let mainStep = 0;
    const main = new MockLanguageModelV4({
      doStream: async () =>
        stream(
          mainStep++ === 0
            ? [
                {
                  toolCallId: "delegate-a",
                  toolName: "spawn_subagent",
                  input: { task: "审批任务" },
                },
                {
                  toolCallId: "delegate-b",
                  toolName: "spawn_subagent",
                  input: { task: "问答任务" },
                },
                { toolCallId: "slow-call", toolName: "slow", input: {} },
                { ...ask, toolCallId: "main-question" },
              ]
            : "汇总"
        ),
    });
    const counts = new Map<string, number>();
    let executions = 0;
    const writeTool: ToolDefinition = {
      name: "write",
      permission: "write",
      description: "写入",
      parameters: { type: "object" },
      async execute() {
        executions++;
        return { output: "写入", isError: false };
      },
    };
    const sub = new MockLanguageModelV4({
      doStream: async (options) => {
        const isApproval = JSON.stringify(options.prompt).includes("审批任务");
        const key = isApproval ? "a" : "b";
        const step = counts.get(key) ?? 0;
        counts.set(key, step + 1);
        // 协议 ID 仅区分脚本调用；持久记录与交互使用运行时独立生成的宿主 ID。
        return stream(
          step === 0
            ? [
                isApproval
                  ? {
                      toolCallId: "approval-sub-call",
                      toolName: "write",
                      input: {},
                    }
                  : { ...ask, toolCallId: "questions-sub-call" },
              ]
            : "报告不复述答案"
        );
      },
    });
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => main,
      tools: [slowTool],
      subagents: {
        tools: [writeTool],
        languageModelFor: () => sub,
        settings: () => ({ maxConcurrent: 2 }),
        resolveModel: async () => ({
          profile,
          model: profile.models[0]!.id,
        }),
      },
    });
    const task = manager.create({ workspacePath: "C:/work" });
    task.setApprovalMode("ask");
    const requests: InteractionRecord[] = [];
    let slowDone = false;
    for await (const event of task.sendMessage({
      text: "并行工作",
      profile,
    })) {
      if (event.type === "tool-result" && event.call.toolName === "slow")
        slowDone = true;
      if (event.type === "interaction-request") {
        const request = event.interaction.request;
        requests.push(event.interaction);
        if (request.source.kind === "subagent") {
          expect(slowDone).toBe(false);
          expect(request.toolCallId).not.toMatch(
            /^(approval-sub-call|questions-sub-call)$/
          );
          expect(request.source.task).toMatch(/任务/);
          if (requests.length === 2) {
            expect(task.pendingInteractions).toHaveLength(2);
            expect(new Set(requests.map((item) => item.request.id)).size).toBe(
              2
            );
            for (const item of requests)
              task.respondInteraction(
                item.request.id,
                item.request.kind === "approval"
                  ? { kind: "approval", decision: "approve" }
                  : answer
              );
            release();
          }
        } else {
          expect(slowDone).toBe(true);
          task.respondInteraction(request.id, answer);
        }
      }
    }
    expect(requests).toHaveLength(3);
    expect(executions).toBe(1);
    expect(new Set(requests.map((item) => item.request.turnId)).size).toBe(1);
    expect(manager.messages(task.id)[0]?.questionAnswers).toHaveLength(2);
    expect(JSON.stringify(main.doStreamCalls[1]?.prompt)).toContain("开发环境");
    expect(JSON.stringify(sub.doStreamCalls.at(-1)?.prompt)).toContain(
      "仅本地"
    );
    persistence.close();
  });
  it("Compact 保留问答快照与最近轮次归属，重启与即时上下文一致", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    let call = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const index = call++;
        return stream(
          index === 0 || index === 4
            ? [{ ...ask, toolCallId: `ask-${index}` }]
            : "回复"
        );
      },
      doGenerate: async () => ({
        content: [{ type: "text", text: "省略答案的摘要" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: {
            total: 1,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 1, text: undefined, reasoning: undefined },
        },
        warnings: [],
      }),
    });
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
    });
    const task = manager.create({ workspacePath: "C:/work" });
    for await (const event of task.sendMessage({
      text: "第一轮问答",
      profile,
    })) {
      if (event.type === "interaction-request")
        task.respondInteraction(event.interaction.request.id, answer);
    }
    for (const text of ["第二轮", "第三轮", "第四轮"]) {
      for await (const event of task.sendMessage({ text, profile })) {
        if (event.type === "interaction-request")
          task.respondInteraction(event.interaction.request.id, answer);
      }
    }
    const before = manager.messages(task.id);
    const compacted = await task.compact({ profile });
    expect(compacted.keptMessages.map((message) => message.id)).toEqual(
      before.slice(2).map((message) => message.id)
    );
    expect(compacted.summaryMessage.questionAnswers).toBeUndefined();
    expect(compacted.keptMessages.at(-2)?.questionAnswers).toEqual(
      before.at(-2)?.questionAnswers
    );
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain(
      "开发环境"
    );
    await collect(task.sendMessage({ text: "压缩后", profile }));
    expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).toContain(
      "仅本地"
    );
    const restored = createTaskManager({
      persistence,
      languageModelFor: () => model,
    }).get(task.id)!;
    await collect(restored.sendMessage({ text: "重启后", profile }));
    expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).toContain(
      "仅本地"
    );
    expect(persistence.listInteractions(task.id)[0]?.request.turnId).toBe(
      before[0]?.id
    );
    expect(
      manager.transcript(task.id).filter((item) => item.kind === "interaction")
    ).toHaveLength(1);
    persistence.close();
  });
  it("问答先落库再通知，等待用户提交，响应与触发消息快照原子可见", async () => {
    const persistence = createSqliteTaskStore(":memory:");
    const model = modelFor([ask], "已收到答案", "下一轮");
    const manager = createTaskManager({
      persistence,
      languageModelFor: () => model,
    });
    const task = manager.create({ workspacePath: "C:/work" });
    task.setApprovalMode("full-access");
    const events: TaskEvent[] = [];
    for await (const event of task.sendMessage({
      text: "开始任务",
      profile,
    })) {
      events.push(event);
      if (event.type === "interaction-request") {
        const { request } = event.interaction;
        expect(request.id).not.toBe("model-call");
        expect(request).toMatchObject({
          kind: "questions",
          source: { kind: "main" },
          toolCallId: events.find((event) => event.type === "tool-call")?.call
            .id,
        });
        expect(persistence.listInteractions(task.id)).toEqual([
          event.interaction,
        ]);
        expect(task.pendingInteractions).toEqual([event.interaction]);
        expect(manager.list()[0]?.status).toBe("waiting-user");
        expect(model.doStreamCalls).toHaveLength(1);
        expect(task.respondInteraction(request.id, answer)).toBe(true);
        expect(task.respondInteraction(request.id, answer)).toBe(false);
        expect(manager.messages(task.id)[0]?.questionAnswers).toMatchObject([
          {
            interactionId: request.id,
            answers: [
              {
                question: "选择目标环境？",
                selectedOptions: ["开发环境"],
                text: "仅本地",
              },
            ],
          },
        ]);
      }
    }
    expect(
      events.filter((event) => event.type === "interaction-request")
    ).toHaveLength(1);
    expect(task.pendingInteractions).toEqual([]);
    expect(persistence.listInteractions(task.id)[0]?.status).toBe("resolved");
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain("仅本地");
    await collect(task.sendMessage({ text: "继续", profile }));
    expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain(
      "开发环境"
    );
    expect(
      manager.messages(task.id).filter((message) => message.role === "user")
    ).toHaveLength(2);
    expect(
      manager.transcript(task.id).filter((item) => item.kind === "interaction")
    ).toHaveLength(1);
    persistence.close();
  });
});

it("计划模式回答问答后继续方案讨论并保存答案", async () => {
  const store = createSqliteTaskStore(":memory:");
  const model = modelFor([ask], "<proposed_plan>完整实施方案</proposed_plan>");
  const manager = createTaskManager({
    persistence: store,
    languageModelFor: () => model,
  });
  const task = manager.create({
    workspacePath: "C:/work",
    approvalMode: "assist",
  });
  const events: TaskEvent[] = [];
  for await (const event of task.sendMessage({
    text: "讨论方案",
    profile,
    collaborationMode: "plan",
  })) {
    events.push(event);
    if (event.type === "interaction-request")
      expect(
        task.respondInteraction(event.interaction.request.id, answer)
      ).toBe(true);
  }
  expect(events.at(-1)).toMatchObject({
    type: "assistant-done",
    message: {
      collaborationMode: "plan",
      content: "<proposed_plan>完整实施方案</proposed_plan>",
    },
  });
  expect(manager.messages(task.id)[0]?.questionAnswers).toHaveLength(1);
  expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).toContain(
    "仅本地"
  );
  store.close();
});
