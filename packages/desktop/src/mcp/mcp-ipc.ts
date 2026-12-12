import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";

import { IPC } from "../shared/ipc";
import { validateMcpServerInput } from "./mcp-store";
import type { McpService } from "./mcp-service";

/** 注册 MCP 设置的 IPC 指令（渲染 → 主；工单 12「设置页 MCP 区」） */
export function registerMcpHandlers(
  service: McpService,
  workspaceFor: (taskId: string) => string | undefined = () => undefined
): void {
  service.subscribe(() => {
    for (const window of BrowserWindow.getAllWindows())
      if (!window.isDestroyed()) window.webContents.send(IPC.mcp.changed);
  });

  for (const action of ["login", "cancelLogin", "logout"] as const)
    ipcMain.handle(
      IPC.mcp[action],
      (_e, id: unknown, workspacePath: unknown) => {
        if (typeof id !== "string") throw new Error("OAuth 服务器参数无效");
        return service[action](id, path(workspacePath));
      }
    );
  ipcMain.handle(
    IPC.mcp.configureOAuth,
    (_e, id: unknown, input: unknown, workspacePath: unknown) => {
      if (
        typeof id !== "string" ||
        !input ||
        typeof input !== "object" ||
        Array.isArray(input)
      )
        throw new Error("OAuth 客户端配置无效");
      const value = input as Record<string, unknown>;
      if (
        typeof value.issuer !== "string" ||
        ["clientId", "clientSecret", "metadataUrl", "redirectUri"].some(
          (key) => value[key] !== undefined && typeof value[key] !== "string"
        )
      )
        throw new Error("OAuth 客户端配置无效");
      return service.configureOAuth(
        id,
        {
          issuer: value.issuer,
          clientId: value.clientId as string | undefined,
          clientSecret: value.clientSecret as string | undefined,
          metadataUrl: value.metadataUrl as string | undefined,
          redirectUri: value.redirectUri as string | undefined,
        },
        path(workspacePath)
      );
    }
  );
  function path(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim() === "")
      throw new Error("工作区路径必须是非空字符串");
    return value;
  }
  ipcMain.handle(IPC.mcp.secretNames, (_e, workspacePath: unknown) =>
    service.secretNames(path(workspacePath))
  );
  ipcMain.handle(
    IPC.mcp.setSecret,
    (_e, name: unknown, value: unknown, workspacePath: unknown) => {
      if (typeof name !== "string" || typeof value !== "string")
        throw new Error("私有凭据参数无效");
      return service.setSecret(name, value, path(workspacePath));
    }
  );
  ipcMain.handle(
    IPC.mcp.removeSecret,
    (_e, name: unknown, workspacePath: unknown) => {
      if (typeof name !== "string") throw new Error("私有凭据名称无效");
      return service.removeSecret(name, path(workspacePath));
    }
  );
  const operations = new Map<string, AbortController>();
  function targetPath(target: unknown): string {
    if (!target || typeof target !== "object") throw new Error("缺少资源归属");
    const input = target as { taskId?: unknown; workspacePath?: unknown };
    const selected =
      typeof input.taskId === "string"
        ? workspaceFor(input.taskId)
        : path(input.workspacePath);
    if (!selected) throw new Error("请先选择工作区");
    return selected;
  }
  const string = (value: unknown) => {
    if (typeof value !== "string" || !value || value.length > 8192)
      throw new Error("资源参数无效");
    return value;
  };
  async function operation(
    target: unknown,
    requestId: unknown,
    perform: (
      workspace: string,
      op: import("@codexlike/agent-core/node").McpOperationOptions
    ) => Promise<unknown>
  ) {
    const workspace = targetPath(target),
      id = string(requestId);
    if (operations.has(id)) throw new Error("资源请求重复");
    const controller = new AbortController();
    operations.set(id, controller);
    try {
      return await perform(workspace, {
        timeout: 30_000,
        signal: controller.signal,
        ...(typeof (target as { taskId?: unknown }).taskId === "string"
          ? {
              owner: {
                taskId: (target as { taskId: string }).taskId,
                operationId: id,
                generation: 0,
              },
            }
          : {}),
      });
    } finally {
      operations.delete(id);
    }
  }
  ipcMain.handle(IPC.mcp.prompts, (_e, target, id, cursor, requestId) =>
    operation(target, requestId, (workspace, op) =>
      service.listPrompts(
        string(id),
        workspace,
        cursor === undefined ? undefined : string(cursor),
        op
      )
    )
  );
  ipcMain.handle(
    IPC.mcp.previewPrompt,
    (_e, target, id, name, args, requestId) =>
      operation(target, requestId, (workspace, op) =>
        service.previewPrompt(
          string(id),
          string(name),
          args,
          workspace,
          op,
          typeof target?.draftRequestId === "string"
            ? string(target.draftRequestId)
            : undefined
        )
      )
  );
  ipcMain.handle(IPC.mcp.setPromptsEnabled, (_e, id, enabled, workspace) => {
    if (typeof enabled !== "boolean") throw new Error("提示开关无效");
    return service.setPromptsEnabled(string(id), enabled, path(workspace));
  });
  ipcMain.handle(
    IPC.mcp.resourceTemplates,
    (_e, target, id, cursor, requestId) =>
      operation(target, requestId, (workspace, op) =>
        service.listResourceTemplates(
          string(id),
          workspace,
          cursor === undefined ? undefined : string(cursor),
          op
        )
      )
  );
  ipcMain.handle(
    IPC.mcp.completeArgument,
    (_e, target, id, ref, argument, args, requestId) =>
      operation(target, requestId, (workspace, op) =>
        service.completeArgument(string(id), ref, argument, args, workspace, op)
      )
  );
  ipcMain.handle(
    IPC.mcp.attachResourceTemplate,
    (_e, target, id, uriTemplate, args, requestId) =>
      operation(target, requestId, (workspace, op) =>
        service.attachResourceTemplate(
          string(id),
          string(uriTemplate),
          args,
          workspace,
          op,
          typeof target?.draftRequestId === "string"
            ? string(target.draftRequestId)
            : undefined
        )
      )
  );
  ipcMain.handle(
    IPC.mcp.listenResources,
    (event, target, id, uris, requestId) =>
      operation(target, requestId, async (workspace, op) => {
        const controller = new AbortController();
        const close = () => controller.abort(new Error("资源窗口已关闭"));
        event.sender.once("destroyed", close);
        try {
          await service.listenResources(string(id), uris, workspace, {
            timeout: 15_000,
            signal: AbortSignal.any([op.signal!, controller.signal]),
            onNotification: (notification) => {
              if (!event.sender.isDestroyed())
                event.sender.send(
                  IPC.mcp.resourceChanged,
                  requestId,
                  notification
                );
            },
          });
        } finally {
          event.sender.removeListener("destroyed", close);
        }
      })
  );
  ipcMain.handle(
    IPC.mcp.setSubscriptionsEnabled,
    (_e, id, enabled, workspace) => {
      if (typeof enabled !== "boolean") throw new Error("订阅开关无效");
      return service.setSubscriptionsEnabled(
        string(id),
        enabled,
        path(workspace)
      );
    }
  );
  ipcMain.handle(IPC.mcp.resources, (_e, target, id, cursor, requestId) =>
    operation(target, requestId, (workspace, op) =>
      service.listResources(
        string(id),
        workspace,
        cursor === undefined ? undefined : string(cursor),
        op
      )
    )
  );
  ipcMain.handle(IPC.mcp.attachResource, (_e, target, id, uri, requestId) =>
    operation(target, requestId, (workspace, op) =>
      service.attachResource(
        string(id),
        string(uri),
        workspace,
        op,
        typeof (target as { draftRequestId?: unknown }).draftRequestId ===
          "string"
          ? string((target as { draftRequestId: string }).draftRequestId)
          : undefined
      )
    )
  );
  ipcMain.handle(IPC.mcp.resourceSnapshot, (_e, target, ref) =>
    service.resourceSnapshot(string(ref), targetPath(target))
  );
  ipcMain.handle(IPC.mcp.cancelResource, (_e, id) => {
    operations.get(string(id))?.abort(new Error("资源操作已取消"));
  });
  ipcMain.handle(IPC.mcp.setResourcesEnabled, (_e, id, enabled, workspace) => {
    if (typeof enabled !== "boolean") throw new Error("资源能力开关无效");
    return service.setResourcesEnabled(string(id), enabled, path(workspace));
  });
  ipcMain.handle(IPC.mcp.overview, (_e, workspacePath: unknown) =>
    service.overview(path(workspacePath))
  );
  ipcMain.handle(
    IPC.mcp.trustWorkspace,
    (_e, workspacePath: unknown, digest: unknown, accepted: unknown) => {
      if (typeof digest !== "string" || typeof accepted !== "boolean")
        throw new Error("工作区信任参数无效");
      const workspace = path(workspacePath);
      if (!workspace) throw new Error("缺少工作区");
      return service.trustWorkspace(workspace, digest, accepted);
    }
  );

  ipcMain.handle(
    IPC.mcp.addServer,
    (_e: IpcMainInvokeEvent, input: unknown) => {
      // IPC 边界不信任渲染进程：校验后才进入存储/连接层
      const parsed = validateMcpServerInput(input);
      return service.addServer(parsed);
    }
  );

  ipcMain.handle(
    IPC.mcp.updateServer,
    (_e: IpcMainInvokeEvent, id: unknown, input: unknown) => {
      if (typeof id !== "string")
        throw new Error("updateServer：id 必须是字符串");
      // store 的 updateServer 校验全部字段及保留标记。
      return service.updateServer(
        id,
        input as import("./mcp-store").McpServerUpdateInput
      );
    }
  );

  ipcMain.handle(
    IPC.mcp.removeServer,
    (_e: IpcMainInvokeEvent, id: unknown) => {
      if (typeof id !== "string") {
        throw new Error("removeServer：id 必须是字符串");
      }
      return service.removeServer(id).then(() => true);
    }
  );

  ipcMain.handle(
    IPC.mcp.reconnect,
    (_e: IpcMainInvokeEvent, id: unknown, workspacePath: unknown) => {
      if (typeof id !== "string") {
        throw new Error("reconnect：id 必须是字符串");
      }
      return service.reconnect(id, path(workspacePath));
    }
  );

  ipcMain.handle(
    IPC.mcp.setToolEnabled,
    (
      _e: IpcMainInvokeEvent,
      toolName: unknown,
      enabled: unknown,
      workspacePath: unknown
    ) => {
      if (typeof toolName !== "string") {
        throw new Error("setToolEnabled：toolName 必须是字符串");
      }
      if (typeof enabled !== "boolean") {
        throw new Error("setToolEnabled：enabled 必须是布尔值");
      }
      return service.setToolEnabled(toolName, enabled, path(workspacePath));
    }
  );
}
