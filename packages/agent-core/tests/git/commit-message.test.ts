import { MockLanguageModelV4 } from "ai/test";
import { createLanguageModelFromProfile } from "../../src/index";
import { describe, expect, it } from "vitest";

import { generateCommitMessage } from "../../src/git/commit-message";

/** 最小 mock 模型：doGenerate 固定返回给定文本（参照 tests/provider/mock-model.test.ts 样板） */
function mockModel(text: string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text }],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: {
        inputTokens: {
          total: 3,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: 5, text: undefined, reasoning: undefined },
      },
      warnings: [],
    }),
  });
}

describe("generateCommitMessage（一次不发工具的 LLM 请求）", () => {
  it("兼容工厂的 commit 草稿 HTTP 请求保留服务端默认档位", async () => {
    let body: Record<string, unknown> = {};
    const model = createLanguageModelFromProfile(
      {
        id: "p",
        name: "local",
        baseURL: "https://provider.test/v1",
        apiKey: "key",
        models: [{ id: "test-model" }],
      },
      {
        fetch: async (_input, init) => {
          body = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: { role: "assistant", content: "修复登录" },
                  finish_reason: "stop",
                },
              ],
            }),
            { headers: { "content-type": "application/json" } }
          );
        },
      }
    );
    const { message } = await generateCommitMessage({
      model,
      selectedDiff: "文件 src/config.ts\n-旧配置\n+重构了配置模块",
    });
    expect(message).toBe("修复登录");
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("tools");
  });

  it("任务用量（ADR 0029）：返回值携带本次调用的真实 usage 供任务入账", async () => {
    const { message, usage } = await generateCommitMessage({
      model: mockModel("修复登录页空指针"),
      selectedDiff: "文件 src/config.ts\n-旧配置\n+重构了配置模块",
    });
    expect(message).toBe("修复登录页空指针");
    expect(usage.inputTokens).toBe(3);
    expect(usage.outputTokens).toBe(5);
  });

  it("返回模型生成的消息（trim 后）", async () => {
    const { message } = await generateCommitMessage({
      model: mockModel("  修复登录页空指针  "),
      selectedDiff: "文件 src/config.ts\n-旧配置\n+重构了配置模块",
    });
    expect(message).toBe("修复登录页空指针");
  });

  it("请求不带工具且 prompt 只含已选 diff", async () => {
    const model = mockModel("提交消息");
    await generateCommitMessage({
      model,
      selectedDiff: "文件 src/config.ts\n-旧配置\n+重构了配置模块",
    });
    const call = model.doGenerateCalls[0]!;
    // prompt 是 ModelMessage[]：按结构断言（07 Comments 的教训）
    const promptText = JSON.stringify(call.prompt);
    expect(promptText).toContain("重构了配置模块");
    expect(promptText).toContain("src/config.ts");
    expect(call.tools ?? []).toHaveLength(0); // 不发工具：只生成文本
  });

  it("模型返回空白：中文报错（可回退手写），onUsage 仍收到本次已花用量", async () => {
    // 任务用量（ADR 0029）尽力而为：消息无效但 token 已花、API 已报——照记
    const banked: { inputTokens?: number; outputTokens?: number }[] = [];
    await expect(
      generateCommitMessage({
        model: mockModel("   "),
        selectedDiff: "文件 src/config.ts\n-旧配置\n+重构了配置模块",
        onUsage: (usage) => banked.push(usage),
      })
    ).rejects.toThrow("未返回有效的提交消息");
    expect(banked).toHaveLength(1);
    expect(banked[0]?.inputTokens).toBe(3);
    expect(banked[0]?.outputTokens).toBe(5);
  });
});

it("超大所选 diff 输入有界并明确标记省略", async () => {
  const model = mockModel("更新配置");
  await generateCommitMessage({
    model,
    selectedDiff: "+" + "x".repeat(100_000),
  });
  const prompt = JSON.stringify(model.doGenerateCalls[0]!.prompt);
  expect(prompt.length).toBeLessThan(35_000);
  expect(prompt).toContain("省略");
});

it("模型失败直接显示给用户，不自动重试生成", async () => {
  let requests = 0;
  const model = createLanguageModelFromProfile(
    {
      id: "p",
      name: "local",
      baseURL: "https://provider.test/v1",
      apiKey: "local-only",
      models: [{ id: "mock" }],
    },
    {
      fetch: async () => {
        requests += 1;
        return new Response("unavailable", { status: 503 });
      },
    }
  );
  await expect(
    generateCommitMessage({ model, selectedDiff: "+selected change" })
  ).rejects.toThrow();
  expect(requests).toBe(1);
});
