import { contextBridge, ipcRenderer } from "electron";

import { IPC, type CodexLikeApi, type TaskApi } from "./shared/ipc";
import { parseInitialThemeArg } from "./theme/initial-theme-arg";

// contextBridge 暴露类型化 API；渲染进程经 `window.codexlike` 访问，
// 无 nodeIntegration、无裸 ipcRenderer（安全基线）。

/** 任务域命名空间工厂：转发到 tasks:* channel。 */
function taskApi(channels: { [K in keyof typeof IPC.tasks]: string }): TaskApi {
  return {
    implementPlan: (taskId, messageId) =>
      ipcRenderer.invoke(channels.implementPlan, taskId, messageId),
    start: (input) => ipcRenderer.invoke(channels.start, input),
    setProject: (id, projectId) =>
      ipcRenderer.invoke(channels.setProject, id, projectId),
    execution: (id) => ipcRenderer.invoke(channels.execution, id),
    view: (id) => ipcRenderer.invoke(channels.view, id),
    markViewed: (id, sequence) =>
      ipcRenderer.invoke(channels.markViewed, id, sequence),
    setPinned: (id, pinned) =>
      ipcRenderer.invoke(channels.setPinned, id, pinned),
    markUsed: (id) => ipcRenderer.invoke(channels.markUsed, id),
    workspaceSharing: (target) =>
      ipcRenderer.invoke(channels.workspaceSharing, target),
    list: () => ipcRenderer.invoke(channels.list),
    search: (query, includeArchived) =>
      ipcRenderer.invoke(channels.search, query, includeArchived),
    selectWorkspace: () => ipcRenderer.invoke(channels.selectWorkspace),
    messages: (taskId) => ipcRenderer.invoke(channels.messages, taskId),
    send: (
      taskId,
      text,
      providerProfileId,
      mentionPaths,
      thinkingEffort,
      approvalMode,
      model,
      collaborationMode,
      mcpResourceRefs
    ) =>
      ipcRenderer.invoke(
        channels.send,
        taskId,
        text,
        providerProfileId,
        mentionPaths,
        thinkingEffort,
        approvalMode,
        model,
        collaborationMode,
        mcpResourceRefs
      ),
    interrupt: (taskId) => ipcRenderer.invoke(channels.interrupt, taskId),
    queueResume: (taskId) => ipcRenderer.invoke(channels.queueResume, taskId),
    queueClear: (taskId) => ipcRenderer.invoke(channels.queueClear, taskId),
    queueRemove: (taskId, itemId) =>
      ipcRenderer.invoke(channels.queueRemove, taskId, itemId),
    queueUpdate: (taskId, itemId, text, expectedText, mentionPaths) =>
      ipcRenderer.invoke(
        channels.queueUpdate,
        taskId,
        itemId,
        text,
        expectedText,
        mentionPaths
      ),
    queueReorder: (taskId, orderedIds) =>
      ipcRenderer.invoke(channels.queueReorder, taskId, orderedIds),
    rename: (taskId, title) =>
      ipcRenderer.invoke(channels.rename, taskId, title),
    archive: (taskId, archived) =>
      ipcRenderer.invoke(channels.archive, taskId, archived),
    remove: (taskId, confirmed) =>
      ipcRenderer.invoke(channels.remove, taskId, confirmed),
    status: (taskId) => ipcRenderer.invoke(channels.status, taskId),
    resources: (taskId) => ipcRenderer.invoke(channels.resources, taskId),
    draftResources: (workspacePath) =>
      ipcRenderer.invoke(channels.draftResources, workspacePath),
    compact: (taskId, providerProfileId, model, focus) =>
      ipcRenderer.invoke(
        channels.compact,
        taskId,
        providerProfileId,
        model,
        focus
      ),
    compactedMessages: (taskId, offset) =>
      ipcRenderer.invoke(channels.compactedMessages, taskId, offset),
    workspaceFiles: (taskId) =>
      ipcRenderer.invoke(channels.workspaceFiles, taskId),
    toolImage: (taskId, toolCallId) =>
      ipcRenderer.invoke(channels.toolImage, taskId, toolCallId),
    toolResultDetails: (taskId, toolCallId, offset, field) =>
      ipcRenderer.invoke(
        channels.toolResultDetails,
        taskId,
        toolCallId,
        offset,
        field
      ),
    revokeAutoApprove: (taskId) =>
      ipcRenderer.invoke(channels.revokeAutoApprove, taskId),
    setApprovalMode: (taskId, mode) =>
      ipcRenderer.invoke(channels.setApprovalMode, taskId, mode),
    respondApproval: (taskId, requestId, decision) =>
      ipcRenderer.invoke(channels.respondApproval, taskId, requestId, decision),
    pendingApproval: (taskId) =>
      ipcRenderer.invoke(channels.pendingApproval, taskId),
    pendingApprovals: (taskId) =>
      ipcRenderer.invoke(channels.pendingApprovals, taskId),
    pendingInteractions: (taskId) =>
      ipcRenderer.invoke(channels.pendingInteractions, taskId),
    respondInteraction: (taskId, requestId, response) =>
      ipcRenderer.invoke(
        channels.respondInteraction,
        taskId,
        requestId,
        response
      ),
    // 目标模式（ADR 0035）：/goal 设定目标（原文作为首轮用户消息发出）
    goalSet: (taskId, text, options) =>
      ipcRenderer.invoke(channels.goalSet, taskId, text, options),
    // 目标模式控制面（票 04）：恢复（暂停与停止按钮同一通道 interrupt）
    goalResume: (taskId) => ipcRenderer.invoke(channels.goalResume, taskId),
    // 目标模式控制面（票 04）：编辑目标文本
    goalEdit: (taskId, text) =>
      ipcRenderer.invoke(channels.goalEdit, taskId, text),
    // 目标模式控制面（票 04）：清除目标（任务回到普通对话）
    goalClear: (taskId) => ipcRenderer.invoke(channels.goalClear, taskId),
    // 目标模式（ADR 0035「护栏」，票 05）：设定 / 调整当前目标的 token 预算
    goalSetBudget: (taskId, tokens) =>
      ipcRenderer.invoke(channels.goalSetBudget, taskId, tokens),
  };
}

