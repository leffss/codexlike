import { describe, expect, it, vi } from "vitest";

import {
  fetchRemoteModels,
  isLikelyChatModel,
  testModelConnection,
} from "../../src/index";

describe("isLikelyChatModel（非对话模型过滤标识）", () => {
  it("区分对话模型与 embedding / 语音 / 图像 / 审核等非对话模型", () => {
    expect(isLikelyChatModel("gpt-5.4")).toBe(true);
    expect(isLikelyChatModel("glm-4.7")).toBe(true);
    expect(isLikelyChatModel("anthropic/claude-opus-4-6")).toBe(true);
    expect(isLikelyChatModel("qwen3-coder:32b")).toBe(true);

    expect(isLikelyChatModel("text-embedding-3-large")).toBe(false);
    expect(isLikelyChatModel("embedding-3")).toBe(false);
    expect(isLikelyChatModel("whisper-1")).toBe(false);
    expect(isLikelyChatModel("tts-1-hd")).toBe(false);
    expect(isLikelyChatModel("dall-e-3")).toBe(false);
    expect(isLikelyChatModel("omni-moderation-latest")).toBe(false);
    expect(isLikelyChatModel("bge-reranker-v2")).toBe(false);
  });
});

describe("fetchRemoteModels（GET /models 远端发现）", () => {
  it("规范化结尾斜杠、附带 Bearer 认证、解析模型列表并标注非对话模型与预设窗口", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            object: "list",
            data: [
              { id: "gpt-5.4", owned_by: "openai" },
              { id: "gpt-5.4", owned_by: "openai" }, // 重复去重
              {
                id: "custom-model",
                owned_by: "acme",
                context_length: 256_000,
              },
              { id: "text-embedding-3-large", owned_by: "openai" },
              { id: "whisper-1", owned_by: "openai" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );

    const result = await fetchRemoteModels(
      { baseURL: "https://api.openai.com/v1///", apiKey: " sk-demo-123 " },
      { fetch: fetchSpy }
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.openai.com/v1/models");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer sk-demo-123"
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.models).toEqual([
      {
        id: "gpt-5.4",
        ownedBy: "openai",
        contextWindowTokens: 1_000_000,
        isChatModel: true,
      },
      {
        id: "custom-model",
        ownedBy: "acme",
        contextWindowTokens: 256_000,
        isChatModel: true,
      },
      {
        id: "text-embedding-3-large",
        ownedBy: "openai",
        isChatModel: false,
      },
      {
        id: "whisper-1",
        ownedBy: "openai",
        isChatModel: false,
      },
    ]);
  });

  it("apiKey 留空时不发送 Authorization 头（支持 Ollama 等本地端点）", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [{ id: "qwen3-coder:32b" }] }), {
          status: 200,
        })
    );
    const result = await fetchRemoteModels(
      { baseURL: "http://localhost:11434/v1", apiKey: "  " },
      { fetch: fetchSpy }
    );
    expect(result.ok).toBe(true);
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(
      (init.headers as Record<string, string>)["Authorization"]
    ).toBeUndefined();
  });

  it("非法 URL 直接返回 invalid_url 且不触发 fetch", async () => {
    const fetchSpy = vi.fn();
    const result = await fetchRemoteModels(
      { baseURL: "ftp://invalid.local" },
      { fetch: fetchSpy }
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("invalid_url");
      expect(result.message).toContain("baseURL");
    }
  });

  it.each([
    { status: 401, expectedKind: "auth" },
    { status: 403, expectedKind: "auth" },
    { status: 404, expectedKind: "unsupported" },
    { status: 405, expectedKind: "unsupported" },
    { status: 502, expectedKind: "network" },
  ] as const)(
    "HTTP $status 准确分类为 $expectedKind 并给出中文提示",
    async ({ status, expectedKind }) => {
      const fetchSpy = vi.fn(async () => new Response("error", { status }));
      const result = await fetchRemoteModels(
        { baseURL: "https://api.example.com/v1", apiKey: "sk-secret-key" },
        { fetch: fetchSpy }
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe(expectedKind);
        expect(result.status).toBe(status);
        expect(result.message).not.toContain("sk-secret-key");
      }
    }
  );

  it("非法 JSON 或缺少 data 数组分类为 invalid_response", async () => {
    const notJson = await fetchRemoteModels(
      { baseURL: "https://api.example.com/v1" },
      {
        fetch: vi.fn(
          async () => new Response("<html>ok</html>", { status: 200 })
        ),
      }
    );
    expect(notJson.ok).toBe(false);
    if (!notJson.ok) expect(notJson.kind).toBe("invalid_response");

    const badShape = await fetchRemoteModels(
      { baseURL: "https://api.example.com/v1" },
      {
        fetch: vi.fn(
          async () =>
            new Response(JSON.stringify({ models: [] }), { status: 200 })
        ),
      }
    );
    expect(badShape.ok).toBe(false);
    if (!badShape.ok) expect(badShape.kind).toBe("invalid_response");
  });

  it("超时与网络异常准确分类为 timeout / network", async () => {
    const timeoutRes = await fetchRemoteModels(
      { baseURL: "https://api.example.com/v1" },
      {
        timeoutMs: 20,
        fetch: vi.fn(
          (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              });
            })
        ),
      }
    );
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) expect(timeoutRes.kind).toBe("timeout");

    const networkRes = await fetchRemoteModels(
      { baseURL: "https://api.example.com/v1" },
      {
        fetch: vi.fn(async () => {
          throw new TypeError("fetch failed");
        }),
      }
    );
    expect(networkRes.ok).toBe(false);
    if (!networkRes.ok) expect(networkRes.kind).toBe("network");
  });
});

