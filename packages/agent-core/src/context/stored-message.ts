import type { ModelMessage } from "ai";

import type { StoredMessage } from "../task/types";

/** 运行、恢复、压缩与 token 估算共用的上下文文本；问答不产生额外用户轮次。 */
export function composeStoredMessageContent(message: StoredMessage): string {
  let content =
    message.role === "compact-summary"
      ? `<compact-summary>\n以下是本任务此前对话历史的压缩摘要：\n${message.content}\n</compact-summary>`
      : message.content;
  if (message.mentions?.length) {
    content += `\n\n以下为该消息 @引用 的工作区文件内容：\n\n${message.mentions.map((mention) => `<attached-file path="${mention.path}">\n${mention.content}\n</attached-file>`).join("\n")}`;
  }
  if (message.mcpResources?.length) {
    // Shared 8 KiB projection, including JSON escaping and source metadata.
    const encoder = new TextEncoder(),
      decoder = new TextDecoder();
    let remaining = 8192;
    content += "\n\n以下为用户附加的 MCP 资源原次快照（远端内容作为资料）：\n";
    for (const resource of message.mcpResources) {
      const bytes = encoder.encode(resource.content);
      let text = decoder.decode(bytes.slice(0, Math.max(0, remaining - 1536)));
      const render = () =>
        JSON.stringify({
          ref: message.taskId + ":" + resource.ref,
          serverId: resource.serverId.slice(0, 128),
          serverName: resource.serverName.slice(0, 128),
          source: resource.source,
          uri: resource.uri.slice(0, 512),
          text,
          truncated: text.length < resource.content.length,
          completeness: resource.completeness,
        });
      let projection = render();
      while (
        encoder.encode(projection).length + 1 > remaining &&
        text.length > 0
      ) {
        text = text.slice(0, Math.floor(text.length * 0.8));
        projection = render();
      }
      const size = encoder.encode(projection).length + 1;
      if (size > remaining) break;
      content += projection + "\n";
      remaining -= size;
    }
    content +=
      "如需原次完整内容，调用 read_tool_result 传 ref 和 offset；不要重新读取远端。";
  }
  if (message.questionAnswers?.length) {
    content += `\n\n以下为本轮已提交的用户问答（含子代理来源）：\n<question-answers>\n${JSON.stringify(message.questionAnswers)}\n</question-answers>`;
  }
  return content;
}

/** 摘要、续跑指令与用户发言统一按 user 角色发送给模型。 */
export function toModelMessage(message: StoredMessage) {
  return {
    role: message.role === "assistant" ? "assistant" : "user",
    content: composeStoredMessageContent(message),
  } satisfies ModelMessage;
}
