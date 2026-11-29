import { randomUUID } from "node:crypto";
import type { TaskPersistence } from "../task/persistence";
import { defineTool } from "./define-tool";
import { parseToolArgs, expectString } from "./args";
import type {
  ToolCallRecord,
  ToolResult,
  ToolResultPage,
  ToolResultSnapshot,
  ToolResultSnapshotInfo,
} from "./types";

export const TOOL_RESULT_TEXT_BUDGET = 8192;
const encoder = new TextEncoder();

/** Valid JSON with useful top-level object/path/action fields, never a broken slice. */
export function previewToolArguments(argumentsJson: string): string {
  if (encoder.encode(argumentsJson).length <= 1024) return argumentsJson;
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return '{"preview":"参数已省略，展开查看原次参数"}';
    const fields = parsed as Record<string, unknown>;
    // A plan's states and current/next text are presentation data, not the full list.
    if (
      Array.isArray(fields.steps) &&
      fields.steps.length > 0 &&
      fields.steps.length <= 50 &&
      fields.steps.every(
        (step) =>
          typeof step === "object" &&
          step !== null &&
          typeof step.content === "string" &&
          ["completed", "in_progress", "pending"].includes(step.status)
      )
    ) {
      const steps = fields.steps as { content: string; status: string }[];
      const current = Math.max(
        0,
        steps.findIndex((step) => step.status === "in_progress") >= 0
          ? steps.findIndex((step) => step.status === "in_progress")
          : steps.findIndex((step) => step.status !== "completed") >= 0
            ? steps.findIndex((step) => step.status !== "completed")
            : steps.length - 1
      );
      const next = steps.findIndex((step) => step.status === "pending");
      const item = (index: number) =>
        index < 0
          ? undefined
          : { index, content: clipToolText(steps[index]!.content, 192) };
      return JSON.stringify({
        _preview: {
          plan: {
            statuses: steps
              .map((step) =>
                step.status === "completed"
                  ? "c"
                  : step.status === "in_progress"
                    ? "i"
                    : "p"
              )
              .join(""),
            current: item(current),
            next: item(next),
          },
        },
      });
    }

    const metadata: Record<string, number> = {};
    if (typeof fields.content === "string")
      metadata.contentCharacters = fields.content.length;
    if (typeof fields.patch === "string")
      metadata.patchChangedLines = fields.patch
        .split("\n")
        .filter((line) => line.startsWith("+") || line.startsWith("-")).length;
    const result: Record<string, unknown> = Object.keys(metadata).length
      ? { _preview: metadata }
      : {};
    const priority = [
      "path",
      "url",
      "selector",
      "action",
      "operation",
      "pattern",
      "query",
      "sessionId",
      "offset",
      "limit",
      "command",
      "patch",
      "content",
      "text",
    ];
    const keys = Object.keys(parsed)
      .filter((key) => key !== "_preview")
      .sort((left, right) => {
        const rank = (key: string) => {
          const index = priority.indexOf(key);
          return index === -1 ? priority.length : index;
        };
        return (
          rank(left) - rank(right) || (left < right ? -1 : left > right ? 1 : 0)
        );
      });
    for (const key of keys) {
      const value: unknown = (parsed as Record<string, unknown>)[key];
      const candidate = {
        ...result,
        [key]:
          typeof value === "string"
            ? `${clipToolText(value, 256)}${encoder.encode(value).length > 256 ? "…" : ""}`
            : typeof value === "number" ||
                typeof value === "boolean" ||
                value === null
              ? value
              : "（展开查看）",
      };
      if (encoder.encode(JSON.stringify(candidate)).length > 960) break;
      Object.assign(result, candidate);
    }
    return JSON.stringify(result);
  } catch {
    return '{"preview":"无效 JSON；展开查看原次参数"}';
  }
}

/** Dedicated delegation surfaces use the same bounded parameter projection. */
export function previewDelegation(task: string): string {
  return encoder.encode(task).length <= 1024
    ? task
    : `${clipToolText(task, 256)}…（展开查看）`;
}

/** Capture parameters before the start event, so expanding a running call is lazy too. */
export function startToolResultCapture(
  store: Pick<TaskPersistence, "insertToolResultSnapshot">,
  call: ToolCallRecord,
  executorId: string | null = null
): ToolCallRecord {
  const info: ToolResultSnapshotInfo = {
    ref: randomUUID(),
    outputBytes: 0,
    argumentBytes: encoder.encode(call.arguments).length,
    completeness: "complete",
    captureState: "pending",
  };
  try {
    store.insertToolResultSnapshot({
      ...call,
      ...info,
      executorId,
      toolCallId: call.id,
    });
    return { ...call, snapshot: info };
  } catch {
    return call;
  }
}

