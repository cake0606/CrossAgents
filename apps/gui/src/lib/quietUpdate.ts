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
export function startUiUpdates(invoke: Invoke, busy: () => boolean, tabs: () => BrowserTabs) {
  if (__BUILD__.dev) return;
  let activity = Date.now();
  const touch = () => { activity = Date.now(); };
  for (const event of ["keydown","pointerdown","wheel","input","focus","hashchange","compositionstart","drop"]) {
    window.addEventListener(event, touch, { capture: true, passive: true });
  }
  function safe() {
    // Reading is activity too. A focused window never refreshes under the user.
    if (!maySwap(Date.now() - activity, document.hasFocus(), busy())) return false;
    if (document.querySelector('.web-pane,[role=dialog],dialog[open],.held-files,.xterm,[contenteditable=true],[data-ui-busy=true],.browser-host.active')) return false;
    return ![...document.querySelectorAll("input,textarea")].some(el =>
      el instanceof HTMLTextAreaElement ? !!el.value :
      el instanceof HTMLInputElement && (el.type === "file" ? !!el.files?.length :
        ["checkbox","radio"].includes(el.type) ? el.checked !== el.defaultChecked : el.value !== el.defaultValue));
  }
  let next = Date.now() + 15_000;
  let pending = 0;
  async function tick() {
    try {
      if (Date.now() >= next) {
        next = Date.now() + POLL_MS;
        pending = await invoke<number>("ui_check", {}) || pending;
      }
      if (pending && safe()) {
        const before = tabs();
        saveScroll(before);
        const id = pending;
        const changed = await invoke<string | null>("ui_apply", { id });
        pending = 0;
        if (changed !== null && safe() && JSON.stringify(before) === JSON.stringify(tabs())) {
          // A single new stylesheet with byte-identical scripts needs no React reload.
          const old = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]');
          if (changed && old) {
            const link = old.cloneNode() as HTMLLinkElement;
            link.href = "." + changed;
            link.onload = () => {
              old.remove();
              sessionStorage.removeItem(marker);
              void invoke("ui_ready", { id }).catch(console.warn);
            };
            link.onerror = () => location.reload();
            old.after(link);
            setTimeout(tick, POLL_MS);
            return;
          }
          location.reload();
          return;
        }
        sessionStorage.removeItem(marker);
        if (changed !== null) {
          await invoke("ui_cancel", {});
          pending = id;
        }
      }
    } catch (e) { console.warn("UI update postponed", e); }
    setTimeout(tick, pending ? 15_000 : Math.max(15_000,next-Date.now()));
  }
  setTimeout(tick, 16_000);
  // Only the rendered, matching bundle may commit a trial. Background tabs can throttle timers.
  const revision = Number(document.querySelector<HTMLMetaElement>('meta[name="ui-revision"]')?.content);
  if (revision) {
    const root = document.getElementById("root");
    const ready = () => {
      if (!root?.querySelector(".app, .window-mini")) return;
      observer.disconnect();
      void invoke("ui_ready", { id: revision }).then(() => sessionStorage.removeItem(marker)).catch(console.warn);
    };
    const observer = new MutationObserver(ready);
    if (root) observer.observe(root, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 25_000);
  }
}
