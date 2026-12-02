import type { StoredMessage } from "./types";

export interface ProposedPlanPart {
  kind: "text" | "plan";
  content: string;
  complete: boolean;
}

export interface ProposedPlanRange extends ProposedPlanPart {
  /** Raw response offsets; end includes a closing delimiter when present. */
  start: number;
  end: number;
}

export function parseProposedPlan(content: string): ProposedPlanPart[] {
  return parseProposedPlanRanges(content).map(
    ({ kind, content, complete }) => ({
      kind,
      content,
      complete,
    })
  );
}

/** Reparse the accumulated raw response so split markers and restart use identical rules.
 * Markers are standalone lines outside fenced or indented code, including inside a plan.
 */
export function parseProposedPlanRanges(content: string): ProposedPlanRange[] {
  const parts: ProposedPlanRange[] = [];
  let offset = 0;
  let start = 0;
  let kind: "text" | "plan" = "text";
  let buffer = "";
  let fence: { marker: string; length: number } | undefined;
  const flush = (complete: boolean, end = offset) => {
    if (buffer || kind === "plan")
      parts.push({ kind, content: buffer, complete, start, end });
    buffer = "";
  };
  for (const line of content.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const lineStart = offset;
    offset += line.length;
    const bare = line.replace(/\r?\n$/, "");
    const code = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(bare);
    if (fence) {
      if (
        code &&
        code[1]![0] === fence.marker &&
        code[1]!.length >= fence.length &&
        !code[2]!.trim()
      )
        fence = undefined;
      buffer += line;
      continue;
    }
    if (code) {
      fence = { marker: code[1]![0]!, length: code[1]!.length };
      buffer += line;
      continue;
    }
    if (/^ {0,3}<proposed_plan>\s*$/.test(bare) && kind === "text") {
      flush(true, lineStart);
      start = offset;
      kind = "plan";
      continue;
    }
    if (/^ {0,3}<\/proposed_plan>\s*$/.test(bare) && kind === "plan") {
      flush(true);
      start = offset;
      kind = "text";
      continue;
    }
    // Do not flash a partially streamed delimiter. Full raw text remains persisted.
    const marker = /^ {0,3}(<.*)$/.exec(bare)?.[1];
    const expected = kind === "text" ? "<proposed_plan>" : "</proposed_plan>";
    if (
      !line.endsWith("\n") &&
      marker &&
      marker !== expected &&
      expected.startsWith(marker)
    ) {
      if (kind === "text") {
        flush(true, lineStart);
        start = offset;
        kind = "plan";
      }
      continue;
    }
    buffer += line;
  }
  flush(kind === "text");
  return parts;
}

/** A new user turn or any later unfinished/ordinary response invalidates older proposals. */
export function latestProposedPlan(
  messages: Pick<
    StoredMessage,
    "id" | "role" | "content" | "collaborationMode" | "aborted"
  >[]
): { messageId: string; content: string } | null {
  let latest: { messageId: string; content: string } | null = null;
  for (const message of messages) {
    if (
      message.role === "user" ||
      message.role === "error" ||
      message.role === "compact-summary"
    )
      latest = null;
    if (message.role !== "assistant") continue;
    latest = null;
    if (message.collaborationMode !== "plan" || message.aborted) continue;
    const plans = parseProposedPlan(message.content).filter(
      (part) => part.kind === "plan"
    );
    const plan = plans.at(-1);
    if (plan?.complete && plan.content.trim())
      latest = { messageId: message.id, content: plan.content.trim() };
  }
  return latest;
}