/** Unicode-safe byte clipping; exported for projections in subsequent consumers. */
export function clipToolText(
  text: string,
  bytes: number,
  tail = false
): string {
  const data = encoder.encode(text);
  if (data.length <= bytes) return text;
  let start = tail ? data.length - bytes : 0;
  let end = tail ? data.length : bytes;
  while (start < end && (data[start]! & 0xc0) === 0x80) start++;
  while (end > start && (data[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(data.subarray(start, end));
}

/** Deterministic bounded evidence, with room left for the reference and metadata. */
export function projectToolResult(
  output: string,
  info?: ToolResultSnapshotInfo,
  budget = TOOL_RESULT_TEXT_BUDGET,
  tool?: Pick<ToolCallRecord, "toolName" | "arguments"> & { isError?: boolean }
): string {
  const sourceNote =
    info?.completeness === "source-limited"
      ? `\n[来源未完整采集：${clipToolText(info.sourceNote ?? "未采集的内容不能从此快照恢复", 512)}]`
      : "";
  if (encoder.encode(output + sourceNote).length <= budget)
    return output + sourceNote;
  let identity = "";
  if (tool) {
    let target = "";
    try {
      const args = JSON.parse(tool.arguments) as Record<string, unknown>;
      target = ["path", "url", "pattern", "query", "selector"]
        .map((key) => args[key])
        .filter((value) => typeof value === "string")
        .join(" · ");
    } catch {
      /* Original result remains usable when arguments are malformed. */
    }
    identity = `[工具 ${clipToolText(tool.toolName, 256)} · ${tool.isError ? "返回错误" : "返回成功"}${target ? `：${clipToolText(target, 512)}` : ""}]\n`;
  }
  const errors = output
    .split(/\r?\n/)
    .filter((line) =>
      /error|fail|exception|错误|失败|退出码|超时|中断/i.test(line)
    );
  const evidence = clipToolText(
    errors.join("\n"),
    Math.min(1024, Math.floor(budget / 4)),
    true
  );
  const hint = info
    ? `\n[投影已省略；本次捕获 ${info.outputBytes} 字节；快照 ${info.ref}。用 read_tool_result({"ref":"${info.ref}","offset":0}) 分页读取原次内容。]${sourceNote}`
    : "\n[投影已省略；操作已执行但详情保存失败，省略内容无法补读。]";
  const excerptBytes = Math.max(
    0,
    Math.min(
      2048,
      Math.floor(
        (budget -
          encoder.encode(identity + hint + evidence + "\n…\n\n…\n").length) /
          2
      )
    )
  );
  // Keep several concrete locations/sources instead of letting one huge match
  // consume the entire preview. Unrecognised output keeps the raw head/tail fallback.
  const entries =
    tool?.toolName === "web_search"
      ? output.split(/\n\n(?=\d+\. )/)
      : tool &&
          ["grep", "glob", "read_file", "apply_patch"].includes(tool.toolName)
        ? output.split("\n").filter(Boolean)
        : [];
  if (entries.length > 1) {
    const excerptBudget = excerptBytes * 2;
    const selected = entries.slice(0, 12);
    const separator = "\n…\n";
    const separatorBytes =
      encoder.encode(separator).length * (selected.length - 1);
    const perEntry = Math.max(
      0,
      Math.floor((excerptBudget - separatorBytes) / selected.length)
    );
    const preview = selected
      .map((entry) => clipToolText(entry, perEntry))
      .join(separator);
    return `${identity}${preview}\n…\n${evidence}${hint}`;
  }
  return `${identity}${clipToolText(output, excerptBytes)}\n…\n${evidence}\n…\n${clipToolText(output, excerptBytes, true)}${hint}`;
}

/** One entry point for migrated tools: capture, then derive lightweight projections. */
export function captureToolResult(
  store: Pick<TaskPersistence, "insertToolResultSnapshot">,
  call: ToolCallRecord,
  result: ToolResult,
  executorId: string | null = null
): ToolCallRecord {
  if (call.toolName === "read_tool_result")
    return {
      ...call,
      arguments: previewToolArguments(call.arguments),
      output: result.output,
      isError: result.isError,
    };
  const captured = result.captured ?? {
    output: result.output,
    completeness: "complete" as const,
  };
  const info: ToolResultSnapshotInfo = {
    ref: call.snapshot?.ref ?? randomUUID(),
    outputBytes: encoder.encode(captured.output).length,
    argumentBytes: encoder.encode(call.arguments).length,
    completeness: captured.completeness,
    captureState: "complete",
    ...(captured.sourceNote
      ? { sourceNote: clipToolText(captured.sourceNote, 512) }
      : {}),
  };
  try {
    store.insertToolResultSnapshot({
      ...call,
      ...info,
      executorId,
      toolCallId: call.id,
      output: captured.output,
      isError: result.isError,
    });
    return {
      ...call,
      arguments: previewToolArguments(call.arguments),
      output: projectToolResult(
        captured.output,
        info,
        TOOL_RESULT_TEXT_BUDGET,
        { ...call, isError: result.isError }
      ),
      isError: result.isError,
      snapshot: info,
      resultSaveStatus: "saved",
    };
  } catch {
    const output = projectToolResult(captured.output, undefined, 7000, {
      ...call,
      isError: result.isError,
    });
    const { snapshot: _snapshot, ...withoutRef } = call;
    return {
      ...withoutRef,
      arguments: previewToolArguments(call.arguments),
      output: `${clipToolText(output, 7000)}\n[操作已执行但详情保存失败；不会自动重新执行。]`,
      isError: result.isError,
      resultSaveStatus: "failed",
    };
  }
}

/** All offsets are UTF-8 byte offsets. Invalid boundaries are rejected explicitly. */
export function readToolResultPage(
  snapshot: ToolResultSnapshot | null,
  offset = 0,
  field: "output" | "arguments" = "output"
): ToolResultPage {
  if (!snapshot) throw new Error("工具结果快照不存在或无权读取");
  if (field === "output" && snapshot.captureState === "pending")
    throw new Error("工具结果尚未完成，原次输出不可读取");
  const data = encoder.encode(snapshot[field]);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > data.length ||
    (offset < data.length && (data[offset]! & 0xc0) === 0x80)
  )
    throw new Error("工具结果分页位置越界或不在 Unicode 字符边界");
  // JSON escaping can use six bytes per source character (e.g. control chars).
  // Size the complete serialized response, not just the raw page text.
  let end = Math.min(data.length, offset + 7000);
  const page: ToolResultPage = {
    ref: snapshot.ref,
    field,
    text: "",
    offset,
    nextOffset: null,
    totalBytes: data.length,
    completeness: snapshot.completeness,
    ...(snapshot.sourceNote
      ? { sourceNote: clipToolText(snapshot.sourceNote, 512) }
      : {}),
  };
  do {
    while (end > offset && end < data.length && (data[end]! & 0xc0) === 0x80)
      end--;
    page.text = new TextDecoder().decode(data.subarray(offset, end));
    page.nextOffset = end < data.length ? end : null;
    if (encoder.encode(JSON.stringify(page)).length <= TOOL_RESULT_TEXT_BUDGET)
      return page;
    end -= Math.max(1, Math.floor((end - offset) / 8));
  } while (end >= offset);
  throw new Error("工具结果元数据超过分页预算");
}

export function createReadToolResultTool(
  store: Pick<TaskPersistence, "toolResultSnapshot">,
  taskId: string,
  executorId: string | null = null
) {
  return defineTool({
    name: "read_tool_result",
    description:
      "只读分页读取原次工具结果快照，不重新执行原工具。ref 来自工具结果；offset 为上一页 nextOffset，缺省 0。每页最多 8 KiB；nextOffset=null 表示结束。",
    permission: "readonly",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string" },
        offset: { type: "integer", minimum: 0 },
      },
      required: ["ref"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = parseToolArgs(input);
      const ref = expectString(args, "ref");
      const offset = args.offset === undefined ? 0 : args.offset;
      if (typeof offset !== "number") throw new Error("offset 必须为整数");
      const snapshot = store.toolResultSnapshot(taskId, ref);
      if (snapshot && snapshot.executorId !== executorId)
        throw new Error("无权读取其他执行者的工具结果快照");
      return {
        output: JSON.stringify(readToolResultPage(snapshot, offset)),
        isError: false,
      };
    },
  });
}
