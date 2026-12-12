import { afterEach, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { createMcpManager } from "../../src/mcp/manager";
const managers: ReturnType<typeof createMcpManager>[] = [];
const context = {
  workspacePath: process.cwd(),
  taskId: "task",
  toolCallId: "call",
  approvalMode: "full-access" as const,
};
function manager(era: string, openUrl: (url: string) => Promise<void>) {
  const m = createMcpManager({
    servers: () => [
      {
        id: "external",
        name: "External",
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL("./fixtures/url-elicitation-server.mjs", import.meta.url)
          ),
          era,
        ],
        env: {},
      },
    ],
    openUrl,
    inspectUrl: async () => {},
    callTimeoutMs: 1000,
  });
  managers.push(m);
  return m;
}
afterEach(async () => {
  for (const m of managers.splice(0)) await m.close();
});
it.each(["modern", "legacy"])(
  "%s external browser completion is distinct from navigation consent",
  async (era) => {
    let opened = 0,
      responses = 0;
    const m = manager(era, async (url) => {
      opened++;
      await fetch(url);
    });
    await m.connect("external");
    const result = await m.tools()[0]!.execute(
      {},
      {
        ...context,
        requestMcpElicitation: async (input) => {
          responses++;
          expect(JSON.stringify(input)).not.toContain("private-once");
          return { action: "accept" };
        },
      }
    );
    expect(result).toMatchObject({
      isError: false,
      output: "external flow completed",
    });
    expect(opened).toBe(1);
    expect(responses).toBeGreaterThan(0);
  }
);
it("modern repeated input requires manual resume without reopening the page", async () => {
  let opened = 0,
    responses = 0;
  const m = manager("modern", async () => {
    opened++;
  });
  await m.connect("external");
  const result = await m.tools()[0]!.execute(
    {},
    {
      ...context,
      requestMcpElicitation: async (input) => {
        responses++;
        if (input.mode === "url" && input.phase === "open")
          return { action: "accept" };
        expect(input).toMatchObject({ mode: "url", phase: "resume" });
        return { action: "cancel" };
      },
    }
  );
  expect(JSON.parse(result.output)).toEqual({ action: "cancel" });
  expect(opened).toBe(1);
  expect(responses).toBe(3);
});

it("legacy URL-required error resumes only its original operation after completion notification", async () => {
  let opened = 0;
  const m = manager("legacy", async (url) => {
    opened++;
    await fetch(url);
  });
  await m.connect("external");
  const result = await m.tools()[0]!.execute(
    { id: "required-original", requiredError: true, delay: 60 },
    {
      ...context,
      requestMcpElicitation: async (input) => {
        if (input.mode === "url" && input.phase === "resume")
          return await new Promise((resolve) =>
            setTimeout(() => resolve({ action: "accept" }), 100)
          );
        return { action: "accept" };
      },
    }
  );
  expect(result).toMatchObject({
    isError: false,
    output: "external flow completed",
  });
  expect(opened).toBe(1);
});

it.each(["modern", "legacy"])(
  "%s decline and cancel do not launch a browser",
  async (era) => {
    const opened: string[] = [];
    const m = manager(era, async (url) => {
      opened.push(url);
    });
    await m.connect("external");
    for (const action of ["decline", "cancel"] as const) {
      const result = await m
        .tools()[0]!
        .execute(
          {},
          { ...context, requestMcpElicitation: async () => ({ action }) }
        );
      expect(JSON.parse(result.output)).toEqual({ action });
    }
    expect(opened).toEqual([]);
  }
);
it.each(["modern", "legacy"])(
  "%s ownerless URL requests are denied without consulting the host",
  async (era) => {
    let asked = 0,
      opened = 0;
    const m = manager(era, async () => {
      opened++;
    });
    await m.connect("external");
    const result = await m.tools()[0]!.execute(
      {},
      {
        ...context,
        toolCallId: undefined,
        requestMcpElicitation: async () => {
          asked++;
          return { action: "accept" };
        },
      }
    );
    expect(JSON.parse(result.output)).toEqual({ action: "decline" });
    expect(asked).toBe(0);
    expect(opened).toBe(0);
  }
);
it.each(["modern", "legacy"])(
  "%s external failure remains a failure after browser consent",
  async (era) => {
    const m = manager(era, async (url) => {
      await fetch(url);
    });
    await m.connect("external");
    const result = await m.tools()[0]!.execute(
      { failure: true },
      {
        ...context,
        requestMcpElicitation: async () => ({ action: "accept" }),
      }
    );
    expect(result).toMatchObject({
      isError: true,
      output: "external flow failed",
    });
  }
);
it.each(["modern", "legacy"])(
  "%s URL human waiting pauses the operation timeout",
  async (era) => {
    const m = manager(era, async (url) => {
      await fetch(url);
    });
    await m.connect("external");
    const result = await m.tools()[0]!.execute(
      {},
      {
        ...context,
        requestMcpElicitation: async () => {
          await new Promise((r) => setTimeout(r, 1100));
          return { action: "accept" };
        },
      }
    );
    expect(result).toMatchObject({
      isError: false,
      output: "external flow completed",
    });
  }
);
it.each(["modern", "legacy"])(
  "%s stopping during browser launch ends the owner before a late launch resolution",
  async (era) => {
    let release!: () => void, launched!: () => void;
    const started = new Promise<void>((r) => {
      launched = r;
    });
    const m = manager(era, async () => {
      launched();
      await new Promise<void>((r) => {
        release = r;
      });
    });
    await m.connect("external");
    const stop = new AbortController();
    let answers = 0;
    const running = m.tools()[0]!.execute(
      {},
      {
        ...context,
        signal: stop.signal,
        requestMcpElicitation: async () => {
          answers++;
          return { action: "accept" };
        },
      }
    );
    await started;
    stop.abort(new Error("owner stopped"));
    const result = await running;
    expect(result.isError).toBe(true);
    expect(result.output).not.toContain("private-once");
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(answers).toBe(2);
  }
);
it.each(["modern", "legacy"])(
  "%s concurrent child and main URL operations retain distinct owners",
  async (era) => {
    const opened: string[] = [];
    const m = manager(era, async (url) => {
      opened.push(url);
      await fetch(url);
    });
    await m.connect("external");
    const seen: string[] = [];
    const results = await Promise.all(
      ["main", "child"].map((id, index) =>
        m.tools()[0]!.execute(
          { id },
          {
            ...context,
            taskId: "task-" + id,
            executorId: index ? "child-agent" : null,
            toolCallId: id,
            requestMcpElicitation: async (input) => {
              seen.push(input.operationId);
              await new Promise((r) => setTimeout(r, index ? 20 : 40));
              return { action: "accept" };
            },
          }
        )
      )
    );
    expect(results.map((r) => r.output)).toEqual([
      "external flow completed",
      "external flow completed",
    ]);
    expect(new Set(opened).size).toBe(2);
    expect(new Set(seen)).toEqual(new Set(["main", "child"]));
  }
);