describe("testModelConnection（单模型极简探针测连）", () => {
  it("发送 POST /chat/completions（max_tokens=1, stream=false），零重试并返回耗时", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl-probe",
            choices: [
              { index: 0, message: { role: "assistant", content: "hi" } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );

    const result = await testModelConnection(
      {
        baseURL: "https://api.openai.com/v1/",
        apiKey: "sk-probe-secret",
        model: " gpt-5.2 ",
      },
      { fetch: fetchSpy }
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer sk-probe-secret"
    );
    expect(JSON.parse(String(init.body))).toEqual({
      model: "gpt-5.2",
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
      stream: false,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model).toBe("gpt-5.2");
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(result.message).toContain("ms");
    }
  });

  it("401 / 404 / 400(model_not_found) / 429 / 500 准确分类且绝不重试或回显 apiKey", async () => {
    const cases: Array<{
      status: number;
      body: string;
      expectedKind: string;
    }> = [
      {
        status: 401,
        body: '{"error":{"message":"invalid sk-secret-123"}}',
        expectedKind: "auth",
      },
      { status: 403, body: "forbidden", expectedKind: "auth" },
      {
        status: 404,
        body: '{"error":{"message":"model not found"}}',
        expectedKind: "not_found",
      },
      {
        status: 400,
        body: '{"error":{"message":"The model `missing-x` does not exist"}}',
        expectedKind: "not_found",
      },
      {
        status: 429,
        body: '{"error":{"message":"rate limit"}}',
        expectedKind: "rate_limit",
      },
      {
        status: 500,
        body: '{"error":{"message":"upstream boom for sk-secret-123"}}',
        expectedKind: "unknown",
      },
    ];

    for (const c of cases) {
      const fetchSpy = vi.fn(
        async () => new Response(c.body, { status: c.status })
      );
      const res = await testModelConnection(
        {
          baseURL: "https://api.example.com/v1",
          apiKey: "sk-secret-123",
          model: "missing-x",
        },
        { fetch: fetchSpy }
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.kind).toBe(c.expectedKind);
        expect(res.message).not.toContain("sk-secret-123");
      }
    }
  });

  it("超时、网络错误与非法 URL 返回对应分类", async () => {
    const invalid = await testModelConnection({
      baseURL: "not-a-url",
      model: "gpt-5.2",
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.kind).toBe("invalid_url");

    const timeout = await testModelConnection(
      { baseURL: "https://api.example.com/v1", model: "gpt-5.2" },
      {
        timeoutMs: 20,
        fetch: vi.fn(
          (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              });
            })
        ),
      }
    );
    expect(timeout.ok).toBe(false);
    if (!timeout.ok) expect(timeout.kind).toBe("timeout");

    const network = await testModelConnection(
      { baseURL: "https://api.example.com/v1", model: "gpt-5.2" },
      {
        fetch: vi.fn(async () => {
          throw new Error("ECONNREFUSED");
        }),
      }
    );
    expect(network.ok).toBe(false);
    if (!network.ok) expect(network.kind).toBe("network");
  });
});
