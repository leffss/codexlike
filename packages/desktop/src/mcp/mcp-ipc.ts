import { ipcMain, type IpcMainInvokeEvent } from "electron";

import { IPC } from "../shared/ipc";
import { validateMcpServerInput } from "./mcp-store";
import type { McpService } from "./mcp-service";

/** 注册 MCP 设置的 IPC 指令（渲染 → 主；工单 12「设置页 MCP 区」） */
export function registerMcpHandlers(service: McpService): void {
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
