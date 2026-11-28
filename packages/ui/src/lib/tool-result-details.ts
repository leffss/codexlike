import { useEffect, useState } from "react";
import type { PlanSnapshot } from "./plan-view";
import { parsePlanSteps } from "./plan-view";

/** Only explicit detail/export actions read all pages; normal views retain projections. */
export async function readToolResultField(
  taskId: string,
  callId: string,
  field: "arguments" | "output"
): Promise<string> {
  let offset: number | null = 0;
  let text = "";
  do {
    const page = await window.codexlike.tasks.toolResultDetails(
      taskId,
      callId,
      offset,
      field
    );
    text += page.text;
    offset = page.nextOffset;
  } while (offset !== null);
  return text;
}

export function usePlanDetails(plan: PlanSnapshot | undefined, open: boolean) {
  const [loaded, setLoaded] = useState<{
    id: string;
    arguments: string;
  } | null>(null);
  const [error, setError] = useState("");
  const call = plan?.call;
  const needsDetails =
    !!call?.snapshot && call.arguments.includes('"_preview"');
  const taskId = call?.taskId;
  const callId = call?.id;
  useEffect(() => {
    let alive = true;
    setError("");
    if (open && needsDetails && taskId && callId) {
      readToolResultField(taskId, callId, "arguments")
        .then((argumentsJson) => {
          if (alive) setLoaded({ id: callId, arguments: argumentsJson });
        })
        .catch((reason: unknown) => {
          if (alive) setError(String(reason));
        });
    }
    return () => {
      alive = false;
    };
  }, [open, needsDetails, taskId, callId, call?.snapshot?.ref]);
  return {
    steps:
      loaded?.id === call?.id && loaded
        ? parsePlanSteps(loaded.arguments)
        : (plan?.steps ?? []),
    error,
    loading: open && needsDetails && loaded?.id !== call?.id && !error,
  };
}
