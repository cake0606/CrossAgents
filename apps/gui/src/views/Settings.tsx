// Settings, laid out like Codex's: sections on the left, one page of cards on the right.
// 个性化 is kept on this device (docs/tasks/V6-GUI.md §4.4); 模型 is kept by the hub, so every
// window and the hub's own picks (e.g. a worker's model) see the same list.
// 关于 shows both builds and the GUI's own update (src-tauri/src/updates.rs).

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import type { HubInfo } from "@bindings/HubInfo";
import type { HubUpdateStatus } from "@bindings/HubUpdateStatus";
import type { PluginInfo } from "@bindings/PluginInfo";
import { ApiError, api, errorText } from "../api";
import { navigate } from "../App";
import { avatarDataUrlFromFile } from "../avatarImages";
import { ChatAvatar } from "../ChatAvatar";
import { ErrorBox, FamilyMark, Icon, VendorMark, ago, type IconName } from "../components";
import { onHubEvent, useConnectionStatus } from "../hub";
import {
  isThisMachineNode,
  nodeApiParam,
  nodeDisplayName,
  nodeRoleBadge,
  normalizeNodeOs,
  useNodePlugins,
  useSettingsNode,
} from "../nodes";
import { OsIcon } from "../osIcon";
import { useFeatureSupport } from "../lib/features";
import { buildTag } from "../lib/build";
import { setChatProfile, useChatProfile, type ChatProfile } from "../lib/chatProfile";
import { requestRestart, useUiUpdate, useUpdateState } from "../lib/updates";
import { groupModels, prettyModel, vendorLabel } from "../lib/models";
import { cursorFamilies, usesVariantReasoning } from "../lib/reasoning";
import { saveBlob } from "../lib/download";
import { exportPreferences, importPreferences, PREFERENCES_MAX_BYTES } from "../lib/preferencesTransfer";
import { TERMINAL_FONTS, terminalFontFamily, terminalFontKey, type TerminalFont } from "../lib/terminals";
import { FONTS, MODES, PAPERS, resolve, setTheme, useTheme } from "../lib/theme";
import { AgentsPage } from "./Agents";
import { AvatarGallery } from "./AvatarGallery";
import { ConnectionPage } from "./Connection";
import { DevicesPage } from "./Devices";

const PAGES: { key: string; label: string; icon: IconName }[] = [
  { key: "appearance", label: "个性化", icon: "settings" },
  { key: "models", label: "模型", icon: "brain" },
  { key: "agents", label: "智能体", icon: "team" },
  { key: "connection", label: "连接", icon: "connection" },
  { key: "devices", label: "设备", icon: "device" },
  { key: "about", label: "关于", icon: "info" },
];

export function SettingsView({ page }: { page?: string }) {
  // 设备 came after 0.2.6 (docs/API-AUTH.md §4), so it is never inferred from a version: a hub
  // that does not list it hides the entry, and one that answered its request 403 keeps the
  // entry greyed with the hub's message.
  const devices = useFeatureSupport("devices");
  // Kept while the hub has not answered, so opening 设置 → 设备 directly does not flash another
  // page; hidden as soon as the hub says it has no such entry.
  const pages = PAGES.filter((p) => p.key !== "devices" || !devices.known || devices.show);
  const current = pages.find((p) => p.key === page) ?? pages[0];
  return (
    <>
      <div className="topbar">
        <span className="title">设置</span>
      </div>
      <div className="page">
        <div className="page-inner settings-layout">
          <nav className="settings-nav" aria-label="设置分类">
            {pages.map((p) => {
              const off = p.key === "devices" && devices.disabled;
              return (
                <button
                  key={p.key}
                  className={p.key === current.key ? "on" : ""}
                  aria-current={p.key === current.key ? "page" : undefined}
                  aria-disabled={off || undefined}
                  title={off ? devices.reason : undefined}
                  disabled={off}
                  onClick={() => navigate("settings", p.key)}
                >
                  <Icon name={p.icon} size={15} />
                  {p.label}
                </button>
              );
            })}
          </nav>
          <div className="settings">
            <h1 className="settings-title">{current.label}</h1>
            {current.key === "models" ? <ModelsPage /> : current.key === "agents" ? <AgentsPage /> : current.key === "connection" ? <ConnectionPage /> : current.key === "devices" ? <DevicesPage /> : current.key === "about" ? <AboutPage /> : <AppearancePage />}
          </div>
        </div>
      </div>
    </>
  );
}

