import { useEffect, useState } from "react";

import {
  PROVIDER_PRESETS,
  findProviderPreset,
  firstModelOf,
  modelDisplayNameOf,
  resolveContextWindowOf,
  resolveProviderPreset,
  type ConnectionProbeResult,
  type ProviderPreset,
  type ProviderProfile,
} from "@codexlike/agent-core";

import {
  extractHost,
  formatContextWindow,
  formatProbeBadgeText,
} from "../lib/model-management";
import {
  ProviderProfileDrawer,
  type ProviderDrawerMode,
} from "./ProviderProfileDrawer";

const OFFICIAL_PRESETS = PROVIDER_PRESETS.filter(
  (preset) => preset.category === "official"
);
const OTHER_PRESETS = PROVIDER_PRESETS.filter(
  (preset) => preset.category !== "official"
);
const CUSTOM_PRESET =
  findProviderPreset("custom") ??
  PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1]!;

/**
 * B 方案模型管理主画布（ADR 0045）：
 * 上半区为已接入提供商卡片墙，下半区为 10 项开箱预设画廊，
 * 点击任意提供商或预设滑出两步配置抽屉。
 */
export function ModelSettingsSection(props: {
  onProfilesChanged?: () => void;
}) {
  const [profiles, setProfiles] = useState<ProviderProfile[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [drawerTarget, setDrawerTarget] = useState<ProviderDrawerMode | null>(
    null
  );
  const [testingProfileId, setTestingProfileId] = useState<string | null>(null);
  const [profileProbes, setProfileProbes] = useState<
    Record<string, ConnectionProbeResult>
  >({});

  async function refresh(notify = false) {
    setLoadError("");
    try {
      const next = await window.codexlike.providerProfiles.list();
      setProfiles(next);
      if (notify) {
        props.onProfilesChanged?.();
      }
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }

  useEffect(() => {
    void refresh(false);
    // 仅挂载加载一次；后续变更经 refresh(true) 同步。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function countForPreset(presetId: string): number {
    return (profiles ?? []).filter(
      (profile) => resolveProviderPreset(profile).id === presetId
    ).length;
  }

  function openNewFromPreset(preset: ProviderPreset) {
    setDrawerTarget({
      kind: "new",
      preset,
      existingCount: countForPreset(preset.id),
    });
  }

  async function testProfileConnection(profile: ProviderProfile) {
    const model = firstModelOf(profile);
    if (!model) return;
    setTestingProfileId(profile.id);
    try {
      const result = await window.codexlike.providerProfiles.testConnection({
        baseURL: profile.baseURL,
        apiKey: profile.apiKey,
        model,
      });
      setProfileProbes((prev) => ({ ...prev, [profile.id]: result }));
    } catch (error) {
      setProfileProbes((prev) => ({
        ...prev,
        [profile.id]: {
          ok: false,
          model,
          kind: "network",
          latencyMs: 0,
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    } finally {
      setTestingProfileId(null);
    }
  }

  async function removeProfile(profile: ProviderProfile) {
    if (!window.confirm(`确定删除「${profile.name}」吗？`)) return;
    await window.codexlike.providerProfiles.remove(profile.id);
    setProfileProbes((prev) => {
      const next = { ...prev };
      delete next[profile.id];
      return next;
    });
    await refresh(true);
  }

  return (
    <section
      data-testid="model-settings-canvas"
      className="flex flex-col gap-7"
    >
      {/* 区域 1：已接入提供商卡片墙 */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-medium text-fg">
              已接入提供商{profiles !== null ? ` (${profiles.length})` : ""}
            </h2>
            <p className="text-xs text-fg-muted">
              按配置顺序展示；首家提供商的首个模型为新建任务默认回退。API Key
              经系统加密存储，磁盘上无明文。
            </p>
          </div>
          <button
            type="button"
            data-testid="profile-create"
            disabled={profiles === null}
            onClick={() => openNewFromPreset(CUSTOM_PRESET)}
            className="rounded-md bg-accent px-3 py-1.5 text-sm text-on-accent hover:bg-accent-hover disabled:opacity-50"
          >
            + 自定义端点
          </button>
        </div>

        {loadError !== "" && (
          <div
            role="alert"
            className="rounded-md bg-danger-bg px-3 py-2 text-sm text-danger-fg"
          >
            <p>加载失败：{loadError}</p>
            <button
              type="button"
              data-testid="profile-settings-retry"
              onClick={() => void refresh(false)}
              className="mt-2 rounded-md px-3 py-1 text-sm text-fg-muted hover:bg-hover hover:text-fg"
            >
              重试
            </button>
          </div>
        )}

        {profiles === null && loadError === "" && (
          <p role="status" className="text-sm text-fg-muted">
            正在加载…
          </p>
        )}

        {profiles !== null && profiles.length === 0 && (
          <div
            data-testid="provider-empty-state"
            className="rounded-lg bg-surface-muted px-6 py-8 text-center text-sm text-fg-muted"
          >
            尚未配置任何提供商，从下方预设画廊点选一家即可开始两步配置
          </div>
        )}

        {profiles !== null && profiles.length > 0 && (
          <ul
            data-testid="provider-card-wall"
            className="grid grid-cols-1 gap-3.5 md:grid-cols-2"
          >
            {profiles.map((profile, idx) => {
              const preset = resolveProviderPreset(profile);
              const probe = profileProbes[profile.id];
              return (
                <li
                  key={profile.id}
                  data-testid={`provider-card-${profile.id}`}
                  className="flex flex-col justify-between gap-4 rounded-lg bg-surface-muted p-4 transition hover:bg-hover"
                >
                  <div className="flex flex-col gap-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-surface text-xs font-semibold text-fg">
                          {preset.shortTag}
                        </span>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <h3 className="truncate text-sm font-semibold text-fg">
                              {profile.name}
                            </h3>
                            {idx === 0 && (
                              <span
                                data-testid="provider-default-badge"
                                className="rounded bg-surface px-1.5 py-0.5 text-[10px] text-fg-muted"
                              >
                                默认回退源
                              </span>
                            )}
                          </div>
                          <p
                            title={profile.baseURL}
                            className="truncate font-mono text-[11px] text-fg-subtle"
                          >
                            {extractHost(profile.baseURL)}
                          </p>
                        </div>
                      </div>
                      {probe && (
                        <span
                          data-testid={`provider-card-probe-${profile.id}`}
                          title={probe.message}
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                            probe.ok
                              ? "bg-ok-bg text-ok-fg"
                              : "bg-danger-bg text-danger-fg"
                          }`}
                        >
                          {formatProbeBadgeText(probe)}
                        </span>
                      )}
                    </div>

                    {/* 模型芯片与单模型生效上下文窗口 */}
                    <div className="flex flex-wrap gap-1.5">
                      {profile.models.map((entry, mIdx) => {
                        const displayName = modelDisplayNameOf(entry);
                        const windowTokens = resolveContextWindowOf(
                          profile,
                          entry.id
                        );
                        return (
                          <span
                            key={entry.id}
                            title={
                              displayName !== entry.id
                                ? `${displayName} (${entry.id}) · ${windowTokens.toLocaleString()} tokens`
                                : `${entry.id} · ${windowTokens.toLocaleString()} tokens`
                            }
                            className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-1 text-xs text-fg"
                          >
                            {mIdx === 0 && (
                              <span
                                className="h-1.5 w-1.5 rounded-full bg-accent"
                                title="该提供商默认回退模型"
                              />
                            )}
                            <span>{displayName}</span>
                            <span className="font-mono text-[10px] text-fg-subtle">
                              {formatContextWindow(windowTokens)}
                            </span>
                          </span>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        data-testid={`provider-card-test-${profile.id}`}
                        disabled={testingProfileId === profile.id}
                        onClick={() => void testProfileConnection(profile)}
                        className="rounded-md px-2 py-1 text-fg-muted hover:bg-surface hover:text-fg disabled:opacity-40"
                      >
                        {testingProfileId === profile.id
                          ? "探针中…"
                          : "测试连接"}
                      </button>
                      <button
                        type="button"
                        data-testid={`provider-card-models-${profile.id}`}
                        onClick={() =>
                          setDrawerTarget({
                            kind: "edit",
                            profile,
                            initialStep: 2,
                          })
                        }
                        className="rounded-md px-2 py-1 text-fg-muted hover:bg-surface hover:text-fg"
                      >
                        管理模型
                      </button>
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        data-testid={`provider-card-config-${profile.id}`}
                        onClick={() =>
                          setDrawerTarget({
                            kind: "edit",
                            profile,
                            initialStep: 1,
                          })
                        }
                        className="rounded-md bg-surface px-2.5 py-1 font-medium text-fg hover:bg-selected"
                      >
                        配置
                      </button>
                      <button
                        type="button"
                        data-testid={`provider-card-delete-${profile.id}`}
                        onClick={() => void removeProfile(profile)}
                        className="rounded-md px-2 py-1 text-fg-muted hover:bg-danger-bg hover:text-danger-fg"
                      >
                        删除
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* 区域 2：10 项内置提供商预设画廊 */}
      <div
        data-testid="provider-preset-gallery"
        className="flex flex-col gap-4 border-t border-line pt-6"
      >
        <div>
          <h3 className="text-sm font-semibold text-fg">从提供商预设库添加</h3>
          <p className="text-xs text-fg-muted">
            点选任意模板启动两步配置抽屉；支持为同一提供商重复创建多份独立配置（如个人
            / 团队 Key 或国内 / 海外端点）。
          </p>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-[11px] font-medium text-fg-subtle">
            官方直连（自动匹配思考参数格式）
          </span>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
            {OFFICIAL_PRESETS.map((preset) => {
              const count = countForPreset(preset.id);
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`provider-preset-${preset.id}`}
                  disabled={profiles === null}
                  onClick={() => openNewFromPreset(preset)}
                  className="flex flex-col gap-1.5 rounded-xl border border-line bg-canvas p-3 text-left transition hover:bg-surface-muted disabled:opacity-50"
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="flex h-7 w-7 items-center justify-center rounded-md bg-surface-muted text-[11px] font-semibold text-fg">
                      {preset.shortTag}
                    </span>
                    {count > 0 && (
                      <span
                        data-testid={`provider-preset-count-${preset.id}`}
                        className="rounded-full bg-surface-muted px-2 py-0.5 text-[10px] text-fg-muted"
                      >
                        已配 {count} 份
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-medium text-fg">
                    {preset.name}
                  </div>
                  <div className="line-clamp-2 text-[11px] text-fg-subtle">
                    {preset.description}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-[11px] font-medium text-fg-subtle">
            本地服务、聚合路由与自定义网关
          </span>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {OTHER_PRESETS.map((preset) => {
              const count = countForPreset(preset.id);
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`provider-preset-${preset.id}`}
                  disabled={profiles === null}
                  onClick={() => openNewFromPreset(preset)}
                  className="flex items-start gap-3 rounded-xl border border-line bg-canvas p-3 text-left transition hover:bg-surface-muted disabled:opacity-50"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-surface-muted text-[11px] font-semibold text-fg">
                    {preset.shortTag}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate text-sm font-medium text-fg">
                        {preset.name}
                      </span>
                      {count > 0 && (
                        <span
                          data-testid={`provider-preset-count-${preset.id}`}
                          className="shrink-0 rounded-full bg-surface-muted px-2 py-0.5 text-[10px] text-fg-muted"
                        >
                          已配 {count} 份
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11px] text-fg-subtle">
                      {preset.description}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {drawerTarget !== null && (
        <ProviderProfileDrawer
          target={drawerTarget}
          onClose={() => setDrawerTarget(null)}
          onSaved={() => refresh(true)}
          onProbeResult={(profileId, result) =>
            setProfileProbes((prev) => ({ ...prev, [profileId]: result }))
          }
        />
      )}
    </section>
  );
}
