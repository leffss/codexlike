import { useCallback, useEffect, useState } from "react";

import type { McpServerView } from "@codexlike/desktop/ipc";

import {
  parseMcpCallTimeoutInput,
  parseMcpConnectTimeoutInput,
} from "../lib/execution-settings-form";
import { parseMcpServerForm, type McpServerForm } from "../lib/mcp-form";

function scrollToForm(node: HTMLDivElement | null) {
  node?.scrollIntoView?.({ block: "nearest" });
}

/** 连接状态的中文徽标文案与配色 */
const STATUS_LABEL: Record<
  McpServerView["status"],
  { text: string; className: string }
> = {
  connected: { text: "已连接", className: "text-ok-fg" },
  connecting: { text: "连接中…", className: "text-info-fg" },
  failed: { text: "连接失败", className: "text-danger-fg" },
  disconnected: { text: "未连接", className: "text-fg-muted" },
};

const EMPTY_FORM: McpServerForm = {
  type: "stdio",
  url: "",
  headersText: "",
  name: "",
  command: "",
  argsText: "",
  envText: "",
};

/**
 * 设置页「MCP servers」区（工单 12）：添加/删除 stdio server、
 * 连接状态与错误可见、逐工具启停（对任务即时生效）、手动重连。
 * 工具调用与连接超时两项（执行设置票 07）经 agentSettings 读写——
 * 保存后主进程逐次解析注入 manager，下一次连接/工具调用即按新值执行。
 */
