import type { McpResourceAttachment } from "@codexlike/agent-core";

/** Only host-validated static PNG data is rendered. No remote navigation, HTML, SVG or application code. */
export function McpResourceContent({
  resource,
}: {
  resource: McpResourceAttachment;
}) {
  return (
    <>
      {resource.binaries?.map((binary, index) => (
        <div key={index} data-testid="mcp-resource-binary">
          <p>
            {binary.mimeType} · {binary.bytes} 字节
          </p>
          <p>
            {resource.modelInput?.model
              ? `首次请求模型 ${resource.modelInput.model} · `
              : ""}
            {resource.modelInput?.status[index] ??
              (binary.mimeType === "image/png"
                ? "图片可预览；每次请求按当前模型能力及预算判断，附加不代表模型已读取"
                : "应用不支持此格式的预览或模型输入，模型未读取")}
          </p>
          {binary.mimeType === "image/png" && (
            <img
              data-testid="mcp-resource-image"
              alt="MCP 资源固定图片快照"
              className="max-h-64 max-w-full object-contain"
              src={`data:image/png;base64,${binary.base64}`}
            />
          )}
        </div>
      ))}
      {resource.content && (
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap">
          {resource.content}
        </pre>
      )}
    </>
  );
}