function AppearancePage() {
  const theme = useTheme();
  const dark = resolve(theme, matchMedia("(prefers-color-scheme: dark)").matches) === "dark";
  return (
    <section className="settings-section">
      <ChatProfileSettings />
      <div className="setting-card">
        <div className="setting-line">
          <div>
            <div className="setting-label">主题</div>
            <div className="setting-hint">跟随系统时，系统切到深色这里也跟着切。</div>
          </div>
          <div className="segmented" role="radiogroup" aria-label="主题">
            {MODES.map((m) => (
              <button key={m.key} role="radio" aria-checked={theme.mode === m.key} className={theme.mode === m.key ? "active" : ""} onClick={() => setTheme({ mode: m.key })}>
                {m.label}
              </button>
            ))}
          </div>
        </div>
        <div className="setting-line">
          <div>
            <div className="setting-label">浅色底色</div>
            <div className="setting-hint">{dark ? (theme.paper === "ink" ? "现在是深色；墨色的主操作在深色下也生效。" : "现在是深色；切回浅色时用这一套。") : "页面的底色，卡片和输入区浮在上面。"}</div>
          </div>
          <div className="papers" role="radiogroup" aria-label="浅色底色">
            {PAPERS.map((p) => (
              <button key={p.key} role="radio" aria-checked={theme.paper === p.key} className={`paper ${theme.paper === p.key ? "on" : ""}`} onClick={() => setTheme({ paper: p.key })} title={p.hint}>
                <span className="paper-swatch" style={{ background: p.swatch }}>
                  <span className="paper-card" style={p.card ? { background: p.card, borderColor: p.card } : undefined} />
                </span>
                {p.label}
              </button>
            ))}
          </div>
        </div>
        <div className="setting-line">
          <div>
            <div className="setting-label">字体风格</div>
            <div className="setting-hint">「柔和」优先苹方 / MiSans / 思源黑体并开启平滑抗锯齿；「衬线 · Claude」正文用 Source Serif + 思源宋体；代码保持等宽。</div>
          </div>
          <div className="segmented" role="radiogroup" aria-label="对话字体">
            {FONTS.map((f) => (
              <button key={f.key} role="radio" aria-checked={theme.font === f.key} className={theme.font === f.key ? "active" : ""} onClick={() => setTheme({ font: f.key })}>
                {f.label}
              </button>
            ))}
          </div>
        </div>
        <TerminalFontSetting font={theme.terminalFont} />
      </div>
      <AvatarGallery />
      <PreferencesTransfer />
    </section>
  );
}

// FontFaceSet.check also succeeds for unknown system families. With a
// missing face the same sample measures differently across fallback fonts.
function hasLocalFont(family: string) {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return true;
  const width = (fallback: string) => {
    ctx.font = `32px ${family}, ${fallback}`;
    return ctx.measureText("Wi01l.").width;
  };
  return width("serif") === width("monospace");
}

function TerminalFontSetting({ font }: { font: TerminalFont }) {
  const [consolas] = useState(() => hasLocalFont("Consolas"));
  return (
    <div className="setting-line terminal-font-setting">
      <div>
        <label className="setting-label" htmlFor="terminal-font">终端字体</label>
        <div className="setting-hint" style={{ fontFamily: terminalFontFamily(font, "var(--font-mono)") }}>
          {font !== "jetbrains" && " main · "}0O 1Il · 终端
        </div>
      </div>
      <select id="terminal-font" value={font} onChange={e => setTheme({ terminalFont: terminalFontKey(e.target.value) })}>
        {TERMINAL_FONTS.map(f => <option key={f.key} value={f.key}>{f.label}</option>)}
      </select>
      {font === "consolas" && !consolas && (
        <div className="setting-hint" role="status">本机未检测到 Consolas，已使用 JetBrainsMono Nerd Font Mono。</div>
      )}
    </div>
  );
}

