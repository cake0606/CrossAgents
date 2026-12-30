export const IDLE_MS = 90_000;
export const POLL_MS = 10 * 60_000;
export function maySwap(idle: number, focused: boolean, blocked: boolean) {
  return idle >= IDLE_MS && !focused && !blocked;
}

type Anchor = { id: string; offset: number };
const marker = "crossagents.ui.restore.v1";
export type TabState = { id: number; index: number; length: number };
export type BrowserTabs = Record<string, TabState>;
export function tabsSaved(tabs: BrowserTabs, raw: string | null) {
  if (!Object.keys(tabs).length) return true;
  if (!raw) return false;
  try {
    const layout = JSON.parse(raw);
    const saved = new Set([...layout.right.tabs, ...layout.bottom.tabs]);
    return Object.keys(tabs).every(tab => saved.has(tab) && !!layout.web[tab]);
  } catch { return false; }
}
type Snapshot = { tabs: BrowserTabs; route: string; time: number; anchors: Record<string, Anchor> };
function readSnapshot(): Snapshot | undefined {
  try {
    const raw = sessionStorage.getItem(marker);
    if (!raw) return;
    // Keep the handoff through a failed trial, until the rendered page commits.
    const saved = JSON.parse(raw) as Snapshot;
    if (saved.route === location.hash && Date.now() - saved.time < 120_000) {
      if (!document.querySelector('meta[name="ui-revision"]')) sessionStorage.removeItem(marker);
      return saved;
    }
    sessionStorage.removeItem(marker);
  } catch { /* storage unavailable */ }
}
const restored = typeof window === "undefined" ? undefined : readSnapshot();
export function savedAnchor(agent: string) {
  return restored?.route === location.hash ? restored?.anchors[agent] : undefined;
}
export function clearAnchor(agent: string) {
  if (restored) delete restored.anchors[agent];
}
export const restoredTabs = restored?.tabs ?? {};
function saveScroll(tabs: BrowserTabs) {
  const anchors: Record<string, Anchor> = {};
  for (const el of document.querySelectorAll<HTMLElement>(".convo[data-agent]")) {
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) continue;
    const top = el.getBoundingClientRect().top;
    const turn = [...el.querySelectorAll<HTMLElement>("[data-turn]")].find(t => t.getBoundingClientRect().bottom > top);
    if (turn) anchors[el.dataset.agent!] = { id: turn.dataset.turn!, offset: turn.getBoundingClientRect().top - top };
  }
  sessionStorage.setItem(marker, JSON.stringify({ tabs, route: location.hash, time: Date.now(), anchors }));
}

type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;
type Pending = { id: number; applying?: boolean; message?: string };

export function startUiUpdates(invoke: Invoke, busy: () => boolean, tabs: () => BrowserTabs) {
  if (__BUILD__.dev) return;
  let pending: Pending | undefined;
  const listeners = new Set<() => void>();
  function publish(update?: Pending) {
    pending = update;
    listeners.forEach(listener => listener());
  }
  let activity = Date.now();
  const touch = () => { activity = Date.now(); };
  for (const event of ["keydown","pointerdown","wheel","input","focus","hashchange","compositionstart","drop"]) {
    window.addEventListener(event, touch, { capture: true, passive: true });
  }
  function blocked(manual: boolean) {
    // An explicit click bypasses only the inactivity and window focus requirements.
    if (!manual && !maySwap(Date.now() - activity, document.hasFocus(), busy())) return "请等窗口空闲后再试。";
    if (document.querySelector(".web-pane,.browser-host.active")) return "请先收起浏览器，再应用更新。";
    if ((manual && busy()) || document.querySelector(".xterm")) return "终端或浏览器仍在使用中，空闲后会自动更新。";
    if (document.querySelector("[role=dialog],dialog[open],[data-ui-busy=true]")) return "请先完成当前操作，再应用更新。";
    if (document.querySelector(".held-files,[contenteditable=true]") || [...document.querySelectorAll("input,textarea")].some(el =>
      el instanceof HTMLTextAreaElement ? !!el.value :
      el instanceof HTMLInputElement && (el.type === "file" ? !!el.files?.length :
        ["checkbox","radio"].includes(el.type) ? el.checked !== el.defaultChecked : el.value !== el.defaultValue))) {
      return "请先保存输入的内容和附件，再应用更新。";
    }
  }
  let next = Date.now() + 15_000;
  async function apply(id: number, manual: boolean) {
    if (pending?.id !== id || pending.applying) return;
    try {
      const reason = blocked(manual);
      if (reason) {
        if (manual) publish({ id, message: reason });
        return;
      }
      publish({ id, applying: true });
      const before = tabs();
      const lastActivity = activity;
      saveScroll(before);
      const changed = await invoke<string | null>("ui_apply", { id });
      if (changed === null) {
        sessionStorage.removeItem(marker);
        publish();
        return;
      }
      if (lastActivity !== activity || blocked(manual) || JSON.stringify(before) !== JSON.stringify(tabs())) {
        sessionStorage.removeItem(marker);
        await invoke("ui_cancel", {});
        publish({ id, message: manual ? "窗口状态已变化，请稍后重试。" : undefined });
        return;
      }
      // A single new stylesheet with byte-identical scripts needs no React reload.
      const old = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]');
      if (changed && old) {
        const link = old.cloneNode() as HTMLLinkElement;
        link.href = "." + changed;
        link.onload = () => {
          old.remove();
          sessionStorage.removeItem(marker);
          const meta = document.querySelector<HTMLMetaElement>('meta[name="ui-revision"]');
          if (meta) meta.content = String(id);
          void invoke("ui_ready", { id }).then(() => publish()).catch(console.warn);
        };
        link.onerror = () => location.reload();
        old.after(link);
      } else {
        location.reload();
      }
    } catch (error) {
      publish({ id, message: manual ? "无法应用界面更新，请稍后重试。" : undefined });
      console.warn("UI update postponed", error);
    }
  }
  // Manual checks and the idle timer share one download and one retry timer.
  let checking: Promise<void> | undefined;
  function check() {
    if (!checking && !pending?.applying) {
      next = Date.now() + POLL_MS;
      checking = invoke<number>("ui_check", {}).then(id => {
        if (id && !pending?.applying && id !== pending?.id) publish({ id });
      }).finally(() => { checking = undefined; });
    }
    return checking;
  }
  let timer = setTimeout(tick, 16_000);
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(tick, pending ? 15_000 : Math.max(15_000, next - Date.now()));
  }
  async function tick() {
    try {
      if (Date.now() >= next) await check();
      if (pending) await apply(pending.id, false);
    } catch (e) { console.warn("UI update postponed", e); }
    schedule();
  }
  // Only the rendered, matching bundle may commit a trial. Background tabs can throttle timers.
  const revision = Number(document.querySelector<HTMLMetaElement>('meta[name="ui-revision"]')?.content);
  if (revision) {
    const root = document.getElementById("root");
    const ready = () => {
      if (!root?.querySelector(".app, .window-mini, .window-classic")) return;
      observer.disconnect();
      void invoke("ui_ready", { id: revision }).then(() => sessionStorage.removeItem(marker)).catch(console.warn);
    };
    const observer = new MutationObserver(ready);
    if (root) observer.observe(root, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 25_000);
  }
  return {
    get: () => pending,
    async check() {
      await check();
      if (pending) schedule();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    apply: (id: number) => apply(id, true),
  };
}
