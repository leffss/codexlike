import type {
  ToolCallRecord,
  ToolResultSnapshotInfo,
} from "@codexlike/agent-core";

export function detailSaveFailed(
  status?: ToolCallRecord["resultSaveStatus"]
): boolean {
  return status === "failed";
}

/** Concrete evidence wins over an identity header or a persistence warning. */
export function toolFailureReason(
  output: string,
  snapshot?: ToolResultSnapshotInfo,
  status?: ToolCallRecord["resultSaveStatus"]
): string {
  const lines = output
    .split(/\r?\n/)
    .filter(
      (line) =>
        !line.startsWith("[工具 ") &&
        !line.includes("read_tool_result") &&
        !(
          detailSaveFailed(status) && line.includes("操作已执行但详情保存失败")
        ) &&
        !line.startsWith("[投影") &&
        !line.startsWith("[来源")
    );
  const errors = lines.filter((line) =>
    /error|fail|exception|错误|失败|退出码|超时|中断/i.test(line)
  );
  const text =
    errors.slice(-2).join(" · ") ||
    snapshot?.sourceNote ||
    lines.filter((line) => line.trim() && line !== "…").join(" · ");
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > 200 ? `${single.slice(0, 200)}…` : single;
}