function PreferencesTransfer() {
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string>();
  async function download() {
    try {
      const blob = new Blob([exportPreferences(localStorage)], { type: "application/json" });
      await saveBlob(blob, "CrossAgents-个性化设置.json");
      setError(undefined);
    } catch (err) {
      setError(`无法导出这台设备的设置。${errorText(err)}`);
    }
  }

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      if (file.size > PREFERENCES_MAX_BYTES) throw new Error("设置文件超过 2 MiB");
      importPreferences(await file.text(), localStorage);
      location.reload();
    } catch (err) {
      setError(`导入失败。${errorText(err)}`);
    }
  }

  return (
    <div className="setting-card">
      <div className="setting-line">
        <div>
          <div className="setting-label">迁移个性化设置</div>
          <div className="setting-hint">在旧客户端导出，再到新客户端导入。导入会覆盖本机的主题、聊天资料和布局。</div>
        </div>
        <div className="row">
          <button type="button" onClick={download}>导出设置</button>
          <button type="button" onClick={() => picker.current?.click()}>导入设置</button>
          <input ref={picker} type="file" accept=".json,application/json" hidden onChange={upload} />
        </div>
      </div>
      <ErrorBox error={error} />
    </div>
  );
}

function ChatProfileSettings() {
  const profile = useChatProfile();
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  function save(patch: Partial<ChatProfile>) {
    setError(undefined);
    void setChatProfile(patch).catch((err) => {
      setError(`头像/昵称已保存在本机，但同步到中心失败：${errorText(err)}`);
    });
  }

  async function chooseImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBusy(true);
    setError(undefined);
    try {
      const dataUrl = await avatarDataUrlFromFile(file);
      await setChatProfile({ avatar: dataUrl });
    } catch (err) {
      setError(`无法保存头像：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="setting-card chat-profile-card">
      <div className="setting-line">
        <div className="chat-profile-identity">
          <ChatAvatar image={profile.avatar} size={44} />
          <div>
            <div className="setting-label">我的聊天资料</div>
            <div className="setting-hint">昵称和头像会自动同步到已连接的中心和其他设备。</div>
          </div>
        </div>
        <div className="row chat-profile-actions">
          <button type="button" disabled={busy} onClick={() => fileInput.current?.click()}>{busy ? "正在读取…" : "选择头像"}</button>
          {profile.avatar && <button type="button" className="ghost" disabled={busy} onClick={() => save({ avatar: null })}>恢复默认</button>}
          <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={chooseImage} />
        </div>
      </div>
      <div className="setting-line">
        <label htmlFor="chat-profile-name" className="setting-label">聊天昵称</label>
        <input id="chat-profile-name" value={profile.name} onChange={(event) => save({ name: event.target.value })} maxLength={32} placeholder="我" />
      </div>
      <div className="setting-line">
        <div className="setting-label">聊天显示</div>
        <div className="segmented" role="group" aria-label="聊天显示">
          <button type="button" aria-pressed={profile.showAvatars} className={profile.showAvatars ? "active" : ""} onClick={() => save({ showAvatars: true })}>显示头像</button>
          <button type="button" aria-pressed={!profile.showAvatars} className={!profile.showAvatars ? "active" : ""} onClick={() => save({ showAvatars: false })}>只看消息</button>
        </div>
      </div>
      <ErrorBox error={error} />
    </div>
  );
}

/** What this window and the hub were built from, and the GUI's own update. */
function AboutPage() {
  const status = useConnectionStatus();
  const [hub, setHub] = useState<HubInfo>();
  useEffect(() => {
    if (status === "connected") api.info().then(setHub, () => {});
  }, [status]);
  const page = __BUILD__;
  return (
    <section className="settings-section">
      <div className="setting-card">
        <div className="setting-line">
          <div>
            <div className="setting-label">界面</div>
            <div className="setting-hint">这个窗口</div>
          </div>
          <span className="mono">
            {buildTag(page)}
            {page.dev && <span className="chip small">dev</span>}
          </span>
        </div>
        <div className="setting-line">
          <div>
            <div className="setting-label">hub</div>
            <div className="setting-hint mono">{hub ? hub.home : status === "connected" ? "…" : "未连接"}</div>
          </div>
          {hub && (
            <span className="mono">
              {buildTag(hub)}
              {hub.debug && <span className="chip small">dev</span>}
            </span>
          )}
        </div>
      </div>
      <HubUpdateCard hub={hub} onReconnected={() => void api.info().then(setHub, () => {})} />
      <UpdateCard />
    </section>
  );
}

function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Remote & local Hub self-update: checks signed `hub-latest.json` and performs zero-downtime handoff. */
function HubUpdateCard({ hub, onReconnected }: { hub?: HubInfo; onReconnected: () => void }) {
  const status = useConnectionStatus();
  const [state, setState] = useState<HubUpdateStatus>();
  const [unsupported, setUnsupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const wasRestarting = useRef(false);

  const load = useCallback(async () => {
    try {
      const next = await api.hubUpdate();
      setState(next);
      setUnsupported(false);
      if (next.phase === "restarting") wasRestarting.current = true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setUnsupported(true);
      }
    }
  }, []);

  useEffect(() => {
    if (status !== "connected") return;
    if (wasRestarting.current) {
      wasRestarting.current = false;
      onReconnected();
    }
    void load();
  }, [status, load, onReconnected]);

  useEffect(() => {
    return onHubEvent((event) => {
      if (event.type === "hub.update.changed") void load();
    });
  }, [load]);

  const active =
    state?.phase === "checking" ||
    state?.phase === "downloading" ||
    state?.phase === "verifying" ||
    state?.phase === "restarting";

  useEffect(() => {
    if (!active || status !== "connected") return;
    const timer = setInterval(() => void load(), 1200);
    return () => clearInterval(timer);
  }, [active, status, load]);

  if (status !== "connected" && !wasRestarting.current) return null;

  async function runCheck() {
    setBusy(true);
    setActionError(undefined);
    try {
      setState(await api.checkHubUpdate());
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setActionError("当前设备权限不足（需要 Admin 权限）：可在「设置 → 设备」中将本机权限改为 Admin。");
      } else {
        setActionError(errorText(err));
      }
    } finally {
      setBusy(false);
    }
  }

  async function runApply() {
    setBusy(true);
    setActionError(undefined);
    try {
      const next = await api.applyHubUpdate();
      setState(next);
      if (next.phase === "restarting") wasRestarting.current = true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setActionError("当前设备权限不足（需要 Admin 权限）：可在「设置 → 设备」中将本机权限改为 Admin。");
      } else {
        setActionError(errorText(err));
      }
    } finally {
      setBusy(false);
    }
  }

  if (unsupported) {
    return (
      <div className="setting-card">
        <div className="setting-line">
          <div>
            <div className="setting-label">Hub 远程升级</div>
            <div className="setting-hint">
              当前连接的 Hub（{hub ? `v${hub.version}` : "旧版本"}）暂不支持远程自升级；升级至 v0.3.29+ 后即可直接在线升级。
            </div>
          </div>
        </div>
      </div>
    );
  }

  const at = (iso: string) => new Date(iso).toLocaleString("zh-CN", { hour12: false });
  const phase = state?.phase ?? "idle";
  let text = "正在读取 Hub 升级状态…";
  if (wasRestarting.current && status !== "connected") {
    text = "正在无损切换至新版 Hub，运行中的会话保持不断线，连接稍后自动恢复…";
  } else if (state) {
    switch (phase) {
      case "idle":
        text = `当前运行 v${state.current_version}，尚未检查最新 Hub 版本。`;
        break;
      case "checking":
        text = "正在检查最新签名清单…";
        break;
      case "up_to_date":
        text = `Hub 已是最新版本 v${state.current_version}${state.checked_at ? `（${at(state.checked_at)} 检查）` : ""}。`;
        break;
      case "available":
        text = state.platform_supported
          ? `发现新版 Hub v${state.available_version}（当前 v${state.current_version}）。升级过程采用无损切换，运行中的智能体会话不会中断。`
          : `发现新版 v${state.available_version}，但当前发布清单暂未提供 ${state.platform} 平台的独立 Hub 二进制。`;
        break;
      case "downloading": {
        const pct = state.percent != null ? `${state.percent}%` : "";
        const sizeInfo =
          state.total_bytes != null
            ? `${formatBytesMb(state.downloaded_bytes)} / ${formatBytesMb(state.total_bytes)}`
            : formatBytesMb(state.downloaded_bytes);
        text = `正在下载 Hub v${state.available_version ?? ""}（${[pct, sizeInfo].filter(Boolean).join(" · ")}）…`;
        break;
      }
      case "verifying":
        text = `正在校验 Hub v${state.available_version ?? ""} 签名哈希与可执行预检…`;
        break;
      case "restarting":
        text = `正在无损切换至 Hub v${state.available_version ?? ""}，运行中的会话保持不断线，稍后自动重连…`;
        break;
      case "error":
        text = `升级出错：${state.error ?? "未知错误"}`;
        break;
    }
  }

  const showProgress = state && (phase === "downloading" || phase === "verifying");
  const progressPct = phase === "verifying" ? 100 : (state?.percent ?? 0);

  return (
    <div className="setting-card">
      <div className="setting-line">
        <div style={{ flex: 1, minWidth: 220 }}>
          <div className="setting-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span>Hub 远程升级</span>
            {state && <span className="chip small mono">{state.platform}</span>}
          </div>
          <div className="setting-hint">{text}</div>
          {state?.notes && phase === "available" && (
            <div className="setting-hint" style={{ marginTop: 4 }}>{state.notes}</div>
          )}
          {showProgress && (
            <div className="quota-bar" style={{ marginTop: 8, maxWidth: 320 }}>
              <span style={{ width: `${Math.max(4, Math.min(100, progressPct))}%`, background: "var(--accent)" }} />
            </div>
          )}
        </div>
        <div className="row">
          {!active && (
            <button type="button" className="ghost small" disabled={busy || status !== "connected"} onClick={() => void runCheck()}>
              {busy ? "检查中…" : "检查 Hub 更新"}
            </button>
          )}
          {state?.can_apply && !active && (
            <button type="button" className="primary small" disabled={busy || status !== "connected"} onClick={() => void runApply()}>
              升级到 v{state.available_version}
            </button>
          )}
        </div>
      </div>
      {actionError && (
        <div style={{ padding: "0 16px 12px" }}>
          <ErrorBox error={actionError} />
        </div>
      )}
    </div>
  );
}

/** Checks for, downloads and installs a newer GUI; the next launch then upgrades the local hub. */
function UpdateCard() {
  const bridge = window.crossagents?.updates;
  const [state, setState] = useUpdateState();
  const ui = useUiUpdate();
  const [uiCheck, setUiCheck] = useState<"idle" | "checking" | "latest" | "error">("idle");
  async function checkUi() {
    if (!bridge?.ui || uiCheck === "checking") return;
    setUiCheck("checking");
    try {
      await bridge.ui.check();
      setUiCheck(bridge.ui.get() ? "idle" : "latest");
    } catch {
      setUiCheck("error");
    }
  }
  const revision = document.querySelector<HTMLMetaElement>('meta[name="ui-revision"]')?.content;
  if (state === undefined) return null;
  const at = (iso: string) => new Date(iso).toLocaleString("zh-CN", { hour12: false });
  let text: string;
  let action: { label: string; run: () => void } | undefined;
  const check = { label: "检查更新", run: () => void bridge?.check().then(setState, () => {}) };
  switch (state?.state) {
    case "manual":
      text = state.reason;
      break;
    case undefined:
      text = "开发版和浏览器里打开的页面不会自动更新。";
      break;
    case "idle":
      text = "还没有检查过。";
      action = check;
      break;
    case "checking":
      text = "正在检查…";
      break;
    case "latest":
      text = `已是最新版本（${at(state.checked_at)} 检查）。`;
      action = check;
      break;
    case "downloading":
      text = `发现 ${state.version}，正在后台下载（${state.percent}%）…`;
      break;
    case "ready":
      text = state.message ?? `${state.version} 已下载，重启客户端即可安装。`;
      action = { label: "重启并安装", run: requestRestart };
      break;
    case "error":
      text = `更新失败（${at(state.checked_at)}）：${state.message}`;
      action = { label: "重试", run: check.run };
      break;
  }
  return (
    <div className="setting-card">
      <div className="setting-line">
        <div>
          <div className="setting-label">桌面客户端更新</div>
          <div className="setting-hint">{text}</div>
          {revision && <div className="setting-hint">已应用签名界面更新 · {revision}</div>}
          {state && state.state !== "manual" && <div className="setting-hint">每 4 小时自动检查一次；托盘菜单里也可以检查。</div>}
        </div>
        <div className="update-actions">
          {bridge?.restart && state?.state !== "ready" && (
            <button className="ghost small" disabled={state?.state === "checking" || state?.state === "downloading" || ui?.applying} onClick={requestRestart}>
              重启 CrossAgents
            </button>
          )}
          {action && (
            <button className={state?.state === "ready" ? "primary small" : "ghost small"} disabled={ui?.applying} onClick={action.run}>
              {action.label}
            </button>
          )}
        </div>
      </div>
      {bridge?.ui && state?.state !== "ready" && (
        <div className="setting-line">
          <div>
            <div className="setting-label">{ui ? "界面更新已就绪" : "界面热更新"}</div>
            <div className="setting-hint" role="status">
              {ui ? ui.message ?? "可以立即刷新界面，或等窗口空闲时自动更新。"
                : uiCheck === "latest" ? "暂无新的界面更新。"
                : uiCheck === "error" ? "检查失败，请稍后重试。"
                : "只更新界面，无需重启客户端。"}
            </div>
          </div>
          {ui ? (
            <button className="primary small" disabled={ui.applying} onClick={ui.apply}>
              {ui.applying ? "正在应用…" : "立即应用"}
            </button>
          ) : (
            <button className="ghost small" disabled={uiCheck === "checking"} onClick={checkUi}>
              {uiCheck === "checking" ? "正在检查…" : "检查界面更新"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Per device, then per vendor, every model its logins can use on the selected device. */
function ModelsPage() {
  const {
    list: nodeList,
    connection,
    targetNodeId,
    setTargetNodeId,
    activeNode,
    activeName,
    activeRole,
    isRemote,
    isThisMachine,
    isOnline,
  } = useSettingsNode("crossagents.settings.modelsNode");
  const plugins = useNodePlugins(targetNodeId);
  const [query, setQuery] = useState("");
  const list = (plugins.data ?? []).filter((p) => p.all_models.length > 0);
  const updatedAt = activeNode?.plugins_updated_at;
  return (
    <>
      <p className="settings-lead">
        新建 Chat、Work 和切换模型时，只列这里打开的模型；agent 找帮手、主导 agent 招人也只在这里面选。
      </p>
      {nodeList.length > 1 && (
        <div className="setting-card device-picker-card" style={{ marginBottom: 12 }}>
          <div className="device-picker-head">
            <div className="setting-label">按设备查看可用模型</div>
            <div className="setting-hint">
              当前查看「{activeName}」
              {activeRole ? `（${activeRole}）` : ""}
              {isRemote ? (isOnline ? " · 在线" : ` · 离线快照${updatedAt ? ` · ${ago(updatedAt)}` : ""}`) : ""}
              ；开关策略对所有设备生效，仅增量改动本次勾选的模型。
            </div>
          </div>
          <div className="device-tabs" role="tablist" aria-label="选择设备查看可用模型">
            {nodeList.map((n) => {
              const val = nodeApiParam(n);
              const selected = val === targetNodeId;
              const self = isThisMachineNode(n, connection);
              const role = nodeRoleBadge(n, connection);
              const name = nodeDisplayName(n, connection);
              const installedCount = (n.plugins ?? []).filter((p) => p.installed).length;
              return (
                <button
                  key={val || "local"}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`device-tab ${selected ? "active" : ""} ${!n.online ? "offline" : ""}`}
                  onClick={() => setTargetNodeId(val)}
                >
                  <OsIcon os={normalizeNodeOs(n.os)} size={14} />
                  <span className="device-tab-name">{name}</span>
                  {role && <span className={`chip small ${self ? "accent" : ""}`}>{role}</span>}
                  <span className="device-tab-meta">
                    {n.online ? `${installedCount} CLI` : "离线"}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      <label className="settings-search">
        <Icon name="search" size={14} />
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索模型" aria-label="搜索模型" />
      </label>
      {plugins.error && <ErrorBox error={plugins.error} />}
      {list.map((p) => (
        <VendorModels
          key={`${targetNodeId || "local"}:${p.name}`}
          plugin={p}
          nodeId={targetNodeId || undefined}
          query={query.trim().toLowerCase()}
          onSaved={plugins.reload}
        />
      ))}
      {plugins.data && !list.length && (
        <div className="muted">
          {isThisMachine
            ? "本机还没有检测到可用的 CLI 模型：请先在「设置 → 智能体」安装 CLI，并在「订阅与额度」登录账号。"
            : isRemote
              ? `设备「${activeName}」还没有上报可用模型：请确认该机器已安装 CLI 并登录账号，或切换到其他设备。`
              : nodeList.length > 1
                ? `中心机器（${activeName}）上没有安装可用的 CLI；请上方切换到已安装 CLI 的设备（例如本机）。`
                : "还没有可用的模型：先在「订阅与额度」里登录一个账号。"}
        </div>
      )}
    </>
  );
}

/** Above this many models a vendor's list is grouped by family. */
const GROUP_FROM = 12;
/** Above this many, families with nothing on start folded. */
const FOLD_FROM = 20;

/** One line of the list: a model, or (Cursor) every variant of one base model. */
type ModelRows = { key: string; label: string; id: string; models: string[] };

function VendorModels({
  plugin,
  nodeId,
  query,
  onSaved,
}: {
  plugin: PluginInfo;
  nodeId?: string;
  query: string;
  onSaved: () => void;
}) {
  const [saved, setSaved] = useState<PluginInfo>();
  const [error, setError] = useState<string>();
  // Families the user opened or folded by hand; the rest follow the default.
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  const p = saved && saved.name === plugin.name ? saved : plugin;
  const all = p.all_models;
  const on = new Set(p.models);
  const allOn = !p.shown;
  // Variant-reasoning plugins offer every mode of a model as its own ID; list them as one line
  // per base model, turned on and off together (the hub still needs the exact variant IDs).
  const cursor = usesVariantReasoning(p);
  const rows: ModelRows[] = cursor
    ? cursorFamilies(all).map((f) => ({ key: f.base, label: prettyModel(f.base), id: f.base, models: f.variants }))
    : all.map((m) => ({ key: m, label: prettyModel(m), id: m, models: [m] }));
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const matches = (m: string) => !query || m.toLowerCase().includes(query) || prettyModel(m).toLowerCase().includes(query);
  // A Cursor line matches through its base or any variant; the others through themselves.
  const matchesRow = (r: ModelRows) => matches(r.key) || r.models.some(matches);
  const checked = (r: ModelRows) => r.models.every((m) => on.has(m));
  const shown = rows.filter(matchesRow);
  const onRows = rows.filter(checked);

  async function savePatch(req: { enable?: string[]; disable?: string[]; reset?: boolean }) {
    setError(undefined);
    if (!req.reset) {
      const next = new Set(on);
      for (const m of req.enable ?? []) next.add(m);
      for (const m of req.disable ?? []) next.delete(m);
      if (all.length > 0 && !all.some((m) => next.has(m))) {
        setError("至少要留一个模型。");
        return;
      }
    }
    try {
      setSaved(await api.setPluginModels(p.name, { ...req, node: nodeId }));
      onSaved();
    } catch (err) {
      setError(errorText(err));
    }
  }

  const toggle = (r: ModelRows) =>
    void savePatch(checked(r) ? { disable: r.models } : { enable: r.models });

  if (query && !shown.length) return null;

  const offAmongShown = shown.filter((r) => !checked(r)).length;
  const onlyShown = shown.length === onRows.length && shown.every(checked);
  const families = (rows.length > GROUP_FROM ? groupModels(rows.map((r) => r.key)) : []).map((f) => ({ ...f, rows: f.models.map((k) => byKey.get(k)!) }));
  const grouped = families.length > 1;
  const row = (r: ModelRows) => (
    <ModelRow key={r.key} label={r.label} model={r.id} checked={checked(r)} last={checked(r) && onRows.length === 1} isDefault={r.models.includes(p.models[0])} onToggle={() => toggle(r)} />
  );

  return (
    <section className="settings-section">
      <div className="settings-head">
        <VendorMark plugin={p} size={16} />
        <h2>{vendorLabel(p.name, p)}</h2>
        <span className="chip">{cursor ? `${onRows.length} / ${rows.length}` : `${on.size} / ${all.length}`}</span>
        <span className="spacer" />
        {query ? (
          <>
            {offAmongShown > 0 && (
              <button
                className="ghost small"
                onClick={() => void savePatch({ enable: shown.flatMap((r) => r.models) })}
                title="把搜到的模型都打开，其余不动"
              >
                打开这 {shown.length} 个
              </button>
            )}
            {!onlyShown && (
              <button
                className="ghost small"
                onClick={() => {
                  const keep = new Set(shown.flatMap((r) => r.models));
                  void savePatch({
                    enable: [...keep],
                    disable: all.filter((m) => !keep.has(m)),
                  });
                }}
                title="只留搜到的模型，其余全部关闭"
              >
                只留这 {shown.length} 个
              </button>
            )}
          </>
        ) : (
          <>
            {!allOn && (
              <button className="ghost small" onClick={() => void savePatch({ reset: true })}>
                全部打开
              </button>
            )}
            {(cursor ? onRows.length > 1 : on.size > 1) && (
              <button
                className="ghost small"
                onClick={() => {
                  const keep = new Set(cursor ? rows[0].models : [p.models[0] ?? all[0]].filter(Boolean));
                  void savePatch({
                    enable: [...keep],
                    disable: all.filter((m) => !keep.has(m)),
                  });
                }}
                title="只留第一个，再逐个打开想要的"
              >
                只留第一个
              </button>
            )}
          </>
        )}
      </div>
      {p.models_pinned && <div className="setting-hint">这个服务的模型列表写在 config.toml 的 [plugins.{p.name}] models 里，这里只能在其中挑选。</div>}
      <ErrorBox error={error} />
      {grouped ? (
        <div className="setting-card model-families">
          {families.map((f) => {
            const visible = f.rows.filter(matchesRow);
            if (!visible.length) return null;
            const count = f.rows.filter(checked).length;
            const full = count === f.rows.length;
            const folded = query ? false : (folds[f.key] ?? (rows.length > FOLD_FROM && count === 0));
            const flip = () => setFolds((s) => ({ ...s, [f.key]: !folded }));
            return (
              <div key={f.key} className="model-family">
                <div className="model-family-head">
                  <button className="model-family-name" aria-expanded={!folded} onClick={flip} disabled={!!query}>
                    <Icon name={folded ? "chevronRight" : "chevron"} size={14} />
                    <FamilyMark familyKey={f.key} size={14} />
                    <span className="setting-label">{f.label}</span>
                    <span className={`chip small ${count ? "" : "muted"}`}>
                      {count} / {f.rows.length}
                    </span>
                  </button>
                  <button
                    role="switch"
                    aria-checked={full ? true : count ? "mixed" : false}
                    aria-label={`${full ? "关闭" : "打开"} ${f.label} 全部 ${f.rows.length} 个模型`}
                    className={`toggle ${full ? "on" : count ? "mixed" : ""}`}
                    title={full ? "整组关闭" : "整组打开"}
                    onClick={() => {
                      const models = f.rows.flatMap((r) => r.models);
                      void savePatch(full ? { disable: models } : { enable: models });
                    }}
                  >
                    <span />
                  </button>
                </div>
                {!folded && <div className="model-grid">{visible.map(row)}</div>}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="setting-card model-grid">{shown.map(row)}</div>
      )}
    </section>
  );
}

function ModelRow({ label, model, checked, last, isDefault, onToggle }: { label: string; model: string; checked: boolean; last: boolean; isDefault: boolean; onToggle: () => void }) {
  return (
    <div className="setting-line">
      <div className="model-name">
        <div className="setting-label">
          {label}
          {isDefault && <span className="chip small">默认</span>}
        </div>
        <div className="setting-hint mono">{model}</div>
      </div>
      <button
        role="switch"
        aria-checked={checked}
        aria-label={`${checked ? "关闭" : "打开"} ${model}`}
        className={`toggle ${checked ? "on" : ""}`}
        disabled={last}
        title={last ? "至少留一个" : undefined}
        onClick={onToggle}
      >
        <span />
      </button>
    </div>
  );
}
