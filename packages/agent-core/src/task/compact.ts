import { generateText, type LanguageModel } from "ai";

import { toModelMessage } from "../context/stored-message";
import { describeModelError } from "./errors";
import type { TaskPersistence } from "./persistence";
import type { CompactResult, StoredMessage } from "./types";
import { settleTaskUsage } from "./usage";

const COMPACT_SYSTEM_PROMPT = [
  "你是对话历史压缩器。请把提供的任务历史压缩为一份摘要，",
  "供后续对话作为上下文继续任务。要求：",
  "- 保留任务目标、关键决策与结论、涉及的文件路径与命令、尚未完成的事项；",
  "- 保留用户问答中的答案、自定义文本、跳过状态与关键决策，区分主任务与子代理来源；",
  "- 丢弃寒暄、重复与无关内容；",
  "- 直接输出摘要正文，不要任何前后缀说明。",
].join("\n");

interface CompactHistory {
  older: StoredMessage[];
  kept: StoredMessage[];
}

export function prepareCompactHistory(
  history: readonly StoredMessage[],
  keepRounds: number
): CompactHistory {
  const messages = structuredClone(
    history.filter((message) => message.role !== "error")
  );
  // 摘要与续跑指令映射到模型的 user 角色，但只有用户原始发言开启新轮次。
  const turnStarts = messages.flatMap((message, index) =>
    message.role === "user" ? [index] : []
  );
  if (turnStarts.length <= keepRounds) {
    throw new Error(`当前历史不超过最近 ${keepRounds} 轮，没有可压缩的内容`);
  }
  const keptStart = turnStarts[turnStarts.length - keepRounds];
  return {
    older: messages.slice(0, keptStart),
    kept: messages.slice(keptStart),
  };
}

function serializeHistory(messages: readonly StoredMessage[]): string {
  const lines = messages.map((message) => {
    const { role, content } = toModelMessage(message);
    return `[${role}] ${content}`;
  });
  return `以下是一次 coding agent 任务的既有对话历史（按时间顺序）：\n\n${lines.join("\n\n")}`;
}

interface CompactHistoryOptions {
  taskId: string;
  history: CompactHistory;
  persistence: Pick<TaskPersistence, "addTaskUsage" | "replaceHistory">;
  model: () => LanguageModel;
  maxRetries: number;
  signal?: AbortSignal;
  now: () => string;
  generateId: () => string;
}

export async function compactHistory({
  taskId,
  history,
  persistence,
  model,
  maxRetries,
  signal,
  now,
  generateId,
}: CompactHistoryOptions): Promise<CompactResult> {
  let summary: string;
  try {
    const result = await generateText({
      model: model(),
      system: COMPACT_SYSTEM_PROMPT,
      abortSignal: signal,
      maxRetries,
      prompt: [{ role: "user", content: serializeHistory(history.older) }],
    });
    // 已发生的辅助模型调用仍计入任务用量，即使用户随后中断。
    await settleTaskUsage(
      result.usage,
      (delta) => persistence.addTaskUsage(taskId, delta),
      "main"
    );
    signal?.throwIfAborted();
    summary = result.text.trim();
  } catch (error) {
    throw new Error(describeModelError(error, maxRetries), { cause: error });
  }
  if (summary === "") {
    throw new Error("压缩失败：模型返回了空摘要，请重试");
  }

  const summaryMessage: StoredMessage = {
    id: generateId(),
    taskId,
    role: "compact-summary",
    content: summary,
    createdAt:
      [...history.older, ...history.kept]
        .map((message) => message.createdAt)
        .sort()[0] ?? now(),
  };
  const compactedMessages = history.older.length;
  // 保留消息的 ID 和时间戳，沿用现有交互归属与时间线顺序。
  persistence.replaceHistory(
    taskId,
    [summaryMessage, ...history.kept],
    {
      id: generateId(),
      taskId,
      summary,
      messagesCompacted: compactedMessages,
      createdAt: now(),
    },
    history.kept[0]?.createdAt
  );
  return { summaryMessage, keptMessages: history.kept, compactedMessages };
}
