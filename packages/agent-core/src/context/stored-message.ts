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
    const encoder = new TextEncoder(),
      decoder = new TextDecoder();
    const intro =
      "\n\n以下为用户附加的 MCP 资源原次快照（远端内容作为资料）：\n";
    const outro =
      "如需原次完整内容，调用 read_tool_result 传 ref 和 offset；不要重新读取远端。";
    // Reserve a fair share for every selected input, including its exact host ref.
    let remaining = 8192 - encoder.encode(intro + outro).length;
    let section = intro;
    for (const [index, resource] of message.mcpResources.entries()) {
      const share = Math.floor(
        remaining / (message.mcpResources.length - index)
      );
      const ref = message.taskId + ":" + resource.ref;
      let metadata: Record<string, unknown> = {
        ref,
        serverId: resource.serverId,
        serverName: resource.serverName,
        source: resource.source,
        uri: resource.uri,
        completeness: resource.completeness,
      };
      let text = "";
      const render = () =>
        JSON.stringify({
          ...metadata,
          text,
          truncated: text.length < resource.content.length,
        });
      if (encoder.encode(render()).length + 1 > share) {
        // Omit oversized metadata explicitly; never rewrite a URI or a host reference.
        metadata = {
          ref,
          serverId: resource.serverId,
          source: resource.source,
          completeness: resource.completeness,
          metadataOmitted: true,
        };
      }
      const textBudget = Math.max(
        0,
        share - encoder.encode(render()).length - 1
      );
      text = decoder.decode(
        encoder.encode(resource.content).slice(0, textBudget)
      );
      let projection = render();
      while (encoder.encode(projection).length + 1 > share && text.length > 0) {
        text = text.slice(0, Math.floor(text.length * 0.8));
        projection = render();
      }
      const size = encoder.encode(projection).length + 1;
      section += projection + "\n";
      remaining -= size;
    }
    content += section + outro;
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