const api: CodexLikeApi = {
  computerUseAvailable: process.platform === "win32",
  initialTheme: parseInitialThemeArg(process.argv),
  voice: {
    transcribe: (requestId, wav, language) =>
      ipcRenderer.invoke(IPC.voice.transcribe, requestId, wav, language),
    cancel: (requestId) => ipcRenderer.invoke(IPC.voice.cancel, requestId),
    onProgress: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        progress: import("./shared/ipc").VoiceProgress
      ) => listener(progress);
      ipcRenderer.on(IPC.voice.progress, handler);
      return () => ipcRenderer.removeListener(IPC.voice.progress, handler);
    },
  },
  windowControls: {
    getState: () => ipcRenderer.invoke(IPC.windowControls.getState),
    minimize: () => ipcRenderer.invoke(IPC.windowControls.minimize),
    toggleMaximize: () => ipcRenderer.invoke(IPC.windowControls.toggleMaximize),
    close: () => ipcRenderer.invoke(IPC.windowControls.close),
    onStateChanged: (listener) => {
      const handle = (
        _event: Electron.IpcRendererEvent,
        state: import("./shared/ipc").WindowState
      ) => listener(state);
      ipcRenderer.on(IPC.windowControls.stateChanged, handle);
      return () => {
        ipcRenderer.removeListener(IPC.windowControls.stateChanged, handle);
      };
    },
  },
  application: {
    startupState: () => ipcRenderer.invoke(IPC.application.startupState),
    onStartupState: (listener) => {
      const handle = (
        _event: Electron.IpcRendererEvent,
        state: import("./shared/ipc").StartupState
      ) => listener(state);
      ipcRenderer.on(IPC.application.startupChanged, handle);
      return () => {
        ipcRenderer.removeListener(IPC.application.startupChanged, handle);
      };
    },
    quitOnStartupFailure: () =>
      ipcRenderer.invoke(IPC.application.quitOnStartupFailure),
    exitState: () => ipcRenderer.invoke(IPC.application.exitState),
    answerExit: (id, confirmed) =>
      ipcRenderer.invoke(IPC.application.answerExit, id, confirmed),
    flushed: (id, error) =>
      ipcRenderer.invoke(IPC.application.flushed, id, error),
    onExitState: (listener) => {
      const handle = (
        _event: Electron.IpcRendererEvent,
        state: import("./shared/ipc").ExitState
      ) => listener(state);
      ipcRenderer.on(IPC.application.exitChanged, handle);
      return () => {
        ipcRenderer.removeListener(IPC.application.exitChanged, handle);
      };
    },
  },
  workbench: {
    read: (target) => ipcRenderer.invoke(IPC.workbench.read, target),
    write: (target, entry) =>
      ipcRenderer.invoke(IPC.workbench.write, target, entry),
  },
  projects: {
    list: () => ipcRenderer.invoke(IPC.projects.list),
    remove: (id, confirmed) =>
      ipcRenderer.invoke(IPC.projects.remove, id, confirmed),
    add: (workspacePath) => ipcRenderer.invoke(IPC.projects.add, workspacePath),
    setPinned: (id, pinned) =>
      ipcRenderer.invoke(IPC.projects.setPinned, id, pinned),
    setCollapsed: (id, collapsed) =>
      ipcRenderer.invoke(IPC.projects.setCollapsed, id, collapsed),
  },
  providerProfiles: {
    list: () => ipcRenderer.invoke(IPC.providerProfiles.list),
    create: (input) => ipcRenderer.invoke(IPC.providerProfiles.create, input),
    update: (id, input) =>
      ipcRenderer.invoke(IPC.providerProfiles.update, id, input),
    remove: (id) => ipcRenderer.invoke(IPC.providerProfiles.remove, id),
    fetchModels: (input) =>
      ipcRenderer.invoke(IPC.providerProfiles.fetchModels, input),
    testConnection: (input) =>
      ipcRenderer.invoke(IPC.providerProfiles.testConnection, input),
  },
  tasks: taskApi(IPC.tasks),
  searchSettings: {
    get: () => ipcRenderer.invoke(IPC.searchSettings.get),
    set: (input) => ipcRenderer.invoke(IPC.searchSettings.set, input),
  },
  subagentSettings: {
    get: () => ipcRenderer.invoke(IPC.subagentSettings.get),
    set: (input) => ipcRenderer.invoke(IPC.subagentSettings.set, input),
  },
  agentSettings: {
    get: () => ipcRenderer.invoke(IPC.agentSettings.get),
    set: (input) => ipcRenderer.invoke(IPC.agentSettings.set, input),
  },
  terminalSettings: {
    get: () => ipcRenderer.invoke(IPC.terminalSettings.get),
    set: (settings) => ipcRenderer.invoke(IPC.terminalSettings.set, settings),
  },
  themeSettings: {
    get: () => ipcRenderer.invoke(IPC.themeSettings.get),
    set: (theme) => ipcRenderer.invoke(IPC.themeSettings.set, theme),
  },
  displaySettings: {
    get: () => ipcRenderer.invoke(IPC.displaySettings.get),
    set: (input) => ipcRenderer.invoke(IPC.displaySettings.set, input),
  },
  notifications: {
    get: () => ipcRenderer.invoke(IPC.notifications.get),
    set: (patch) => ipcRenderer.invoke(IPC.notifications.set, patch),
    present: (id) => ipcRenderer.invoke(IPC.notifications.present, id),
    pending: () => ipcRenderer.invoke(IPC.notifications.pending),
    acknowledge: (id) => ipcRenderer.invoke(IPC.notifications.acknowledge, id),
    onNavigate: (listener) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        navigation: import("./shared/ipc").NotificationNavigation
      ) => listener(navigation);
      ipcRenderer.on(IPC.notifications.navigation, handler);
      return () =>
        ipcRenderer.removeListener(IPC.notifications.navigation, handler);
    },
  },
  traySettings: {
    get: () => ipcRenderer.invoke(IPC.traySettings.get),
    set: (input) => ipcRenderer.invoke(IPC.traySettings.set, input),
    onLaunchAtLoginChanged: (listener) => {
      const handle = (_event: Electron.IpcRendererEvent, enabled: boolean) =>
        listener(enabled);
      ipcRenderer.on(IPC.traySettings.changed, handle);
      return () => {
        ipcRenderer.removeListener(IPC.traySettings.changed, handle);
      };
    },
  },
  launchState: {
    get: () => ipcRenderer.invoke(IPC.launchState.get),
    setWorkbenchTarget: (target) =>
      ipcRenderer.invoke(IPC.launchState.setWorkbenchTarget, target),
    setView: (view) => ipcRenderer.invoke(IPC.launchState.setView, view),
  },
  mcp: {
    onChanged: (listener) => {
      const handle = () => listener();
      ipcRenderer.on(IPC.mcp.changed, handle);
      return () => {
        ipcRenderer.removeListener(IPC.mcp.changed, handle);
      };
    },
    login: (id, path) => ipcRenderer.invoke(IPC.mcp.login, id, path),
    logout: (id, path) => ipcRenderer.invoke(IPC.mcp.logout, id, path),
    cancelLogin: (id, path) =>
      ipcRenderer.invoke(IPC.mcp.cancelLogin, id, path),
    configureOAuth: (id, input, path) =>
      ipcRenderer.invoke(IPC.mcp.configureOAuth, id, input, path),
    secretNames: (path) => ipcRenderer.invoke(IPC.mcp.secretNames, path),
    setSecret: (name, value, path) =>
      ipcRenderer.invoke(IPC.mcp.setSecret, name, value, path),
    removeSecret: (name, path) =>
      ipcRenderer.invoke(IPC.mcp.removeSecret, name, path),
    prompts: (target, id, cursor, requestId) =>
      ipcRenderer.invoke(IPC.mcp.prompts, target, id, cursor, requestId),
    previewPrompt: (target, id, name, args, requestId) =>
      ipcRenderer.invoke(
        IPC.mcp.previewPrompt,
        target,
        id,
        name,
        args,
        requestId
      ),
    setPromptsEnabled: (id, enabled, path) =>
      ipcRenderer.invoke(IPC.mcp.setPromptsEnabled, id, enabled, path),
    resourceTemplates: (target, id, cursor, requestId) =>
      ipcRenderer.invoke(
        IPC.mcp.resourceTemplates,
        target,
        id,
        cursor,
        requestId
      ),
    completeArgument: (target, id, ref, argument, args, requestId) =>
      ipcRenderer.invoke(
        IPC.mcp.completeArgument,
        target,
        id,
        ref,
        argument,
        args,
        requestId
      ),
    attachResourceTemplate: (target, id, uriTemplate, args, requestId) =>
      ipcRenderer.invoke(
        IPC.mcp.attachResourceTemplate,
        target,
        id,
        uriTemplate,
        args,
        requestId
      ),
    listenResources: (target, id, uris, requestId) =>
      ipcRenderer.invoke(IPC.mcp.listenResources, target, id, uris, requestId),
    onResourceChanged: (requestId, listener) => {
      const receive = (
        _event: Electron.IpcRendererEvent,
        id: string,
        event: { method: string; params: Record<string, unknown> }
      ) => {
        if (id === requestId) listener(event);
      };
      ipcRenderer.on(IPC.mcp.resourceChanged, receive);
      return () => ipcRenderer.removeListener(IPC.mcp.resourceChanged, receive);
    },
    setSubscriptionsEnabled: (id, enabled, path) =>
      ipcRenderer.invoke(IPC.mcp.setSubscriptionsEnabled, id, enabled, path),
    resources: (target, id, cursor, requestId) =>
      ipcRenderer.invoke(IPC.mcp.resources, target, id, cursor, requestId),
    attachResource: (target, id, uri, requestId) =>
      ipcRenderer.invoke(IPC.mcp.attachResource, target, id, uri, requestId),
    resourceSnapshot: (target, ref) =>
      ipcRenderer.invoke(IPC.mcp.resourceSnapshot, target, ref),
    cancelResource: (requestId) =>
      ipcRenderer.invoke(IPC.mcp.cancelResource, requestId),
    setResourcesEnabled: (id, enabled, path) =>
      ipcRenderer.invoke(IPC.mcp.setResourcesEnabled, id, enabled, path),
    overview: (workspacePath) =>
      ipcRenderer.invoke(IPC.mcp.overview, workspacePath),
    trustWorkspace: (workspacePath, digest, accepted) =>
      ipcRenderer.invoke(
        IPC.mcp.trustWorkspace,
        workspacePath,
        digest,
        accepted
      ),
    addServer: (input) => ipcRenderer.invoke(IPC.mcp.addServer, input),
    updateServer: (id, input) =>
      ipcRenderer.invoke(IPC.mcp.updateServer, id, input),
    removeServer: (id) => ipcRenderer.invoke(IPC.mcp.removeServer, id),
    reconnect: (id, workspacePath) =>
      ipcRenderer.invoke(IPC.mcp.reconnect, id, workspacePath),
    setToolEnabled: (toolName, enabled, workspacePath) =>
      ipcRenderer.invoke(
        IPC.mcp.setToolEnabled,
        toolName,
        enabled,
        workspacePath
      ),
  },
  onTaskEvent: (listener) => {
    const handler: (
      _event: Electron.IpcRendererEvent,
      envelope: Parameters<typeof listener>[0]
    ) => void = (_event, envelope) => listener(envelope);
    ipcRenderer.on(IPC.taskEvents, handler);
    return () => {
      ipcRenderer.removeListener(IPC.taskEvents, handler);
    };
  },
  terminals: {
    create: (input) => ipcRenderer.invoke(IPC.terminals.create, input),
    write: (sessionId, data) =>
      ipcRenderer.invoke(IPC.terminals.write, sessionId, data),
    resize: (sessionId, size) =>
      ipcRenderer.invoke(IPC.terminals.resize, sessionId, size),
    kill: (sessionId) => ipcRenderer.invoke(IPC.terminals.kill, sessionId),
    rename: (sessionId, title) =>
      ipcRenderer.invoke(IPC.terminals.rename, sessionId, title),
    subscribe: (sessionId) =>
      ipcRenderer.invoke(IPC.terminals.subscribe, sessionId),
    unsubscribe: (sessionId) =>
      ipcRenderer.invoke(IPC.terminals.unsubscribe, sessionId),
    session: (sessionId) =>
      ipcRenderer.invoke(IPC.terminals.session, sessionId),
    listFor: (taskId) => ipcRenderer.invoke(IPC.terminals.listFor, taskId),
    // PTY 字节流专用通道（不进 React 状态，直写 xterm.js）；生命周期
    // 事件不走这里——terminal-* 经 onTaskEvent 的信封下发
    onSessionData: (listener) => {
      const handler: (
        _event: Electron.IpcRendererEvent,
        payload: import("./shared/ipc").TerminalSessionDataPayload
      ) => void = (_event, payload) => listener(payload);
      ipcRenderer.on(IPC.terminals.sessionData, handler);
      return () => {
        ipcRenderer.removeListener(IPC.terminals.sessionData, handler);
      };
    },
  },
  clipboard: {
    read: () => ipcRenderer.invoke(IPC.clipboard.read),
  },
  git: {
    status: (taskId) => ipcRenderer.invoke(IPC.git.status, taskId),
    diff: (taskId, path, oldPath) =>
      ipcRenderer.invoke(IPC.git.diff, taskId, path, oldPath),
    createBranch: (taskId) => ipcRenderer.invoke(IPC.git.createBranch, taskId),
    generateCommitMessage: (taskId, providerProfileId, paths, checkToken) =>
      ipcRenderer.invoke(
        IPC.git.commitMessage,
        taskId,
        providerProfileId,
        paths,
        checkToken
      ),
    commit: (taskId, message, paths, checkToken) =>
      ipcRenderer.invoke(IPC.git.commit, taskId, message, paths, checkToken),
  },
  files: {
    saveText: (input) => ipcRenderer.invoke(IPC.files.saveText, input),
  },
  openers: {
    list: () => ipcRenderer.invoke(IPC.openers.list),
    open: (input) => ipcRenderer.invoke(IPC.openers.open, input),
  },
};

contextBridge.exposeInMainWorld("codexlike", api);
