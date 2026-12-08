import type { MessageSegment } from "./task-view";
import { subagentExportMarkdown } from "./subagent-export";

const INVALID_FILENAME_CHARS = /[<>:"/\\|?*]+/g;

export function taskExportFileName(title: string | null | undefined): string {
  const withoutControls = Array.from(title ?? "")
    .map((ch) => (ch.charCodeAt(0) < 0x20 ? "-" : ch))
    .join("");
  const cleaned = withoutControls
    .replace(INVALID_FILENAME_CHARS, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return `${cleaned || "任务记录"}.md`;
}

/**
 * 主任务全量时间线导出（ADR 0047，GLOSSARY「压缩检查点」「消息流」）：
 * 按时间线顺序完整输出压缩检查点前后的全部对话轮次、过程段（思考、工具调用、
 * 子代理、终端、完成判定）与压缩检查点摘要。本地临时 `/status` 报告段不纳入。
 */
export function taskExportMarkdown(input: {
  title: string;
  items: readonly MessageSegment[];
}): string {
  const title = input.title.trim() || "未命名任务";
  const blocks: string[] = [`# ${title}`];

  for (const segment of input.items) {
    switch (segment.kind) {
      case "status":
        // 本地临时状态报告不属任务历史记录
        break;
      case "user": {
        const parts = [segment.content];
        if (segment.mentions && segment.mentions.length > 0) {
          const paths = segment.mentions
            .map((mention) => `\`${mention.path}\``)
            .join("、");
          parts.push(`- 文件引用：${paths}`);
        }
        if (segment.questionAnswers && segment.questionAnswers.length > 0) {
          const answerLines = segment.questionAnswers.flatMap((snapshot) =>
            snapshot.answers.map((answer) => {
              const selected = answer.selectedOptions.join("、");
              const note = answer.text.trim();
              const value =
                answer.status === "skipped"
                  ? "已跳过"
                  : [selected, note].filter(Boolean).join(" — ") || "未填写";
              return `- ${answer.question}：${value}`;
            })
          );
          if (answerLines.length > 0) {
            parts.push(`### 已提交问答\n\n${answerLines.join("\n")}`);
          }
        }
        blocks.push(`## 用户\n\n${parts.join("\n\n")}`);
        break;
      }
      case "thinking":
        if (segment.content.trim()) {
          blocks.push(`### 思考\n\n${segment.content}`);
        }
        break;
      case "tool-call": {
        const status = segment.isError ? "失败" : "成功";
        const refLine = segment.snapshot?.ref
          ? `\n快照引用：\`${segment.snapshot.ref}\``
          : "";
        const argsBlock = segment.arguments.trim()
          ? `\n\n参数：\n\`\`\`json\n${segment.arguments}\n\`\`\``
          : "";
        const outputBlock = segment.output.trim()
          ? `\n\n输出：\n\`\`\`\n${segment.output}\n\`\`\``
          : "";
        blocks.push(
          `### 工具调用：${segment.toolName}（${status}）${refLine}${argsBlock}${outputBlock}`
        );
        break;
      }
      case "subagent": {
        const rendered = subagentExportMarkdown(segment)
          .split("\n")
          .map((line) => (line.startsWith("#") ? `##${line}` : line))
          .join("\n");
        blocks.push(rendered);
        break;
      }
      case "terminal": {
        const name = segment.title ?? segment.name;
        const status = segment.status === "running" ? "运行中" : "已退出";
        blocks.push(
          `### 终端会话：${name}（${status}，sessionId=${segment.sessionId}）`
        );
        break;
      }
      case "interaction": {
        const { request, status } = segment.interaction;
        const label =
          request.kind === "approval"
            ? `执行审批（${request.toolName}）`
            : "交互问答";
        blocks.push(`### ${label}（${status}）`);
        break;
      }
      case "goal-verification": {
        if (segment.verification) {
          const v = segment.verification;
          const outcomeLabel =
            v.outcome === "passed"
              ? "已完成"
              : v.outcome === "unavailable"
                ? "判定不可用"
                : "未完成";
          const nextLine = v.nextAction.trim()
            ? `\n- 下一步：${v.nextAction.trim()}`
            : "";
          blocks.push(
            `### 完成判定 · 第 ${v.round} 次迭代（${outcomeLabel}）\n\n- 理由：${v.reason}${nextLine}`
          );
        }
        break;
      }
      case "compact-checkpoint": {
        const cp = segment.checkpoint;
        const triggerLabel = cp.trigger === "auto" ? "自动压缩" : "手动压缩";
        const scope = cp.turnId
          ? `回合内压缩 · 已归纳 ${cp.toolRoundsCompacted} 轮工具`
          : `已归纳 ${cp.messagesCompacted} 条历史消息 · 保留最近 ${cp.keptRounds} 轮`;
        const focusLine = cp.focus ? `\n- 重点保留：${cp.focus}` : "";
        blocks.push(
          [
            "---",
            `## 压缩检查点（${triggerLabel}）`,
            "",
            `- 范围：${scope}`,
            `- 上下文用量：${cp.contextTokensBefore} → ${cp.contextTokensAfter} tokens`,
            ...(focusLine ? [focusLine.slice(1)] : []),
            "",
            cp.summary,
            "---",
          ].join("\n")
        );
        break;
      }
      case "compact-summary":
        blocks.push(`## 已压缩的历史摘要（旧版）\n\n${segment.content}`);
        break;
      case "assistant": {
        const suffix = segment.interrupted
          ? "\n\n> （已中断，以上为部分回复）"
          : "";
        blocks.push(`## 助手\n\n${segment.content}${suffix}`);
        break;
      }
      case "error":
        blocks.push(`> 错误：${segment.content}`);
        break;
    }
  }

  return blocks.join("\n\n");
}
