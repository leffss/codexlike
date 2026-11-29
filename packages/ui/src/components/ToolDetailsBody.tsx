import { useEffect, useState } from "react";
import type {
  ToolResultPage,
  ToolResultSnapshotInfo,
} from "@codexlike/agent-core";

/** Mounted only while expanded. A single page is retained for each field. */
function SnapshotPage(props: {
  taskId: string;
  toolCallId: string;
  field: "arguments" | "output";
  testIdPrefix: string;
}) {
  const [offsets, setOffsets] = useState([0]);
  const [page, setPage] = useState<ToolResultPage | null>(null);
  const [error, setError] = useState("");
  const offset = offsets[offsets.length - 1]!;
  useEffect(() => {
    let active = true;
    setPage(null);
    setError("");
    window.codexlike.tasks
      .toolResultDetails(props.taskId, props.toolCallId, offset, props.field)
      .then((result) => {
        if (active) setPage(result);
      })
      .catch((reason: unknown) => {
        if (active)
          setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      active = false;
    };
  }, [props.taskId, props.toolCallId, props.field, offset]);
  return (
    <>
      <pre
        data-testid={`${props.testIdPrefix}-${props.field}`}
        data-page-offset={page?.offset}
        className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-code-bg p-2 font-mono text-xs text-code-fg"
      >
        {error ||
          (page === null
            ? "详情加载中…"
            : props.field === "arguments" &&
                offset === 0 &&
                page.nextOffset === null
              ? prettyJson(page.text)
              : page.text)}
      </pre>
      {page && (
        <div className="mt-1 flex items-center gap-2 text-xs text-fg-subtle">
          <span>
            {offset}–{page.nextOffset ?? page.totalBytes} / {page.totalBytes}{" "}
            字节{page.nextOffset === null ? " · 已到末尾" : ""}
          </span>
          {offsets.length > 1 && (
            <button
              type="button"
              onClick={() => setOffsets((previous) => previous.slice(0, -1))}
            >
              上一页
            </button>
          )}
          {page.nextOffset !== null && (
            <button
              type="button"
              data-testid={`${props.testIdPrefix}-${props.field}-next`}
              onClick={() =>
                setOffsets((previous) => [...previous, page.nextOffset!])
              }
            >
              下一页
            </button>
          )}
          {page.completeness === "source-limited" && (
            <span>来源未完整采集：{page.sourceNote}</span>
          )}
        </div>
      )}
    </>
  );
}

/** 主/子工具共用的安全文本详情；新快照分页读取，旧记录保持当时保存的文本。 */
export function ToolDetailsBody(props: {
  taskId?: string;
  toolCallId?: string;
  snapshot?: ToolResultSnapshotInfo;
  arguments: string;
  output: string;
  running?: boolean;
  testIdPrefix: "tool-call" | "subagent-tool" | "terminal-read";
}) {
  if (props.snapshot && props.taskId && props.toolCallId) {
    const key = `${props.snapshot.ref}-${props.snapshot.outputBytes}-${props.running}`;
    return (
      <>
        <details className="group mb-2" open>
          <summary className="cursor-pointer text-xs text-fg-subtle">
            参数
          </summary>
          <SnapshotPage
            key={`arguments-${key}`}
            taskId={props.taskId}
            toolCallId={props.toolCallId}
            field="arguments"
            testIdPrefix={props.testIdPrefix}
          />
        </details>
        <div className="text-xs text-fg-subtle">
          原次输出{props.running ? "（执行中…）" : ""}
        </div>
        {props.running ? (
          <div data-testid={`${props.testIdPrefix}-output`}>（执行中…）</div>
        ) : (
          <SnapshotPage
            key={`output-${key}`}
            taskId={props.taskId}
            toolCallId={props.toolCallId}
            field="output"
            testIdPrefix={props.testIdPrefix}
          />
        )}
      </>
    );
  }
  return (
    <>
      <details className="group mb-2" open>
        <summary className="cursor-pointer text-xs text-fg-subtle">
          参数
        </summary>
        <pre
          data-testid={`${props.testIdPrefix}-arguments`}
          className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-code-bg p-2 font-mono text-xs text-code-fg"
        >
          {prettyJson(props.arguments)}
        </pre>
      </details>
      <div className="text-xs text-fg-subtle">输出</div>
      <pre
        data-testid={`${props.testIdPrefix}-output`}
        className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-code-bg p-2 font-mono text-xs text-code-fg"
      >
        {props.output === "" && props.running ? "（执行中…）" : props.output}
      </pre>
    </>
  );
}

function prettyJson(argsJson: string): string {
  try {
    return JSON.stringify(JSON.parse(argsJson), null, 2);
  } catch {
    return argsJson;
  }
}
