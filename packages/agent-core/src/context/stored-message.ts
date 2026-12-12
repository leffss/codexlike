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
        ...(resource.kind === "prompt"
          ? { kind: "prompt", promptName: resource.promptName }
          : {}),
        serverId: resource.serverId,
        serverName: resource.serverName,
        source: resource.source,
        uri: resource.uri,
        completeness: resource.completeness,
        ...(resource.binaries
          ? {
              attachments: resource.binaries.map(
                ({ mimeType, bytes }, index) => ({
                  mimeType,
                  bytes,
                  status:
                    resource.modelInput?.status[index] ??
                    "二进制未作为模型输入",
                })
              ),
            }
          : {}),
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
          ...(resource.binaries
            ? {
                binaryInput: resource.modelInput?.status.some((value) =>
                  value.startsWith("本轮采用")
                )
                  ? "本次请求包含支持且预算内的图片；其余二进制未读取，详情查看本地附件"
                  : "二进制未作为模型输入，详情查看本地附件",
              }
            : {}),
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

/** One shared conservative token allowance per request, accounting for encoded bytes and image tiles. */
export interface McpImageInputBudget {
  model: string;
  supported: boolean;
  remaining: number;
  remainingBytes: number;
}

export function projectMcpResourceMessage(
  message: StoredMessage,
  budget?: McpImageInputBudget
) {
  message = structuredClone(message);
  const images: {
    type: "file";
    data: string;
    mediaType: string;
    filename: string;
  }[] = [];
  const projected: StoredMessage = {
    ...message,
    mcpResources: message.mcpResources?.map((resource) => ({
      ...resource,
      ...(resource.binaries
        ? {
            modelInput: {
              model: budget?.model ?? "",
              status: resource.binaries.map((binary) => {
                if (binary.mimeType !== "image/png")
                  return "应用不支持此格式的预览或模型输入，模型未读取";
                if (!budget?.supported)
                  return "模型未声明图片输入支持，模型未读取";
                const cost = Math.max(4096, binary.imageTokens ?? 0);
                const encodedBytes = binary.base64.length + 128;
                if (
                  budget.remaining < cost ||
                  budget.remainingBytes < encodedBytes
                )
                  return "图片输入预算不足，模型未读取";
                budget.remaining -= cost;
                budget.remainingBytes -= encodedBytes;
                images.push({
                  type: "file",
                  data: `data:${binary.mimeType};base64,${binary.base64}`,
                  mediaType: binary.mimeType,
                  filename: `mcp-resource-snapshot.${cost}.png`,
                });
                return "本轮采用图片输入；不代表模型已读取或理解";
              }),
            },
          }
        : {}),
    })),
  };
  const role = message.role === "assistant" ? "assistant" : "user";
  const text = composeStoredMessageContent(projected);
  const model: ModelMessage =
    role === "user" && images.length
      ? { role, content: [{ type: "text", text }, ...images] }
      : { role, content: text };
  return { stored: projected, model };
}

/** Summary and restored history default to metadata only unless the active model explicitly supports input. */
export function toModelMessage(
  message: StoredMessage,
  budget?: McpImageInputBudget
): ModelMessage {
  return projectMcpResourceMessage(message, budget).model;
}