export function McpSettingsSection(props: { workspacePath?: string } = {}) {
  const [workspace, setWorkspace] =
    useState<
      Awaited<ReturnType<typeof window.codexlike.mcp.overview>>["workspace"]
    >();
  const [secretNames, setSecretNames] = useState<string[]>([]);
  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [secretScope, setSecretScope] = useState<"global" | "workspace">(
    props.workspacePath ? "workspace" : "global"
  );
  const [secretError, setSecretError] = useState("");
  const [secretBusy, setSecretBusy] = useState(false);
  const secretPath =
    secretScope === "workspace" ? props.workspacePath : undefined;
  const refreshSecrets = useCallback(async () => {
    try {
      setSecretNames(await window.codexlike.mcp.secretNames(secretPath));
      setSecretError("");
    } catch {
      setSecretNames([]);
      setSecretError("私有凭据存储不可用，请检查系统加密存储或本机凭据文件");
    }
  }, [secretPath]);
  useEffect(() => {
    setSecretValue("");
    setSecretName("");
    void refreshSecrets();
  }, [refreshSecrets]);
  async function changeSecret(remove = false, name = secretName) {
    setSecretBusy(true);
    setSecretError("");
    try {
      if (remove) await window.codexlike.mcp.removeSecret(name, secretPath);
      else await window.codexlike.mcp.setSecret(name, secretValue, secretPath);
      setSecretValue("");
      setSecretName("");
      await refreshSecrets();
      await refresh();
    } catch {
      setSecretError(
        "私有凭据保存失败；请检查名称、非空值及系统加密存储，原凭据已保留"
      );
    } finally {
      setSecretBusy(false);
    }
  }
  const [servers, setServers] = useState<McpServerView[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [managed, setManaged] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [envEdits, setEnvEdits] = useState<
    Record<string, { mode: string; value: string }>
  >({});
  const [form, setForm] = useState<McpServerForm>(EMPTY_FORM);
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [messageError, setMessageError] = useState(false);
  const [logins, setLogins] = useState<string[]>([]);
  const [oauthEditing, setOAuthEditing] = useState<string>();
  const [oauthClient, setOAuthClient] = useState({
    issuer: "",
    clientId: "",
    clientSecret: "",
    metadataUrl: "",
    redirectUri: "",
  });
  async function login(view: McpServerView) {
    const id = view.config.id;
    setLogins((current) => [...current, id]);
    setMessage("");
    try {
      await window.codexlike.mcp.login(
        id,
        view.source === "workspace" ? props.workspacePath : undefined
      );
      setMessage(`已登录「${view.config.name}」`);
      setMessageError(false);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "OAuth 登录失败");
      setMessageError(true);
    } finally {
      setLogins((current) => current.filter((value) => value !== id));
      await refresh();
    }
  }

  // MCP 超时两项（票 07）：同一 agent-settings.json 的七项执行设置中，
  // 本分区只编辑 MCP 两项；保存时其余五项读取当前最新值原样回传
  // （IPC 七字段整体形状，避免用装载快照覆盖执行分区的并发保存）
  const [callTimeout, setCallTimeout] = useState("30");
  const [connectTimeout, setConnectTimeout] = useState("15");
  const [timeoutLoaded, setTimeoutLoaded] = useState(false);
  const [timeoutSaving, setTimeoutSaving] = useState(false);
  const [timeoutMessage, setTimeoutMessage] = useState("");
  const [timeoutMessageError, setTimeoutMessageError] = useState(false);

  async function refreshTimeouts() {
    setTimeoutMessage("");
    setTimeoutMessageError(false);
    try {
      const settings = await window.codexlike.agentSettings.get();
      setCallTimeout(String(settings.mcpCallTimeoutSeconds));
      setConnectTimeout(String(settings.mcpConnectTimeoutSeconds));
      setTimeoutLoaded(true);
    } catch (error) {
      setTimeoutMessage(error instanceof Error ? error.message : String(error));
      setTimeoutMessageError(true);
    }
  }

  useEffect(() => {
    void refreshTimeouts();
  }, []);

  async function saveTimeouts() {
    if (!timeoutLoaded) return;
    setTimeoutSaving(true);
    setTimeoutMessage("");
    try {
      // 非法/越界输入回退默认值（ADR 0017）；回退值写回输入框可见。
      // 七项一次保存（同一文件的整体形状），本分区只呈现 MCP 两项的编辑。
      const current = await window.codexlike.agentSettings.get();
      const settings = await window.codexlike.agentSettings.set({
        ...current,
        mcpCallTimeoutSeconds: parseMcpCallTimeoutInput(callTimeout),
        mcpConnectTimeoutSeconds: parseMcpConnectTimeoutInput(connectTimeout),
      });
      setCallTimeout(String(settings.mcpCallTimeoutSeconds));
      setConnectTimeout(String(settings.mcpConnectTimeoutSeconds));
      setTimeoutMessage(
        `已保存：工具调用超时 ${settings.mcpCallTimeoutSeconds} 秒、连接超时 ${settings.mcpConnectTimeoutSeconds} 秒（对下一次工具调用/连接生效）`
      );
      setTimeoutMessageError(false);
    } catch (error) {
      setTimeoutMessage(error instanceof Error ? error.message : String(error));
      setTimeoutMessageError(true);
    } finally {
      setTimeoutSaving(false);
    }
  }

  const workspacePath = props.workspacePath;
  const refresh = useCallback(async () => {
    setLoadError("");
    try {
      const overview = await window.codexlike.mcp.overview(workspacePath);
      setServers(overview.servers);
      setWorkspace(overview.workspace);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [workspacePath]);

  useEffect(() => {
    void refresh();
    return window.codexlike.mcp.onChanged?.(() => {
      void refresh();
    });
  }, [refresh]);

  async function addServer() {
    if (servers === null) return;
    const parsed = parseMcpServerForm(form);
    if (parsed.error !== undefined) {
      setFormError(parsed.error);
      return;
    }
    setBusy(true);
    setFormError("");
    setMessage("");
    try {
      const env: Record<string, string | null> = {};
      for (const [key, edit] of Object.entries(envEdits)) {
        if (edit.mode === "keep") env[key] = null;
        if (edit.mode === "clear") env[key] = "";
        if (edit.mode === "replace") env[key] = edit.value;
      }
      const view =
        editingId === null
          ? await window.codexlike.mcp.addServer(parsed)
          : await window.codexlike.mcp.updateServer(editingId, {
              ...parsed,
              env: form.type === "http" ? {} : { ...env, ...parsed.env },
              ...(form.type === "http"
                ? { headers: { ...env, ...parsed.headers } }
                : {}),
            });
      setShowForm(false);
      setForm(EMPTY_FORM);
      setMessage(
        view.status === "connected"
          ? `已保存并连接「${view.config.name}」，发现 ${view.tools.length} 个工具`
          : `已保存「${view.config.name}」，但连接失败：${view.error ?? "未知原因"}（可稍后重连）`
      );
      setMessageError(view.status !== "connected");
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  async function removeServer(view: McpServerView) {
    if (!window.confirm(`确定删除 MCP server「${view.config.name}」吗？`)) {
      return;
    }
    await window.codexlike.mcp.removeServer(view.config.id);
    setManaged(null);
    await refresh();
  }

  async function reconnect(view: McpServerView) {
    setMessage("");
    try {
      const updated = await window.codexlike.mcp.reconnect(
        view.config.id,
        props.workspacePath
      );
      setMessage(
        updated.status === "connected"
          ? `「${updated.config.name}」已重连，发现 ${updated.tools.length} 个工具`
          : `「${updated.config.name}」重连失败：${updated.error ?? "未知原因"}`
      );
      setMessageError(updated.status !== "connected");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
      setMessageError(true);
    }
    await refresh();
  }

  async function toggleTool(
    toolName: string,
    enabled: boolean,
    workspaceTool = false
  ) {
    // 乐观翻转先行：受控 checkbox 的 change 事件同步阶段，React 会把 DOM
    // checked 回写为当前 state（旧值），IPC 往返完成前用户点击呈现
    // 「勾上→闪回」（e2e mcp 场景 check() 断言稳定踩中的窗口，2026-11-23）。
    // 先翻转本地 state 让回写与点击一致，往返结束后 refresh 校准。
    setServers((prev) =>
      prev === null
        ? prev
        : prev.map((view) => ({
            ...view,
            tools: view.tools.map((tool) =>
              tool.name === toolName ? { ...tool, enabled } : tool
            ),
          }))
    );
    await window.codexlike.mcp.setToolEnabled(
      toolName,
      enabled,
      workspaceTool ? props.workspacePath : undefined
    );
    await refresh();
  }

  return (
    <section className="flex flex-col gap-3">
      {workspace && (
        <div
          data-testid="mcp-workspace-trust"
          className="flex flex-wrap items-center gap-3 rounded-xl border border-line p-4 text-sm [&>p]:w-full [&>p]:text-xs [&>p]:text-fg-muted [&_input]:rounded-md [&_input]:border [&_input]:border-line [&_input]:p-1.5 [&_button]:rounded-md [&_button]:bg-surface-muted [&_button]:px-3 [&_button]:py-1.5 [&_button:disabled]:opacity-50"
        >
          <p>工作区配置：{workspace.workspacePath} / .mcp.json</p>
          <p>
            {workspace.trusted
              ? "已信任当前内容"
              : workspace.servers.some((server) => server.approved)
                ? "配置已变化；受影响服务器等待信任，未变化服务器可继续使用"
                : "尚未信任；不会启动进程、连接远端或登录"}
          </p>
          {workspace.error && <p role="alert">{workspace.error}</p>}
          {workspace.digest && (
            <>
              <pre
                data-testid="mcp-workspace-preview"
                className="max-h-64 overflow-auto text-xs"
              >
                {JSON.stringify(
                  workspace.servers.map((server) => ({
                    name: server.name,
                    config: server.config,
                    error: server.error,
                  })),
                  null,
                  2
                )}
              </pre>
              <button
                data-testid="mcp-workspace-accept"
                disabled={
                  !!workspace.error ||
                  workspace.servers.some((server) => server.error !== null)
                }
                onClick={() =>
                  void window.codexlike.mcp
                    .trustWorkspace(
                      workspace.workspacePath,
                      workspace.digest,
                      true
                    )
                    .then(refresh)
                    .catch((error) => setLoadError(String(error)))
                }
              >
                信任此配置
              </button>
              <button
                data-testid="mcp-workspace-reject"
                onClick={() =>
                  void window.codexlike.mcp
                    .trustWorkspace(
                      workspace.workspacePath,
                      workspace.digest,
                      false
                    )
                    .then(refresh)
                    .catch((error) => setLoadError(String(error)))
                }
              >
                拒绝信任
              </button>
            </>
          )}
        </div>
      )}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-medium text-fg">MCP 服务器</h2>
          <p className="text-xs text-fg-muted">
            {servers &&
              `${servers.filter((s) => s.status === "connected").length} / ${servers.length} 已连接`}
          </p>
          <details className="mt-1 text-xs text-fg-muted">
            <summary className="cursor-pointer">连接方式与权限</summary>
            <p>
              通过 stdio 或 Streamable HTTP 接入第三方工具服务器（Model Context
              Protocol）； 发现的工具以 mcp_
              前缀并入工具注册表，可逐工具启停（对之后的任务消息即时生效）；
              环境变量与 Headers 经系统加密存储。MCP
              工具按命令级权限处理——协作模式下调用会弹审批卡片。
            </p>
          </details>
        </div>
        {!showForm && (
          <button
            type="button"
            data-testid="mcp-add-server"
            disabled={servers === null}
            className="rounded-md bg-accent px-3 py-1.5 text-sm text-on-accent hover:bg-accent-hover disabled:opacity-50"
            onClick={() => {
              setShowForm(true);
              setEditingId(null);
              setEnvEdits({});
              setForm(EMPTY_FORM);
              setFormError("");
            }}
          >
            ＋ 添加服务器
          </button>
        )}
      </div>

      {!managed && message && (
        <p
          data-testid="mcp-settings-message"
          className={`text-xs ${messageError ? "text-danger-fg" : "text-ok-fg"}`}
        >
          {message}
        </p>
      )}
      {loadError !== "" && (
        <div role="alert" className="text-sm text-danger-fg">
          <p>加载失败：{loadError}</p>
          <button
            type="button"
            data-testid="mcp-settings-retry"
            onClick={() => void refresh()}
            className="mt-2 rounded-md px-3 py-1 text-sm text-fg-muted hover:bg-hover hover:text-fg"
          >
            重试
          </button>
        </div>
      )}
      {servers === null && loadError === "" && (
        <p role="status" className="text-sm text-fg-muted">
          正在加载…
        </p>
      )}
      <ul
        className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-3"
        data-testid="mcp-server-list"
      >
        {(servers ?? []).map((view) => {
          const status = STATUS_LABEL[view.status];
          const cardId = `${view.source}:${view.config.id}`;
          return (
            <li
              key={cardId}
              data-testid="mcp-server-item"
              data-server-name={view.config.name}
              data-source={view.source ?? "global"}
              className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface p-4"
            >
              <div className="flex items-center gap-3">
                <span
                  className={`grid size-10 shrink-0 place-items-center rounded-xl ${view.config.type === "http" ? "bg-info-bg text-info-fg" : "bg-surface-muted text-fg"}`}
                >
                  <svg
                    width="21"
                    height="21"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    {view.config.type === "http" ? (
                      <>
                        <circle cx="12" cy="12" r="9" />
                        <path d="M3 12h18M12 3q-8 9 0 18q8-9 0-18" />
                      </>
                    ) : (
                      <path d="M3 5h18v14H3zM7 9l3 3-3 3m6 0h4" />
                    )}
                  </svg>
                </span>
                <div className="min-w-0 flex-1">
                  <h3
                    className="truncate text-sm font-semibold"
                    title={view.config.name}
                  >
                    {view.config.name}
                  </h3>
                  <span
                    data-testid={`mcp-status-${view.config.name}`}
                    className={`inline-flex items-center gap-1.5 text-xs ${status.className}`}
                  >
                    <span className="size-1.5 rounded-full bg-current" />
                    {status.text}
                  </span>
                </div>
                <span className="rounded-md bg-surface-muted px-2 py-1 font-mono text-xs text-fg-muted">
                  {view.config.type === "http" ? "HTTP" : "stdio"}
                </span>
              </div>
              <div className="space-y-1 text-xs text-fg-muted">
                <p>
                  {view.source === "workspace" ? "工作区 .mcp.json" : "全局"}
                  {view.overridden ? "（被工作区覆盖）" : ""} ·{" "}
                  {view.tools.filter((t) => t.enabled).length}/
                  {view.tools.length} 个工具已启用
                </p>
                {view.protocol && (
                  <p
                    data-testid="mcp-protocol"
                    className="truncate text-xs text-fg-muted"
                  >
                    协议 {view.protocol.protocolVersion}（
                    {view.protocol.era === "modern" ? "现代" : "旧版"}）
                    {" · 服务端声明："}
                    {Object.keys(view.protocol.capabilities).length > 0
                      ? Object.keys(view.protocol.capabilities).join("、")
                      : "无可选能力"}
                  </p>
                )}
              </div>
              {view.error !== null && (
                <p className="rounded-md bg-danger-bg px-2 py-1.5 text-xs text-danger-fg">
                  {view.error}
                </p>
              )}
              <button
                type="button"
                data-testid="mcp-manage"
                className="mt-auto flex items-center justify-between border-t border-line pt-3 text-sm text-fg-muted hover:text-fg"
                onClick={(e) => {
                  setMessage("");
                  setManaged(cardId);
                  e.currentTarget
                    .closest("li")
                    ?.querySelector("dialog")
                    ?.showModal();
                }}
              >
                管理服务器<span aria-hidden="true">›</span>
              </button>
              <dialog
                onClose={() => setManaged(null)}
                aria-label={`管理 ${view.config.name}`}
                className="m-auto max-h-[80vh] w-[min(36rem,92vw)] rounded-2xl border border-line bg-surface p-5 text-fg shadow-modal backdrop:bg-black/30"
              >
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="truncate font-semibold">
                      {view.config.name}
                    </h3>
                    <button
                      type="button"
                      data-testid="mcp-manage-close"
                      className="rounded-md px-3 py-1 text-sm hover:bg-hover"
                      onClick={(e) =>
                        e.currentTarget.closest("dialog")?.close()
                      }
                    >
                      完成
                    </button>
                  </div>
                  {managed === cardId && message && (
                    <p
                      data-testid="mcp-settings-message"
                      className={`text-xs ${messageError ? "text-danger-fg" : "text-ok-fg"}`}
                    >
                      {message}
                    </p>
                  )}
                  <div className="flex items-center justify-between gap-2 rounded-lg bg-surface-muted p-2">
                    <div className="min-w-0">
                      <p className="truncate font-mono text-xs text-fg-muted">
                        {view.config.type === "http"
                          ? view.config.url
                          : `${view.config.command} ${view.config.args.join(" ")}`}
                      </p>
                    </div>
                    <div className="flex shrink-0 gap-1">
                      <button
                        type="button"
                        data-testid="mcp-edit"
                        disabled={busy || view.source === "workspace"}
                        className="rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-hover"
                        onClick={(e) => {
                          e.currentTarget.closest("dialog")?.close();
                          setEditingId(view.config.id);
                          setForm({
                            type: view.config.type ?? "stdio",
                            authMode: view.config.authMode,
                            url: view.config.url ?? "",
                            headersText: "",
                            name: view.config.name,
                            command: view.config.command,
                            argsText: view.config.args.join("\n"),
                            envText: "",
                          });
                          setEnvEdits(
                            Object.fromEntries(
                              Object.keys(
                                view.config.type === "http"
                                  ? (view.config.headers ?? {})
                                  : view.config.env
                              ).map((key) => [key, { mode: "keep", value: "" }])
                            )
                          );
                          setFormError("");
                          setShowForm(true);
                        }}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        data-testid="mcp-reconnect"
                        disabled={busy}
                        className="rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50"
                        onClick={() => void reconnect(view)}
                      >
                        重连
                      </button>
                      <button
                        type="button"
                        data-testid="mcp-remove"
                        disabled={view.source === "workspace"}
                        className="rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-danger-bg hover:text-danger-fg"
                        onClick={() => void removeServer(view)}
                      >
                        删除
                      </button>
                    </div>
                  </div>

                  {!!view.protocol?.capabilities.prompts && (
                    <label className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        data-testid="mcp-prompts-toggle"
                        checked={view.promptsEnabled !== false}
                        onChange={(e) =>
                          void window.codexlike.mcp
                            .setPromptsEnabled(
                              view.config.id,
                              e.target.checked,
                              props.workspacePath ?? undefined
                            )
                            .then(refresh)
                            .catch((error) => setLoadError(String(error)))
                        }
                      />
                      启用 MCP 提示模板
                    </label>
                  )}
                  {!!view.protocol?.capabilities.resources && (
                    <label className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        data-testid="mcp-resources-toggle"
                        checked={view.resourcesEnabled !== false}
                        onChange={(e) =>
                          void window.codexlike.mcp
                            .setResourcesEnabled(
                              view.config.id,
                              e.target.checked,
                              props.workspacePath ?? undefined
                            )
                            .then(refresh)
                            .catch((error) => setLoadError(String(error)))
                        }
                      />
                      启用 MCP 资源发现及读取
                    </label>
                  )}
                  {!!view.protocol?.capabilities.resources && (
                    <label className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        data-testid="mcp-subscriptions-toggle"
                        checked={view.subscriptionsEnabled !== false}
                        onChange={(e) =>
                          void window.codexlike.mcp
                            .setSubscriptionsEnabled(
                              view.config.id,
                              e.target.checked,
                              props.workspacePath ?? undefined
                            )
                            .then(refresh)
                            .catch((error) => setLoadError(String(error)))
                        }
                      />
                      接收资源及列表变化提示
                    </label>
                  )}
                  {view.config.authMode === "oauth" && (
                    <div
                      data-testid="mcp-oauth-controls"
                      className="flex flex-col gap-2 text-sm"
                    >
                      <p>
                        OAuth 账号范围：
                        {view.source === "workspace"
                          ? props.workspacePath
                          : "全局共享"}
                        。在系统浏览器完成授权。
                      </p>
                      <div className="flex gap-2">
                        <button
                          data-testid="mcp-oauth-login"
                          disabled={
                            view.overridden ||
                            logins.includes(view.config.id) ||
                            view.oauth?.pending === true
                          }
                          onClick={() => void login(view)}
                        >
                          登录 / 重新授权
                        </button>
                        <button
                          data-testid="mcp-oauth-logout"
                          disabled={view.overridden}
                          onClick={() => {
                            void window.codexlike.mcp
                              .logout(
                                view.config.id,
                                view.source === "workspace"
                                  ? props.workspacePath
                                  : undefined
                              )
                              .then(() => {
                                setMessage(`已退出「${view.config.name}」`);
                                setMessageError(false);
                                return refresh();
                              })
                              .catch((error: unknown) => {
                                setMessage(
                                  error instanceof Error
                                    ? error.message
                                    : "退出登录失败"
                                );
                                setMessageError(true);
                              });
                          }}
                        >
                          退出登录
                        </button>
                        {(logins.includes(view.config.id) ||
                          view.oauth?.pending === true) && (
                          <button
                            data-testid="mcp-oauth-cancel"
                            onClick={() =>
                              void window.codexlike.mcp.cancelLogin(
                                view.config.id,
                                view.source === "workspace"
                                  ? props.workspacePath
                                  : undefined
                              )
                            }
                          >
                            取消登录
                          </button>
                        )}
                        <button
                          data-testid="mcp-oauth-configure"
                          disabled={
                            logins.includes(view.config.id) ||
                            view.oauth?.pending === true ||
                            view.overridden
                          }
                          onClick={() => {
                            setOAuthEditing(view.config.id);
                            setOAuthClient({
                              issuer: "",
                              clientId: "",
                              clientSecret: "",
                              metadataUrl: "",
                              redirectUri: "",
                            });
                          }}
                        >
                          配置客户端
                        </button>
                      </div>
                      {oauthEditing === view.config.id && (
                        <form
                          data-testid="mcp-oauth-client-form"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void window.codexlike.mcp
                              .configureOAuth(
                                view.config.id,
                                oauthClient,
                                view.source === "workspace"
                                  ? props.workspacePath
                                  : undefined
                              )
                              .then(async () => {
                                await refresh();
                                setOAuthEditing(undefined);
                                setOAuthClient({
                                  issuer: "",
                                  clientId: "",
                                  clientSecret: "",
                                  metadataUrl: "",
                                  redirectUri: "",
                                });
                                setMessage(
                                  "客户端配置已加密保存，原值已遮蔽；请点击登录"
                                );
                                setMessageError(false);
                              })
                              .catch((error) => {
                                setMessage(
                                  error instanceof Error
                                    ? error.message
                                    : "OAuth 配置保存失败"
                                );
                                setMessageError(true);
                              });
                          }}
                        >
                          <p>
                            需要预注册时填写授权方 issuer、Client ID 和所需的
                            Client Secret；也可填写实际托管的 HTTPS
                            客户端元数据文档 URL。回调默认使用 http://127.0.0.1
                            的动态端口和 /oauth/callback，固定回调可在下方指定。
                          </p>
                          {(
                            [
                              ["issuer", "Issuer"],
                              ["clientId", "Client ID"],
                              ["clientSecret", "Client Secret"],
                              ["metadataUrl", "客户端元数据 URL"],
                              ["redirectUri", "固定本机回调 URI（可选）"],
                            ] as const
                          ).map(([key, label]) => (
                            <label key={key}>
                              {label}
                              <input
                                data-testid={`mcp-oauth-${key}`}
                                type={
                                  key === "clientSecret" ? "password" : "text"
                                }
                                autoComplete="off"
                                value={oauthClient[key]}
                                onChange={(event) =>
                                  setOAuthClient((current) => ({
                                    ...current,
                                    [key]: event.target.value,
                                  }))
                                }
                              />
                            </label>
                          ))}
                          <button data-testid="mcp-oauth-save" type="submit">
                            加密保存客户端配置
                          </button>
                          <button
                            data-testid="mcp-oauth-config-cancel"
                            type="button"
                            onClick={() => {
                              setOAuthEditing(undefined);
                              setOAuthClient({
                                issuer: "",
                                clientId: "",
                                clientSecret: "",
                                metadataUrl: "",
                                redirectUri: "",
                              });
                            }}
                          >
                            取消
                          </button>
                        </form>
                      )}
                    </div>
                  )}

                  {view.tools.length > 0 && (
                    <ul className="flex flex-col gap-1">
                      {view.tools.map((tool) => (
                        <li
                          key={tool.name}
                          className="flex items-center justify-between gap-2 rounded-md bg-surface px-2.5 py-1.5"
                        >
                          <div className="min-w-0">
                            <p className="truncate font-mono text-xs text-fg">
                              {tool.name}
                            </p>
                            <p className="truncate text-xs text-fg-muted">
                              {tool.description}
                            </p>
                          </div>
                          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-fg-muted">
                            <input
                              type="checkbox"
                              className="accent-accent"
                              data-testid={`mcp-tool-toggle-${tool.name}`}
                              checked={tool.enabled}
                              disabled={view.overridden}
                              onChange={(e) =>
                                void toggleTool(
                                  tool.name,
                                  e.target.checked,
                                  view.source === "workspace"
                                )
                              }
                            />
                            {tool.enabled ? "已启用" : "已禁用"}
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}

                  {view.status === "connected" && view.tools.length === 0 && (
                    <p className="text-xs text-fg-muted">此服务器未提供工具</p>
                  )}
                </div>
              </dialog>
            </li>
          );
        })}
      </ul>

      {servers !== null && servers.length === 0 && !showForm && (
        <p className="rounded-lg bg-surface-muted px-4 py-6 text-center text-sm text-fg-muted">
          尚未配置 MCP 服务器，添加后即可使用外部工具。
        </p>
      )}

      {showForm && (
        <div
          ref={scrollToForm}
          data-testid="mcp-server-form"
          className="flex flex-col gap-3 rounded-lg bg-surface-muted px-4 py-3"
        >
          <label className="flex flex-col gap-1 text-xs text-fg-muted">
            连接方式
            <select
              data-testid="mcp-form-type"
              value={form.type ?? "stdio"}
              onChange={(e) => {
                setForm({ ...form, type: e.target.value as "stdio" | "http" });
                setEnvEdits({});
              }}
            >
              <option value="stdio">stdio</option>
              <option value="http">Streamable HTTP</option>
            </select>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              名称（决定工具前缀 mcp_名称_工具）
              <input
                data-testid="mcp-form-name"
                className="rounded-md bg-surface px-2.5 py-1.5 text-sm text-fg outline-none transition-shadow duration-150 ease-out focus:input-focus-ring"
                placeholder="如 filesystem"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </label>
            {form.type !== "http" && (
              <label className="flex flex-col gap-1 text-xs text-fg-muted">
                启动命令（可执行文件）
                <input
                  data-testid="mcp-form-command"
                  className="rounded-md bg-surface px-2.5 py-1.5 font-mono text-sm text-fg outline-none transition-shadow duration-150 ease-out focus:input-focus-ring"
                  placeholder="如 node 或 npx"
                  value={form.command}
                  onChange={(e) =>
                    setForm({ ...form, command: e.target.value })
                  }
                />
              </label>
            )}
          </div>
          {form.type === "http" && (
            <label>
              认证模式
              <select
                data-testid="mcp-form-auth-mode"
                value={form.authMode ?? "static"}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    authMode: event.target.value as "static" | "oauth",
                  }))
                }
              >
                <option value="static">静态 Headers</option>
                <option value="oauth">OAuth</option>
              </select>
            </label>
          )}
          {form.type === "http" && (
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              MCP URL（远端 HTTPS；回环地址允许 HTTP）
              <input
                data-testid="mcp-form-url"
                className="rounded-md bg-surface px-2.5 py-1.5 text-sm text-fg"
                value={form.url ?? ""}
                onChange={(e) => setForm({ ...form, url: e.target.value })}
              />
            </label>
          )}
          {form.type !== "http" && (
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              参数（每行一个）
              <textarea
                data-testid="mcp-form-args"
                rows={2}
                className="rounded-md bg-surface px-2.5 py-1.5 font-mono text-sm text-fg outline-none transition-shadow duration-150 ease-out focus:input-focus-ring"
                placeholder={"server.js\n--stdio"}
                value={form.argsText}
                onChange={(e) => setForm({ ...form, argsText: e.target.value })}
              />
            </label>
          )}
          {editingId !== null &&
            Object.entries(envEdits).map(([key, edit]) => (
              <label
                key={key}
                className="flex items-center gap-2 text-xs text-fg-muted"
              >
                {key}（已保存，值已隐藏）
                <select
                  aria-label={`${key} 处理方式`}
                  data-testid={`mcp-${form.type === "http" ? "header" : "env"}-action-${key}`}
                  value={edit.mode}
                  onChange={(e) =>
                    setEnvEdits({
                      ...envEdits,
                      [key]: { ...edit, mode: e.target.value },
                    })
                  }
                >
                  <option value="keep">保留原值</option>
                  <option value="replace">替换</option>
                  <option value="clear">清空值</option>
                  <option value="remove">删除</option>
                </select>
                {edit.mode === "replace" && (
                  <input
                    type="password"
                    autoComplete="new-password"
                    aria-label={`${key} 新值`}
                    data-testid={`mcp-${form.type === "http" ? "header" : "env"}-value-${key}`}
                    value={edit.value}
                    onChange={(e) =>
                      setEnvEdits({
                        ...envEdits,
                        [key]: { ...edit, value: e.target.value },
                      })
                    }
                  />
                )}
              </label>
            ))}
          <label className="flex flex-col gap-1 text-xs text-fg-muted">
            {form.type === "http" ? "Headers" : "环境变量"}（新增或替换，每行
            KEY=VALUE；经加密存储）
            <textarea
              data-testid={
                form.type === "http" ? "mcp-form-headers" : "mcp-form-env"
              }
              autoComplete="off"
              style={{ WebkitTextSecurity: "disc" } as React.CSSProperties}
              rows={2}
              className="rounded-md bg-surface px-2.5 py-1.5 font-mono text-sm text-fg outline-none transition-shadow duration-150 ease-out focus:input-focus-ring"
              placeholder={"API_TOKEN=xxx\nDEBUG=1"}
              value={
                form.type === "http" ? (form.headersText ?? "") : form.envText
              }
              onChange={(e) =>
                setForm({
                  ...form,
                  ...(form.type === "http"
                    ? { headersText: e.target.value }
                    : { envText: e.target.value }),
                })
              }
            />
          </label>
          {formError !== "" && (
            <p className="text-xs text-danger-fg">{formError}</p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="rounded-md px-3 py-1.5 text-sm text-fg-muted hover:bg-hover hover:text-fg"
              onClick={() => {
                setShowForm(false);
                setFormError("");
              }}
            >
              取消
            </button>
            <button
              type="button"
              formNoValidate
              data-testid="mcp-form-submit"
              disabled={busy}
              className="rounded-md bg-accent px-3 py-1.5 text-sm text-on-accent hover:bg-accent-hover disabled:opacity-50"
              onClick={() => void addServer()}
            >
              {busy ? "连接中…" : "保存并连接"}
            </button>
          </div>
        </div>
      )}
      <div
        data-testid="mcp-secrets"
        className="flex flex-wrap items-center gap-3 rounded-xl border border-line p-4 text-sm [&>p]:w-full [&>p]:text-xs [&>p]:text-fg-muted [&_input]:rounded-md [&_input]:border [&_input]:border-line [&_input]:p-1.5 [&_button]:rounded-md [&_button]:bg-surface-muted [&_button]:px-3 [&_button]:py-1.5 [&_button:disabled]:opacity-50"
      >
        <h3>私有凭据</h3>
        <p>
          使用 {"${secret:NAME}"}{" "}
          引用；仅在所属范围查找，工作区不会回退全局。保存后请重新检视并信任配置。
        </p>
        <label>
          所属范围{" "}
          <select
            data-testid="mcp-secret-scope"
            value={secretScope}
            disabled={secretBusy}
            onChange={(e) =>
              setSecretScope(e.target.value as "global" | "workspace")
            }
          >
            <option value="global">全局</option>
            {props.workspacePath && (
              <option value="workspace">当前工作区</option>
            )}
          </select>
        </label>
        <p data-testid="mcp-secret-owner">{secretPath ?? "全局"}</p>
        {secretNames.map((name) => (
          <div key={name} data-testid="mcp-secret-row">
            <span>{name}：已保存（值已遮蔽）</span>
            <button
              data-testid="mcp-secret-edit"
              disabled={secretBusy}
              onClick={() => {
                setSecretName(name);
                setSecretValue("");
              }}
            >
              更新
            </button>
            <button
              data-testid="mcp-secret-delete"
              disabled={secretBusy}
              onClick={() => void changeSecret(true, name)}
            >
              删除
            </button>
          </div>
        ))}
        <label>
          名称{" "}
          <input
            data-testid="mcp-secret-name"
            value={secretName}
            disabled={secretBusy}
            autoComplete="off"
            onChange={(e) => setSecretName(e.target.value)}
          />
        </label>
        <label>
          秘密值{" "}
          <input
            data-testid="mcp-secret-value"
            type="password"
            value={secretValue}
            disabled={secretBusy}
            autoComplete="new-password"
            onChange={(e) => setSecretValue(e.target.value)}
          />
        </label>
        <button
          data-testid="mcp-secret-save"
          disabled={secretBusy || !secretName || !secretValue}
          onClick={() => void changeSecret()}
        >
          加密保存
        </button>
        {secretError && <p role="alert">{secretError}</p>}
      </div>
      {!timeoutLoaded && (
        <div
          role={timeoutMessageError ? "alert" : "status"}
          className="text-sm text-fg-muted"
        >
          {timeoutMessageError ? (
            <>
              <p className="text-danger-fg">加载失败：{timeoutMessage}</p>
              <button
                type="button"
                data-testid="mcp-timeout-settings-retry"
                onClick={() => void refreshTimeouts()}
                className="mt-2 rounded-md px-3 py-1 text-sm text-fg-muted hover:bg-hover hover:text-fg"
              >
                重试
              </button>
            </>
          ) : (
            "正在加载…"
          )}
        </div>
      )}
      {timeoutLoaded && (
        <McpTimeoutSettingsBody
          callTimeout={callTimeout}
          connectTimeout={connectTimeout}
          onCallInput={setCallTimeout}
          onConnectInput={setConnectTimeout}
          onSave={() => void saveTimeouts()}
          saving={timeoutSaving}
          message={timeoutMessage}
          messageError={timeoutMessageError}
        />
      )}
    </section>
  );
}

/**
 * MCP 超时表体（执行设置票 07，容器/表体分离同 ExecutionSettingsBody 先例，
 * 便于静态渲染测试）：工具调用超时与连接超时两项数字输入 + 一次保存。
 * 非法输入在保存时经解析函数回退默认值并写回（与执行分区同语义）；
 * 超时以秒呈现与存储，宿主侧换算毫秒注入 manager。
 */
export function McpTimeoutSettingsBody(props: {
  /** 输入框当前文本（容器持有，便于回退默认后写回展示） */
  callTimeout: string;
  connectTimeout: string;
  onCallInput: (value: string) => void;
  onConnectInput: (value: string) => void;
  onSave: () => void;
  saving: boolean;
  message: string;
  messageError: boolean;
}) {
  return (
    <div
      data-testid="mcp-timeout-settings"
      className="flex flex-col gap-4 rounded-lg bg-surface-muted px-4 py-3"
    >
      <label className="flex flex-col gap-1 text-sm text-fg-muted">
        工具调用超时（5-300 秒）
        <input
          type="number"
          min={5}
          max={300}
          step={1}
          id="setting-mcp-call-timeout"
          data-testid="mcp-call-timeout-input"
          className="w-32 rounded-md bg-surface px-2.5 py-1.5 font-mono text-sm text-fg outline-none transition-shadow duration-150 ease-out focus:input-focus-ring"
          value={props.callTimeout}
          onChange={(e) => props.onCallInput(e.target.value)}
        />
        <span className="text-xs text-fg-subtle">
          等待 MCP 工具执行返回的时限（默认 30）；慢外部 server
          可调大，改动对下一次工具调用生效。
        </span>
      </label>

      <label className="flex flex-col gap-1 text-sm text-fg-muted">
        连接超时（5-120 秒）
        <input
          type="number"
          min={5}
          max={120}
          step={1}
          id="setting-mcp-connect-timeout"
          data-testid="mcp-connect-timeout-input"
          className="w-32 rounded-md bg-surface px-2.5 py-1.5 font-mono text-sm text-fg outline-none transition-shadow duration-150 ease-out focus:input-focus-ring"
          value={props.connectTimeout}
          onChange={(e) => props.onConnectInput(e.target.value)}
        />
        <span className="text-xs text-fg-subtle">
          建立 server 连接（启动进程 + 握手 + 工具发现）的时限（默认
          15）；慢启动的 server 可调大，改动对下一次连接生效。
        </span>
      </label>

      <div className="flex items-center justify-end gap-3">
        <button
          type="button"
          data-testid="mcp-timeout-settings-save"
          disabled={props.saving}
          className="rounded-md bg-accent px-3 py-1.5 text-sm text-on-accent hover:bg-accent-hover disabled:opacity-50"
          onClick={props.onSave}
        >
          {props.saving ? "保存中…" : "保存"}
        </button>
        {props.message !== "" && (
          <p
            data-testid="mcp-timeout-settings-message"
            className={`text-xs ${props.messageError ? "text-danger-fg" : "text-ok-fg"}`}
          >
            {props.message}
          </p>
        )}
      </div>
    </div>
  );
}
