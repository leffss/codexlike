import { useState, type ReactNode } from "react";
import type { SubagentToolCall } from "../lib/task-view";
import { ToolDetailsBody } from "./ToolDetailsBody";

/** A disclosure inside an existing dedicated surface, never a second tool card. */
export function OriginalToolDetails({
  call,
  label,
}: {
  call: SubagentToolCall;
  label?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        data-testid="original-tool-details-toggle"
        aria-expanded={open}
        className={`${label ? "flex w-full min-w-0 items-center gap-2 text-left" : ""} text-xs text-fg-subtle hover:text-fg`}
        onClick={() => setOpen((value) => !value)}
      >
        {label}
        <span className="shrink-0">
          {open ? "收起原次工具详情" : "查看原次工具详情"}
        </span>
      </button>
      {open && (
        <ToolDetailsBody
          taskId={call.taskId}
          toolCallId={call.id}
          snapshot={call.snapshot}
          arguments={call.arguments}
          output={call.output}
          running={call.running}
          testIdPrefix="tool-call"
        />
      )}
    </div>
  );
}
