import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { IPC } from "../shared/ipc";
import { transcribeVoice } from "./voice-service";

export function registerVoiceHandlers(options: {
  getWindow: () => BrowserWindow | null;
  dataDir: string;
}): void {
  const active = new Map<string, AbortController>();
  const trusted = (event: IpcMainInvokeEvent) =>
    event.sender === options.getWindow()?.webContents;

  ipcMain.handle(
    IPC.voice.transcribe,
    async (event, requestId: unknown, wav: unknown, language: unknown) => {
      if (!trusted(event)) throw new Error("语音识别来源无效");
      if (
        typeof requestId !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(requestId) ||
        !(wav instanceof Uint8Array) ||
        (language !== "zh" && language !== "auto") ||
        active.has(requestId)
      ) {
        throw new Error("语音识别请求无效");
      }
      const controller = new AbortController();
      active.set(requestId, controller);
      try {
        return await transcribeVoice({
          dataDir: options.dataDir,
          wav,
          language,
          signal: controller.signal,
          onProgress: (stage, percent) => {
            if (!event.sender.isDestroyed()) {
              event.sender.send(IPC.voice.progress, {
                requestId,
                stage,
                percent,
              });
            }
          },
        });
      } finally {
        active.delete(requestId);
      }
    }
  );
  ipcMain.handle(IPC.voice.cancel, (event, requestId: unknown) => {
    if (!trusted(event)) throw new Error("语音识别来源无效");
    if (typeof requestId === "string") active.get(requestId)?.abort();
  });
}