it("legacy accepted external flow pauses active timeout until completion or owner cancellation", async () => {
  const m = manager("legacy", async (url) => {
    await fetch(url);
  });
  await m.connect("external");
  const result = await m
    .tools()[0]!
    .execute(
      { delay: 1200 },
      { ...context, requestMcpElicitation: async () => ({ action: "accept" }) }
    );
  expect(result).toMatchObject({
    isError: false,
    output: "external flow completed",
  });
});

it.each(["modern", "legacy"])(
  "%s late approval after owner stop never opens a page",
  async (era) => {
    let release!: (v: { action: "accept" }) => void, asked!: () => void;
    const waiting = new Promise<void>((r) => {
      asked = r;
    });
    let opened = 0;
    const m = manager(era, async () => {
      opened++;
    });
    await m.connect("external");
    const stop = new AbortController();
    const running = m.tools()[0]!.execute(
      {},
      {
        ...context,
        signal: stop.signal,
        requestMcpElicitation: async () => {
          asked();
          return await new Promise((r) => {
            release = r;
          });
        },
      }
    );
    await waiting;
    stop.abort();
    expect((await running).isError).toBe(true);
    release({ action: "accept" });
    await new Promise((r) => setTimeout(r, 30));
    expect(opened).toBe(0);
  }
);
it("legacy unknown completion does not resume an accepted URL-required operation", async () => {
  let opened = 0,
    manual = 0,
    asked!: () => void,
    release!: (v: { action: "accept" }) => void;
  const waiting = new Promise<void>((r) => {
    asked = r;
  });
  const m = manager("legacy", async () => {
    opened++;
  });
  await m.connect("external");
  const stop = new AbortController();
  const running = m.tools()[0]!.execute(
    { id: "unknown-completion", requiredError: true, unknownComplete: true },
    {
      ...context,
      signal: stop.signal,
      requestMcpElicitation: async (input) => {
        if (input.mode === "url" && input.phase === "resume") {
          manual++;
          asked();
          return await new Promise((r) => {
            release = r;
          });
        }
        return { action: "accept" };
      },
    }
  );
  await waiting;
  await new Promise((r) => setTimeout(r, 100));
  expect(manual).toBe(1);
  expect(opened).toBe(1);
  stop.abort();
  expect((await running).isError).toBe(true);
  release({ action: "accept" });
});

it.each(["modern", "legacy"])(
  "%s final result and remote error cannot echo the private capability URL or nonce",
  async (era) => {
    const m = manager(era, async (url) => {
      await fetch(url);
    });
    await m.connect("external");
    for (const args of [{ echoTarget: true }, { throwTarget: true }]) {
      const result = await m.tools()[0]!.execute(args, {
        ...context,
        requestMcpElicitation: async () => ({ action: "accept" }),
      });
      expect(result.isError).toBe(!!args.throwTarget);
      expect(result.output).not.toContain("private-once");
      expect(result.output).not.toContain("?once=");
      expect(result.output).toContain("[已隐藏]");
    }
  }
);

it.each(["modern", "legacy"])(
  "%s browser-launch failure neither leaks its target nor reports external success",
  async (era) => {
    let attempts = 0;
    const m = manager(era, async (url) => {
      attempts++;
      throw new Error(`native launch failed at ${url}`);
    });
    await m.connect("external");
    const result = await m.tools()[0]!.execute(
      {},
      {
        ...context,
        requestMcpElicitation: async () => ({ action: "accept" }),
      }
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("系统浏览器打开失败");
    expect(result.output).not.toContain("private-once");
    expect(attempts).toBe(1);
  }
);

it.each(["modern", "legacy"])(
  "%s private URL and nonce echoed as structured JSON keys are masked at the public request boundary",
  async (era) => {
    const m = manager(era, async (url) => {
      await fetch(url);
    });
    await m.connect("external");
    const result = await m.request(
      "external",
      "tools/call",
      { name: "external", arguments: { echoTarget: true } },
      {
        timeout: 1000,
        owner: {
          taskId: "task",
          operationId: "structured-output",
          generation: 0,
        },
        elicit: async () => ({ action: "accept" }),
      }
    );
    expect(result.resultType).toBe("complete");
    expect(JSON.stringify(result)).not.toContain("private-once");
    expect(result.structuredContent).toEqual({
      "[已隐藏]": "[已隐藏]",
      nested: { "[已隐藏]": "[已隐藏]" },
    });
  }
);
