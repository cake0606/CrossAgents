// Machine → project → session navigation. Domain grouping and human work live in pure views.
import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent as ReactDragEvent, type FocusEvent as ReactFocusEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { Agent } from "@bindings/Agent";
import type { HubInfo } from "@bindings/HubInfo";
import type { RemoteNodeInfo } from "@bindings/RemoteNodeInfo";
import type { Run } from "@bindings/Run";
import type { RunDetail } from "@bindings/RunDetail";
import type { SessionSearchHit } from "@bindings/SessionSearchHit";
import type { Work } from "@bindings/Work";
import type { WorkDetail } from "@bindings/WorkDetail";
import { Archive, Crosshair, Ellipsis, Eye, EyeOff } from "lucide-react";
import { deliveryOf, lastError, markAllSeen, useActivity, useDelivery, useUnread } from "./activity";
import { agentHasRunningJobs, useAgentRunningJobs, useRunningJobs } from "./jobs";
import { api, errorText } from "./api";
import { archiveAgent, archiveWork, useAgents, useWorks } from "./archive";
import type { DevHub } from "./bridge";
import { buildTag } from "./lib/build";
import { footerIdentity } from "./lib/devices";
import { sessionNumber } from "./lib/agentName";
import { requestRestart, useUiUpdate, useUpdateState } from "./lib/updates";
import { Avatar, BrandMark, Icon, ModelMark, VendorMark, ago, displayName, isAgent, relationText, sessionHref } from "./components";
import { useConnectionStatus, onHubEvent, useHubData } from "./hub";
import { ChatAvatar } from "./ChatAvatar";
import { useChatProfile } from "./lib/chatProfile";
import { vendorLabel } from "./lib/models";
import { RunModeMark, RunModeTag, leadsInPlace, modeWords } from "./runmode";
import { runState } from "./lib/taskState";
import { RowElapsed, usePulseSeeds, useRowLive } from "./liveTurn";
import { t } from "./lib/i18n";
import { sessionWork } from "./lib/projectView";
import { stepLine } from "./lib/workGroups";
import { WorkDetails } from "./lib/workDetails";
import { SessionPeek, TaskSegments, type PeekFacts } from "./SessionPeek";
import { CENTRE_MACHINE, agentMachine, buildMachineGroups, machineFoldKey, partitionHiddenProjects, projectFoldKey, reorderIds, searchMachineGroups, type SidebarMachine, capped, groupClosed, shortSince, summaryText, type SidebarGroup, type SidebarMember } from "./lib/sidebarTree";
import { runBatchArchive, selectSafeIdleArchiveTargets, undoBatchArchive } from "./lib/projectArchive";
import { agentMachineKey, cleanAccountLabel, groupAccountsByDevice, isThisMachineNode, normalizeNodeOs, selectNode, sortNodesDeviceFirst, useNodes } from "./nodes";
import { todoItems, todoProject, visibleTodos, type TodoItem } from "./lib/todos";
import { useUnsortedIssues } from "./lessons/unsorted";
import { useUnboundProjects } from "./lessons/projects";
import { FEATURE_LABELS, hiddenByHub, missingText, useFeatureSupport, useHubFeatures } from "./lib/features";
import { revealQuestion, useQuestions } from "./questions";
import { startNew } from "./menubar";
import { level, resetText, tightest } from "./lib/quota";
import { openBeside, usePanes } from "./panes";
import { useExtensions } from "./extensions/defaults";
import { useQuota } from "./views/Quota";
import { markWords } from "./lib/connection";
import { useConnectionState } from "./lib/useConnection";
import { OsIcon } from "./osIcon";
import "./sidebar.css";
import { CHATS, homeOf, selectWorkspace, useWorkspaces, wsHref, wsKey } from "./workspace";
import { encodeSessionDrag } from "./sessionRef";
import { openCommandPalette } from "./CommandPalette";
import { addManyToFocus, reorderFocus, toggleFocusMode, toggleInFocus, useFocus } from "./focus";

const Confirmed = createContext(true);
const Needs = createContext<readonly TodoItem[]>([]);
const Runs = createContext<readonly RunDetail[]>([]);
/** Persisted per-group session drag-and-drop order. */
const SESSION_ORDER_KEY = "crossagents.sessionOrder";
const sessionOrderListeners = new Set<() => void>();
let sessionOrderRaw: string | null | undefined;
let sessionOrderCache: Record<string, string[]> = {};
function readSessionOrder(): Record<string, string[]> {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(SESSION_ORDER_KEY);
  } catch {
    raw = null;
  }
  if (raw === sessionOrderRaw) return sessionOrderCache;
  sessionOrderRaw = raw;
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    sessionOrderCache = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string[]>) : {};
  } catch {
    sessionOrderCache = {};
  }
  return sessionOrderCache;
}
function saveSessionOrder(group: string, ids: string[]) {
  const next = { ...readSessionOrder(), [group]: ids };
  const raw = JSON.stringify(next);
  try {
    localStorage.setItem(SESSION_ORDER_KEY, raw);
  } catch {
    // Ignore storage failures.
  }
  sessionOrderRaw = raw;
  sessionOrderCache = next;
  for (const fn of sessionOrderListeners) fn();
}
function useSessionOrder(): Record<string, string[]> {
  return useSyncExternalStore(
    (cb) => {
      sessionOrderListeners.add(cb);
      return () => sessionOrderListeners.delete(cb);
    },
    readSessionOrder,
    readSessionOrder,
  );
}
let draggingSession: { group: string; id: string } | null = null;
/** How long a row stays lit after its turn ends. */
const DONE_FLASH = 1800;
/** An entry the hub refused (403): still readable, so its reason shows, but not clickable. */
const REFUSED: CSSProperties = { opacity: 0.5, cursor: "default" };
/** A pointer passing through the list shows no card. */
const PEEK_DELAY = 350;
const CRAWL_DELAY = 200;
const CRAWL_PX_PER_MS = 0.04;
/** Clipped by less than this, moving reads as jitter, not as showing more. */
const CRAWL_MIN_PX = 8;
/** Minimalist 44px collapsed icon rail: expand, new, search, focus, live/waiting session avatars, tools popover, settings. */
export function SidebarRail({ route, onExpand }: { route: string[]; onExpand: () => void }) {
  const agents = useAgents();
  const questions = useQuestions();
  const unread = useUnread();
  const runningJobs = useRunningJobs();
  const focus = useFocus();
  const [toolsOpen, setToolsOpen] = useState(false);
  const inToolRoute = ["usage", "expertise", "git", "lessons", "extensions", "ext"].includes(route[0] ?? "");
  const waitingIds = new Set((questions.data?.items ?? []).filter((q) => q.status === "open").map((q) => q.from));

  const activePool = (agents.data ?? []).filter((a) => !a.archived_at);
  const focusRank = new Map(focus.ids.map((id, i) => [id, i]));
  const liveAgents = activePool
    .map((a) => {
      const state = deliveryOf(a.id)?.state;
      const running = (state ? state !== "idle" : a.status === "running") || runningJobs.some((j) => j.agent_id === a.id);
      const waiting = waitingIds.has(a.id);
      const err = a.status === "error" || unread[a.id]?.kind === "error";
      const done = unread[a.id]?.kind === "done";
      const focusIdx = focusRank.get(a.id);
      const priority = err ? 4 : waiting ? 3 : running ? 2 : done ? 1 : 0;
      return { agent: a, running, waiting, err, done, priority, focusIdx };
    })
    .filter((x) => x.focusIdx !== undefined || x.priority > 0)
    .sort((a, b) => {
      const af = a.focusIdx !== undefined;
      const bf = b.focusIdx !== undefined;
      if (af !== bf) return af ? -1 : 1;
      if (af && bf) return a.focusIdx! - b.focusIdx!;
      return b.priority - a.priority;
    })
    .slice(0, 8);

  return (
    <nav className="sidebar-rail" aria-label="极简导航栏">
      <button type="button" className="rail-btn brand-btn" onClick={onExpand} title="展开侧栏 (Ctrl+B)" aria-label="展开侧栏">
        <BrandMark size={18} />
      </button>
      <a className={`rail-btn ${!route[0] ? "active" : ""}`} href="#/" onClick={() => selectWorkspace("")} title="新建会话 (Ctrl+N)" aria-label="新建会话">
        <Icon name="plus" size={16} />
      </a>
      <button
        type="button"
        className="rail-btn"
        title="全局命令面板 / 搜索会话 (Ctrl+K)"
        aria-label="全局命令面板"
        onClick={() => openCommandPalette()}
      >
        <Icon name="search" size={15} />
      </button>
      <button
        type="button"
        className={`rail-btn ${focus.active ? "active focus-on" : ""}`}
        title={focus.active ? "退出聚焦模式 (Alt+F)" : "进入聚焦模式 (Alt+F)"}
        aria-label="切换聚焦模式"
        aria-pressed={focus.active}
        onClick={() => toggleFocusMode()}
      >
        <Crosshair size={15} />
      </button>
      {liveAgents.length > 0 && <div className="rail-sep" />}
      <div className="rail-live">
        {liveAgents.map(({ agent, running, waiting, err, focusIdx }) => {
          const active = route[0] === "s" && isAgent(agent, route[1]);
          const dotClass = err ? "danger" : waiting ? "warn" : running ? "live" : "";
          const slotLabel = focusIdx !== undefined && focusIdx < 9 ? `[Alt+${focusIdx + 1}] ` : "";
          const hint = `${slotLabel}${sessionHeading(agent)} · ${err ? "出错" : waiting ? "等你处理" : running ? "运行中" : focusIdx !== undefined ? "置顶会话" : "有新回复"}`;
          return (
            <a key={agent.id} className={`rail-btn ${active ? "active" : ""} ${focusIdx !== undefined ? "rail-focused" : ""}`} href={sessionHref(agent)} title={hint} aria-label={hint}>
              <Avatar agent={agent} size={22} />
              {dotClass && <span className={`rail-dot ${dotClass}`} aria-hidden="true" />}
              {focusIdx !== undefined && focusIdx < 9 && <span className="rail-slot" aria-hidden="true">{focusIdx + 1}</span>}
            </a>
          );
        })}
      </div>
      <div className="rail-sep" />
      <button
        type="button"
        className={`rail-btn ${toolsOpen || inToolRoute ? "active" : ""}`}
        title="更多工具（用量、专长、Git、排障、扩展）"
        aria-label="更多工具"
        aria-expanded={toolsOpen}
        onClick={() => setToolsOpen((v) => !v)}
      >
        <Icon name="sliders" size={15} />
      </button>
      <a className={`rail-btn ${route[0] === "settings" ? "active" : ""}`} href="#/settings" title="设置" aria-label="设置">
        <Icon name="settings" size={16} />
      </a>
      {toolsOpen && (
        <>
          <div className="menu-scrim" onClick={() => setToolsOpen(false)} />
          <div className="context-menu rail-tools-pop" role="menu">
            <a className="menu-item" href="#/usage" onClick={() => setToolsOpen(false)}>
              <Icon name="chart" size={14} />
              <span className="menu-label">{t("nav.usage")}</span>
            </a>
            <a className="menu-item" href="#/expertise" onClick={() => setToolsOpen(false)}>
              <Icon name="brain" size={14} />
              <span className="menu-label">{t("nav.expertise")}</span>
            </a>
            <a className="menu-item" href="#/git" onClick={() => setToolsOpen(false)}>
              <Icon name="branch" size={14} />
              <span className="menu-label">Git</span>
            </a>
            <a className="menu-item" href="#/lessons" onClick={() => setToolsOpen(false)}>
              <Icon name="tasks" size={14} />
              <span className="menu-label">{t("nav.lessons")}</span>
            </a>
            <a className="menu-item" href="#/extensions" onClick={() => setToolsOpen(false)}>
              <Icon name="panel" size={14} />
              <span className="menu-label">扩展</span>
            </a>
          </div>
        </>
      )}
    </nav>
  );
}

/** How long a row's archive can be taken back from the sidebar. */
const UNDO_WINDOW = 8000;
const Archiving = createContext<{ archive: (agent: Agent) => void; pending: ReadonlySet<string> }>({ archive: () => {}, pending: new Set() });
function actionWord(item: TodoItem) {
  if (item.kind === "approval") return t("sidebar.approve");
  if (item.kind === "acceptance") return t("sidebar.accept");
  if (item.kind === "paused") return t("sidebar.paused");
  return t(item.action === "answer" ? "sidebar.answer" : item.action === "confirm" ? "sidebar.confirm" : "sidebar.view");
}

/**
 * Moves a row's clipped line to its end while the row is hovered, past the hover actions that sit
 * over its right side; the returned function puts it back in one step.
 */
function crawl(row: HTMLElement): () => void {
  const line = row.querySelector<HTMLElement>("[data-crawl]");
  if (!line || matchMedia("(prefers-reduced-motion: reduce)").matches) return () => {};
  const actions = row.querySelector(".row-actions");
  const covered = actions ? Math.max(0, line.getBoundingClientRect().right - actions.getBoundingClientRect().left) : 0;
  line.style.textOverflow = "clip";
  line.style.paddingRight = `${covered}px`;
  const range = line.scrollWidth - line.clientWidth;
  let frame = 0;
  if (range > CRAWL_MIN_PX) {
    const start = performance.now();
    const move = (now: number) => {
      line.scrollLeft = Math.min(range, (now - start) * CRAWL_PX_PER_MS);
      if (line.scrollLeft < range) frame = requestAnimationFrame(move);
    };
    frame = requestAnimationFrame(move);
  }
  return () => {
    cancelAnimationFrame(frame);
    line.scrollLeft = 0;
    line.style.textOverflow = "";
    line.style.paddingRight = "";
  };
}

type ArchiveNote = { agent: Agent; pending?: string; error?: string };

/** The row moves immediately. Only offer undo after the hub has finished cleanup. */
function useArchiveNote() {
  const [note, setNote] = useState<ArchiveNote | null>(null);
  const current = useRef<ArchiveNote | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => { clearTimeout(timer.current); current.current = null; }, []);
  const show = (next: ArchiveNote | null) => {
    clearTimeout(timer.current);
    current.current = next;
    setNote(next);
    if (next && !next.error && !next.pending) timer.current = setTimeout(() => show(null), UNDO_WINDOW);
  };
  const change = async (agent: Agent, archived: boolean) => {
    const name = displayName(agent);
    const request = { agent, pending: t(archived ? "sidebar.archiving" : "sidebar.restoring", { name }) };
    show(request);
    try {
      await archiveAgent(agent.id, archived);
      if (current.current === request) show(archived ? { agent } : null);
    } catch (err) {
      show({ agent, error: t(archived ? "sidebar.archiveFailed" : "sidebar.undoFailed", { name, reason: errorText(err) }) });
    }
  };
  return { note, archive: (agent: Agent) => void change(agent, true), undo: (agent: Agent) => void change(agent, false), close: () => show(null) };
}
const sessionKey = (a: Agent) => "s:" + a.id;
const sessionHeading = (agent: Agent, title = agent.topic?.trim() || t("session.untitled")) =>
  [sessionNumber(agent.name, agent.name_source), agent.model || vendorLabel(agent.plugin), title].filter(Boolean).join(" · ");
/** How many of a project's work groups show before 「更多」 reveals the rest. */
const WORKS_PER_PROJECT = 3;
/** The fold of the work groups no project claims. */
const OTHER_WORKS = "__other_works";
type WorkArchiveActions = {
  open: (work: Work, x: number, y: number) => void;
  restore: (work: Work) => void;
  unavailable?: string;
  pending: ReadonlySet<string>;
};
const WorkArchiving = createContext<WorkArchiveActions | null>(null);

/** Work details are shared by the sidebar: read on a row's fold, refreshed while it stays open. */
const workDetails = new WorkDetails();

function useWorkDetail(workId: string, open: boolean): WorkDetail | undefined {
  const [detail, setDetail] = useState(() => workDetails.get(workId));
  useEffect(() => {
    if (!open) return;
    // A row read before shows its rounds at once; expand asks again only if an event has made
    // them stale. One opened for the first time asks for them now.
    setDetail(workDetails.get(workId));
    void workDetails.expand(workId, api.getWork);
    const off = workDetails.subscribe(() => setDetail(workDetails.get(workId)));
    return () => {
      off();
      workDetails.collapse(workId);
    };
  }, [workId, open]);
  return detail;
}

/** A work group's project: the same path normalisation the sidebar already groups by. */
const workProject = (work: Work) => wsKey(work.repo);

/**
 * One work group: its title, the latest loaded round's state and mode; its rounds fold out
 * below. The rounds behind the fold are read on opening it, not for every row on the list.
 */
function WorkRow({ work, runs, lead, active, selected }: { work: Work; runs: Run[]; lead?: Agent; active: boolean; selected?: string }) {
  const [open, setOpen] = useState(false);
  const detail = useWorkDetail(work.id, open);
  const archive = useContext(WorkArchiving);
  const archived = !!work.archived_at;
  const busy = archive?.pending.has(work.id);
  // What the sidebar already has: the recent runs. A group with none of them loaded is just its
  // title — no state, no mode.
  const loaded = runs.slice().sort((a, b) => a.created_at.localeCompare(b.created_at));
  const current = loaded[loaded.length - 1];
  const state = current ? runState(current.status) : undefined;
  const dot: Dot = !state ? undefined : state.bucket === "active" ? "live" : state.bucket === "needs_you" ? "warn" : state.tone === "danger" ? "danger" : undefined;
  // Its rounds are read when the fold opens; until they arrive the fold shows nothing, so a
  // partial set of loaded rounds is never numbered as if it were all of them.
  const rounds = detail ? detail.runs.slice().sort((a, b) => a.created_at.localeCompare(b.created_at)) : [];
  const count = detail?.runs.length ?? loaded.length;
  const href = `#/work/${encodeURIComponent(work.id)}`;
  // Where it works is only worth a tag when it is the surprising case (原地); a worktree run is
  // the usual one, and its word stays in the tooltip so a narrow row keeps the title readable.
  const mode = current ? modeWords(current) : undefined;
  const label = current ? t("sidebar.workTitle", { title: work.title, n: count }) : work.title;
  const who = lead ? displayName(lead) : undefined;
  return (
    <div className="work-row-wrap">
      <div
        className={`nav-row work-row ${active ? "active" : ""}`}
        onContextMenu={archive && !archived ? (e) => {
          e.preventDefault();
          archive.open(work, e.clientX, e.clientY);
        } : undefined}
      >
        <button
          className="icon-btn work-fold"
          aria-expanded={open}
          aria-label={t(open ? "sidebar.collapseRounds" : "sidebar.expandRounds", { name: work.title })}
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? "chevron" : "chevronRight"} size={12} />
        </button>
        <a
          className="row-link"
          href={href}
          title={label + (who ? " · " + who : "") + (mode ? " · " + mode.label : "")}
          aria-current={active ? "page" : undefined}
        >
          {lead && (
            <span className="work-lead-face" aria-hidden="true">
              <Avatar agent={lead} size={16} />
            </span>
          )}
          <span className="row-main">
            <span className="row-label">{work.title}</span>
          </span>
          {current && leadsInPlace(current) && <RunModeTag run={current} compact className="row-mode" />}
          {count > 0 && <span className="work-round-badge">{t("sidebar.roundsCount", { n: count })}</span>}
        </a>
        {dot && <span className={`row-dot ${dot}`} aria-hidden="true" />}
        {archive && archived && (
          <button
            className="icon-btn work-restore"
            disabled={busy || !!archive.unavailable}
            onClick={() => archive.restore(work)}
            title={archive.unavailable ?? t("sidebar.restoreWork", { name: work.title })}
            aria-label={t("sidebar.restoreWork", { name: work.title })}
          >
            <Icon name="restore" size={13} />
          </button>
        )}
        {archive && !archived && (
          <span className="row-actions">
            <button
              className="icon-btn"
              disabled={busy}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                archive.open(work, rect.left, rect.bottom);
              }}
              title={t("sidebar.workActions", { name: work.title })}
              aria-label={t("sidebar.workActions", { name: work.title })}
              aria-haspopup="menu"
            >
              <Ellipsis size={14} aria-hidden="true" />
            </button>
          </span>
        )}
      </div>
      {open && (
        <ul className="work-round-list">
          {rounds.map((round, i) => {
            const state = runState(round.status);
            return (
              <li key={round.id}>
                <a
                  className={`work-round-link ${selected === round.id ? "active" : ""}`}
                  href={`${href}/${encodeURIComponent(round.id)}`}
                  title={round.title}
                  aria-current={selected === round.id ? "true" : undefined}
                >
                  <span className="work-round-line">
                    <span className="work-round-n">{t("sidebar.roundN", { n: i + 1 })}</span>
                    <span className={`work-round-state ${state.tone}`}>{state.word}</span>
                  </span>
                  <span className="work-round-title">{round.title}</span>
                </a>
              </li>
            );
          })}
          {!rounds.length && detail && <li className="muted small work-round-empty">{t("sidebar.noRounds")}</li>}
        </ul>
      )}
    </div>
  );
}

/** A project's work groups, newest first: its three newest, and 「更多」 for the rest. */
function WorkList({ works, runs, agents, route, headed = true }: { works: Work[]; runs: RunDetail[]; agents: Agent[]; route: string[]; headed?: boolean }) {
  const [all, setAll] = useState(false);
  if (!works.length) return null;
  const shown = all ? works : works.slice(0, WORKS_PER_PROJECT);
  const hidden = works.length - WORKS_PER_PROJECT;
  return (
    <div className="project-works">
      {headed && (
        <div className="project-works-head">
          <span className="project-works-label">{t("sidebar.works")}</span>
          <span className="project-works-count">{works.length}</span>
        </div>
      )}
      {shown.map((work) => (
        <WorkRow
          key={work.id}
          work={work}
          lead={agents.find((a) => a.id === work.lead)}
          // What the sidebar has already loaded for this group; a row opens its own fold for the rest.
          runs={runs.filter((d) => d.run.work_id === work.id).map((d) => d.run)}
          active={route[0] === "work" && route[1] === work.id}
          selected={route[0] === "work" && route[1] === work.id ? route[2] : undefined}
        />
      ))}
      {/* One toggle, in place: it keeps keyboard focus where it was (see Capped). */}
      {hidden > 0 && (
        <button className="more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t("common.less") : t("sidebar.moreWorks", { n: hidden })}
        </button>
      )}
    </div>
  );
}

/** The work groups no project claims — folded at the end, so they are never dropped. */
function OtherWorks({ works, runs, agents, route }: { works: Work[]; runs: RunDetail[]; agents: Agent[]; route: string[] }) {
  const collapsed = useCollapsed();
  const closed = collapsed.has(OTHER_WORKS);
  if (!works.length) return null;
  return (
    <section className="group other-works">
      <div className="group-head">
        <button
          className="group-name"
          aria-expanded={!closed}
          aria-label={t(closed ? "sidebar.expandOther" : "sidebar.collapseOther")}
          onClick={() => toggleCollapsed(OTHER_WORKS)}
        >
          <Icon name={closed ? "chevronRight" : "chevron"} size={13} />
          {t("sidebar.other")}
        </button>
      </div>
      {!closed && <WorkList works={works} runs={runs} agents={agents} route={route} headed={false} />}
    </section>
  );
}

function ArchivedWorks({ works, runs, agents, route }: { works: Work[]; runs: RunDetail[]; agents: Agent[]; route: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="group archived-group">
      <div className="group-head">
        <button className="group-name" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Icon name="archive" size={12} />
          {t("sidebar.archivedWorks", { n: works.length })}
          <Icon name={open ? "chevron" : "chevronRight"} size={13} />
        </button>
      </div>
      {open && <WorkList works={works} runs={runs} agents={agents} route={route} headed={false} />}
    </section>
  );
}

export function Sidebar({ route }: { route: string[] }) {
  const { list, tree, agents, loaded } = useWorkspaces();
  const nodes = useNodes();
  const questions = useQuestions();
  const runPins = usePinned();
  const focus = useFocus();
  const focusIdSet = useMemo(() => new Set(focus.ids), [focus.ids]);
  const pinned = useMemo(
    () => new Set([...runPins, ...focus.ids.map((id) => "s:" + id)]),
    [runPins, focus.ids],
  );
  const order = projectOrder.use();
  const unread = useUnread();
  // What this hub has, and what it refused (docs/TODO.md §二): entries it did not list are
  // hidden, and one whose request came back 403 stays, greyed, with the hub's message.
  const git = useFeatureSupport("git");
  const lessons = useFeatureSupport("lessons");
  const work = useFeatureSupport("work");
  const [query, setQuery] = useState("");
  const [contentHits, setContentHits] = useState<SessionSearchHit[]>([]);
  const [contentSearching, setContentSearching] = useState(false);
  const { beside } = usePanes();
  const everyone = agents.data ?? [];
  usePulseSeeds(everyone);
  const archiving = useArchiveNote();
  const runs = tree.data ?? [];
  const works = useWorks(work.show && !work.disabled);
  const allWorks = works.data ?? [];
  const workList = allWorks.filter((w) => !w.archived_at);
  const archivedWorks = allWorks.filter((w) => w.archived_at)
    .sort((a, b) => (b.archived_at ?? "").localeCompare(a.archived_at ?? ""));
  const workArchive = useFeatureSupport("work_archive");
  const searching = !!query.trim();

  // Cross-session full-text search across past messages & topics (debounced).
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setContentHits([]);
      setContentSearching(false);
      return;
    }
    let live = true;
    setContentSearching(true);
    const timer = window.setTimeout(() => {
      void api.searchSessions(q, { archived: true, limit: 15 }).then(
        (res) => {
          if (!live) return;
          setContentHits(res.hits);
          setContentSearching(false);
        },
        () => {
          if (!live) return;
          setContentHits([]);
          setContentSearching(false);
        },
      );
    }, 220);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query]);
  // A run or work event can change a round a row shows: mark what was read stale, and reread the
  // details whose rounds are open — only those. The list itself is refreshed by `useWorks`.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onHubEvent((e) => {
      if (!e.type.startsWith("run.") && !e.type.startsWith("work.")) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        workDetails.invalidate();
        void workDetails.refresh(api.getWork);
      }, 250);
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, []);
  const todos = todoItems({
    items: questions.data?.items ?? [],
    runs,
    now: Date.now(),
  });
  const unsortedIssues = useUnsortedIssues(runs.filter(({ run }) => runState(run.status).bucket !== "ended"));
  const unboundProjects = useUnboundProjects(runs);
  // Pages an extension registered (`ca.pages`): each is one row here, and only while it loaded.
  const extensionPages = [...useExtensions().pages.values()];
  const [onlyActive, setOnlyActive] = useState(false);
  const inToolRoute = ["usage", "expertise", "git", "lessons", "extensions", "ext"].includes(route[0] ?? "");
  const [toolsOpen, setToolsOpen] = useState(false);
  const showTools = toolsOpen || inToolRoute;
  const sessionOrder = useSessionOrder();
  const [ctxMenu, setCtxMenu] = useState<{ agent: Agent; x: number; y: number } | null>(null);
  const [workMenu, setWorkMenu] = useState<{ work: Work; x: number; y: number } | null>(null);
  const [projectMenu, setProjectMenu] = useState<{ group: SidebarGroup; machineKey: string; foldKey: string; x: number; y: number } | null>(null);
  const workPending = works.pending;
  const [renameTarget, setRenameTarget] = useState<{ agent: Agent; value: string } | null>(null);
  const [toast, setToast] = useState<{ message: string; undo?: () => void } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flashToast = (msg: string, undo?: () => void) => {
    clearTimeout(toastTimer.current);
    setToast({ message: msg, undo });
    toastTimer.current = setTimeout(() => setToast(null), undo ? UNDO_WINDOW : 3200);
  };
  useEffect(() => () => clearTimeout(toastTimer.current), []);
  useEffect(() => {
    if (!workMenu && !projectMenu && !ctxMenu) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setWorkMenu(null);
        setProjectMenu(null);
        setCtxMenu(null);
      }
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [workMenu, projectMenu, ctxMenu]);
  const hiddenProjectKeys = useHiddenProjects();
  const setWorkArchived = async (group: Work, archived: boolean) => {
    setWorkMenu(null);
    try {
      await archiveWork(group.id, archived);
      flashToast(t(archived ? "sidebar.workArchived" : "sidebar.workRestored", { name: group.title }));
    } catch (err) {
      flashToast(t(archived ? "sidebar.archiveFailed" : "sidebar.undoFailed", { name: group.title, reason: errorText(err) }));
    }
  };
  const workArchiveActions: WorkArchiveActions | null = workArchive.show ? {
    open: (group, x, y) => {
      if (workPending.has(group.id)) return;
      setCtxMenu(null);
      setWorkMenu({ work: group, x: Math.max(4, Math.min(x, window.innerWidth - 200)), y: Math.max(4, Math.min(y, window.innerHeight - 52)) });
    },
    restore: (group) => void setWorkArchived(group, false),
    unavailable: workArchive.reason,
    pending: workPending,
  } : null;
  const copyResume = async (agent: Agent) => {
    try {
      const res = await api.resumeCommand(agent.id);
      if (res.command) {
        await navigator.clipboard.writeText(res.command);
        flashToast(`已复制 ${displayName(agent)} 的终端恢复命令`);
      } else {
        flashToast(res.unavailable ?? "这个会话暂时没有终端恢复命令");
      }
    } catch (err) {
      flashToast(errorText(err));
    }
  };
  const submitRename = async () => {
    if (!renameTarget) return;
    const { agent, value } = renameTarget;
    setRenameTarget(null);
    try {
      await api.setTopic(agent.id, value.trim() || null);
      flashToast("已更新会话标题");
    } catch (err) {
      flashToast(errorText(err));
    }
  };
  const batchArchiveIdle = async (cwd: string, machineKey?: string) => {
    const key = wsKey(cwd);
    const inProject = everyone.filter(
      (a) =>
        !a.archived_at &&
        wsKey(homeOf(a)) === key &&
        (!machineKey || agentMachine(a) === machineKey),
    );
    const isProtected = (a: Agent) => {
      const delivery = deliveryOf(a.id);
      return (
        isSession(a) ||
        (!!beside && isAgent(a, beside)) ||
        pinned.has(sessionKey(a)) ||
        a.status === "running" ||
        delivery?.state === "turn" ||
        delivery?.state === "starting" ||
        (delivery?.queued ?? 0) > 0
      );
    };
    const targets = selectSafeIdleArchiveTargets(everyone, inProject, isProtected);
    if (!targets.length) {
      flashToast("没有可归档的空闲会话");
      return;
    }
    const result = await runBatchArchive(
      everyone,
      targets.map((a) => a.id),
      [],
      (id, archived) => archiveAgent(id, archived, archived ? { onlyIfIdle: true } : undefined),
      archiveWork,
    );
    if (result.succeededAgentIds.length === 0) {
      flashToast(`归档空闲会话失败（${result.failedAgentIds.length} 个失败）`);
      return;
    }
    const failNote = result.failedAgentIds.length ? `，${result.failedAgentIds.length} 个失败` : "";
    flashToast(`已归档 ${result.succeededAgentIds.length} 个空闲会话${failNote}`, () => {
      setToast(null);
      void undoBatchArchive(
        result,
        archiveAgent,
        archiveWork,
      ).then(({ failedCount }) => {
        if (failedCount > 0) flashToast(`撤销部分失败（${failedCount} 项未恢复）`);
      });
    });
  };
  const hideProject = (foldKey: string, name: string) => {
    setProjectMenu(null);
    hiddenProjects.add(foldKey);
    flashToast(`已隐藏项目「${name}」（可在底部已隐藏项目恢复）`, () => {
      setToast(null);
      hiddenProjects.remove(foldKey);
    });
  };
  const archiveWholeProject = async (group: SidebarGroup, machineKey: string, foldKey: string) => {
    setProjectMenu(null);
    const isCentre = machineKey === CENTRE_MACHINE;
    // Moving the last row optimistically must not let a second click hide
    // the project while its previous archive can still fail.
    if (everyone.some(a => agents.pending.has(a.id) && agentMachine(a) === machineKey && wsKey(homeOf(a)) === group.key) ||
        (isCentre && allWorks.some(w => workPending.has(w.id) && workProject(w) === group.key))) {
      flashToast("项目中有会话或工作组正在处理，请稍后重试");
      return;
    }
    const targetAgents = everyone.filter(
      (a) => !a.archived_at && agentMachine(a) === machineKey && wsKey(homeOf(a)) === group.key,
    );
    const targetWorks =
      isCentre && workArchive.show && !workArchive.disabled
        ? workList.filter((w) => workProject(w) === group.key)
        : [];
    const totalTargets = targetAgents.length + targetWorks.length;
    const result = await runBatchArchive(
      everyone,
      targetAgents.map((a) => a.id),
      targetWorks.map((w) => w.id),
      archiveAgent,
      archiveWork,
    );
    const totalFailed = result.failedAgentIds.length + result.failedWorkIds.length;
    const totalSucceeded = result.succeededAgentIds.length + result.succeededWorkIds.length;
    if (totalTargets > 0 && totalSucceeded === 0) {
      flashToast(`归档项目「${group.name}」失败（${totalFailed} 项失败，未隐藏项目）`);
      return;
    }
    const didHide = totalFailed === 0;
    if (didHide) hiddenProjects.add(foldKey);
    const parts = [
      result.succeededAgentIds.length ? `${result.succeededAgentIds.length} 个会话` : "",
      result.succeededWorkIds.length ? `${result.succeededWorkIds.length} 个工作组` : "",
    ].filter(Boolean);
    const detail = parts.length
      ? `（${parts.join("，")}${totalFailed ? `，${totalFailed} 项失败` : ""}）`
      : totalFailed
        ? `（${totalFailed} 项失败）`
        : "（无待归档会话）";
    const headline = didHide
      ? `已归档并隐藏项目「${group.name}」${detail}`
      : `项目「${group.name}」部分归档${detail}，未隐藏项目`;
    flashToast(headline, () => {
      setToast(null);
      if (didHide) hiddenProjects.remove(foldKey);
      void undoBatchArchive(
        result,
        archiveAgent,
        archiveWork,
      ).then(({ failedCount }) => {
        if (failedCount > 0) flashToast(`撤销部分失败（${failedCount} 项未恢复）`);
      });
    });
  };
  const restoreHiddenProject = async (foldKey: string, machineKey: string, groupKey: string, name: string, withArchivedSessions: boolean) => {
    hiddenProjects.remove(foldKey);
    if (!withArchivedSessions) {
      flashToast(`已恢复显示项目「${name}」`);
      return;
    }
    const isCentre = machineKey === CENTRE_MACHINE;
    const archivedInProject = everyone.filter(
      (a) => !!a.archived_at && agentMachine(a) === machineKey && wsKey(homeOf(a)) === groupKey,
    );
    const archivedWorksInProject =
      isCentre && workArchive.show && !workArchive.disabled
        ? archivedWorks.filter((w) => workProject(w) === groupKey)
        : [];
    const [agentResults, workResults] = await Promise.all([
      Promise.allSettled(archivedInProject.map((a) => archiveAgent(a.id, false))),
      Promise.allSettled(archivedWorksInProject.map((w) => archiveWork(w.id, false))),
    ]);
    const restoredAgents = agentResults.filter((r) => r.status === "fulfilled").length;
    const restoredWorks = workResults.filter((r) => r.status === "fulfilled").length;
    const failed =
      agentResults.length - restoredAgents + (workResults.length - restoredWorks);
    const parts = [
      restoredAgents ? `${restoredAgents} 个会话` : "",
      restoredWorks ? `${restoredWorks} 个工作组` : "",
    ].filter(Boolean);
    const suffix = failed ? `（${failed} 项恢复失败）` : "";
    flashToast(
      parts.length
        ? `已恢复项目「${name}」及 ${parts.join("、")}${suffix}`
        : `已恢复显示项目「${name}」${suffix}`,
    );
  };
  const openProjectMenu = (group: SidebarGroup, machineKey: string, foldKey: string) => (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu(null);
    setWorkMenu(null);
    setProjectMenu({
      group,
      machineKey,
      foldKey,
      x: Math.max(4, Math.min(e.clientX, window.innerWidth - 220)),
      y: Math.max(4, Math.min(e.clientY, window.innerHeight - 200)),
    });
  };
  const conn = useConnectionState();
  const sortedNodes = sortNodesDeviceFirst(nodes.data ?? [], conn);
  const remoteNodes = sortedNodes.filter((n) => !n.local);
  const remoteNodeMap = new Map(remoteNodes.map((n) => [n.id, n]));
  const selfNodeId = conn?.mode === "remote" ? conn.remote?.deviceId : undefined;
  const rawMachines = buildMachineGroups(
    everyone,
    runs,
    remoteNodes.map((n) => n.id),
    pinned,
    [...order],
    sessionOrder,
  );
  // Put this computer ("本机") first even when connected to a remote Hub.
  const allMachines = selfNodeId
    ? [
        ...rawMachines.filter((m) => m.key === selfNodeId),
        ...rawMachines.filter((m) => m.key !== selfNodeId),
      ]
    : rawMachines;
  const groups = allMachines.flatMap((m) => m.groups);
  const isActiveMember = (m: SidebarMember) => {
    const state = deliveryOf(m.agent.id)?.state;
    const running = state ? state !== "idle" : m.agent.status === "running";
    return running || m.agent.status === "error" || !!unread[m.agent.id] || todos.some((item) => item.agent === m.agent.id);
  };
  const filteredMachines = onlyActive
    ? allMachines.map((m) => ({
        ...m,
        groups: m.groups.map((g) => ({ ...g, members: g.members.filter(isActiveMember) })).filter((g) => g.members.length > 0),
      }))
    : allMachines;
  const shownMachines = searchMachineGroups(filteredMachines, query);
  const { visible: visibleMachines, hidden: hiddenFromTree } = partitionHiddenProjects(shownMachines, hiddenProjectKeys, searching);
  const shown = visibleMachines.flatMap((m) => m.groups);
  // Also surface hidden projects whose sessions were all archived so they remain 1-click restorable.
  const hiddenProjectEntries = useMemo(() => {
    const byFold = new Map<string, { foldKey: string; machineKey: string; groupKey: string; name: string; activeCount: number; archivedCount: number; busy: boolean; waiting: boolean }>();
    for (const item of hiddenFromTree) {
      const archivedCount = everyone.filter(
        (a) => !!a.archived_at && agentMachine(a) === item.machineKey && wsKey(homeOf(a)) === item.group.key,
      ).length;
      const waiting = item.group.members.some((m) => m.agent.status === "error" || todos.some((t) => t.agent === m.agent.id));
      const busy = item.group.members.some((m) => {
        const st = deliveryOf(m.agent.id)?.state;
        return agentHasRunningJobs(m.agent.id) || (st ? st !== "idle" : m.agent.status === "running");
      });
      byFold.set(item.foldKey, {
        foldKey: item.foldKey,
        machineKey: item.machineKey,
        groupKey: item.group.key,
        name: item.group.name,
        activeCount: item.group.members.length,
        archivedCount,
        busy,
        waiting,
      });
    }
    for (const foldKey of hiddenProjectKeys) {
      if (byFold.has(foldKey)) continue;
      // Match archived sessions belonging to this hidden foldKey.
      const matched = everyone.filter((a) => {
        if (!a.archived_at) return false;
        const h = homeOf(a);
        if (!h) return false;
        return projectFoldKey(agentMachine(a), wsKey(h)) === foldKey;
      });
      if (!matched.length) continue;
      const sample = matched[0];
      const mKey = agentMachine(sample);
      const gKey = wsKey(homeOf(sample));
      const name = homeOf(sample).replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() || gKey;
      byFold.set(foldKey, {
        foldKey,
        machineKey: mKey,
        groupKey: gKey,
        name,
        activeCount: 0,
        archivedCount: matched.length,
        busy: false,
        waiting: false,
      });
    }
    return [...byFold.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [hiddenFromTree, hiddenProjectKeys, everyone, todos]);
  // A work group belongs to the project its `repo` names on the centre machine; one no project claims goes last.
  const centreGroups = allMachines.find((m) => m.key === CENTRE_MACHINE)?.groups ?? [];
  const projectKeys = new Set(centreGroups.map((g) => g.key));
  const otherWorks = workList.filter((w) => !projectKeys.has(workProject(w)));
  const archived = everyone.filter((a) => a.archived_at);
  const isSession = (a: Agent) => route[0] === "s" && isAgent(a, route[1]);
  const reorderInGroup = (groupKey: string, currentIds: string[], fromId: string, toId: string, after: boolean) => {
    saveSessionOrder(groupKey, reorderIds(currentIds, fromId, toId, after));
  };
  const openRowMenu = (agent: Agent) => (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setWorkMenu(null);
    setCtxMenu({ agent, x: Math.min(e.clientX, window.innerWidth - 200), y: Math.min(e.clientY, window.innerHeight - 220) });
  };
  const row = (
    member: SidebarMember,
    groupKey?: string,
    groupIds?: string[],
    nodeOffline?: boolean,
    pinSlot?: number,
    onCustomReorder?: (fromId: string, toId: string, after: boolean) => void,
  ) => (
    <SessionRow
      key={member.agent.id}
      member={member}
      active={isSession(member.agent)}
      nodeOffline={nodeOffline}
      pinSlot={pinSlot}
      dragKey={groupKey ? { group: groupKey, id: member.agent.id } : undefined}
      onReorder={
        onCustomReorder ??
        (groupKey && groupIds ? (fromId, toId, after) => reorderInGroup(groupKey, groupIds, fromId, toId, after) : undefined)
      }
      onMenu={openRowMenu(member.agent)}
    />
  );
  const memberById = new Map(groups.flatMap((g) => g.members).map((m) => [m.agent.id, m] as const));
  const pinnedMembers = focus.ids
    .map((id) => memberById.get(id))
    .filter((m): m is SidebarMember => !!m);
  const pinnedRuns = runs.filter((d) => runPins.has("run:" + d.run.id));
  const done = Object.values(unread).filter((u) => u.kind === "done").length;
  return (
    <Confirmed.Provider value={loaded && !!questions.data && !agents.error && !tree.error && !questions.error}>
      <Needs.Provider value={todos}>
        <Runs.Provider value={runs}>
        <Archiving.Provider value={{ archive: archiving.archive, pending: agents.pending }}>
        <WorkArchiving.Provider value={workArchiveActions}>
        <nav className="sidebar flat-sidebar" data-ui-busy={agents.pending.size > 0 || workPending.size > 0}>
          <div className="brand">
            <BrandMark size={18} />
            <span className="brand-name">CrossAgents</span>
            <button
              type="button"
              className={`brand-focus-btn ${focus.active ? "on" : ""}`}
              onClick={() => toggleFocusMode()}
              title={focus.active ? "退出聚焦模式（Alt+F）" : "进入聚焦模式，专注查看置顶会话（Alt+F）"}
              aria-pressed={focus.active}
            >
              <Crosshair size={12} />
              <span>聚焦{pinnedMembers.length > 0 ? ` ${pinnedMembers.length}` : ""}</span>
            </button>
          </div>
          <label className="search">
            <Icon name="search" size={14} />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("sidebar.search")} aria-label={t("sidebar.searchLabel")} />
            {query && (
              <button className="icon-btn" onClick={() => setQuery("")} aria-label={t("common.clear")}>
                <Icon name="close" size={12} />
              </button>
            )}
            <button
              type="button"
              className={`search-filter-btn ${onlyActive ? "on" : ""}`}
              onClick={(e) => {
                e.preventDefault();
                setOnlyActive((v) => !v);
              }}
              title={onlyActive ? "显示全部会话" : "仅看运行中 / 待处理 / 未读会话"}
              aria-pressed={onlyActive}
              aria-label="仅看活跃会话"
            >
              <Icon name="info" size={13} />
            </button>
          </label>
          <div className="side-nav-primary">
            <a className={"nav-new-full " + (!route[0] ? "active" : "")} href="#/" onClick={() => selectWorkspace("")}>
              <Icon name="plus" size={16} />
              <span>{t("sidebar.new")}</span>
              <kbd>Ctrl N</kbd>
            </a>
            <button
              type="button"
              className={`nav-tools-toggle ${inToolRoute ? "on" : ""}`}
              aria-expanded={showTools}
              onClick={() => setToolsOpen((v) => !v)}
            >
              <Icon name="sliders" size={14} />
              <span>更多工具</span>
              <span className="tools-chev">
                <Icon name={showTools ? "chevron" : "chevronRight"} size={12} />
              </span>
            </button>
            {showTools && (
              <div className="nav-tools-list">
                <a className={route[0] === "usage" ? "active" : ""} href="#/usage">
                  <Icon name="chart" size={14} />
                  <span>{t("nav.usage")}</span>
                </a>
                <a className={route[0] === "expertise" ? "active" : ""} href="#/expertise">
                  <Icon name="brain" size={14} />
                  <span>{t("nav.expertise")}</span>
                </a>
                {git.show && (
                  <a
                    className={route[0] === "git" ? "active" : ""}
                    href="#/git"
                    title={git.disabled ? git.reason : "一个项目的分支、提交与未提交的改动"}
                    aria-disabled={git.disabled || undefined}
                    style={git.disabled ? REFUSED : undefined}
                    onClick={git.disabled ? (e) => e.preventDefault() : undefined}
                  >
                    <Icon name="branch" size={14} />
                    <span>Git</span>
                  </a>
                )}
                {lessons.show && (
                  <a
                    className={route[0] === "lessons" ? "active" : ""}
                    href="#/lessons"
                    title={lessons.disabled ? lessons.reason : undefined}
                    aria-disabled={lessons.disabled || undefined}
                    style={lessons.disabled ? REFUSED : undefined}
                    onClick={lessons.disabled ? (e) => e.preventDefault() : undefined}
                  >
                    <Icon name="tasks" size={14} />
                    <span>{t("nav.lessons")}</span>
                  </a>
                )}
                <a className={route[0] === "extensions" || route[0] === "ext" ? "active" : ""} href="#/extensions">
                  <Icon name="panel" size={14} />
                  <span>扩展</span>
                </a>
              </div>
            )}
          </div>
          <div className="scroll">
            {extensionPages.length > 0 && (
              <section className="group ext-nav-pages">
                <div className="group-head static">
                  <span className="group-name">扩展页面</span>
                </div>
                {extensionPages.map((page) => {
                  const active = route[0] === "ext" && route[1] === page.extension && route[2] === page.id;
                  return (
                    <div key={`${page.extension}/${page.id}`} className={"nav-row " + (active ? "active" : "")}>
                      <a className="row-link" href={`#/ext/${encodeURIComponent(page.extension)}/${encodeURIComponent(page.id)}`} title={`${page.label} · 扩展 ${page.extension}`}>
                        <span className="row-lead">
                          <Icon name="panel" size={14} />
                        </span>
                        <span className="row-label">{page.label}</span>
                      </a>
                      <span className="row-tag">{page.extension}</span>
                    </div>
                  );
                })}
              </section>
            )}
            <NeedsYou items={[...todos, ...unsortedIssues, ...unboundProjects]} agents={everyone} />
            {done > 0 && (
              <div className="sidebar-unread-bar">
                <span>{t("sidebar.doneUnread", { n: done })}</span>
                <button type="button" className="link" onClick={markAllSeen}>
                  全部已读
                </button>
              </div>
            )}
            {!searching && work.show && work.disabled && (
              <div className="works-refused nav-row" aria-disabled="true" title={work.reason} style={REFUSED}>
                <span className="row-link">
                  <span className="row-label">{work.reason ?? "hub 不允许读取工作组"}</span>
                </span>
              </div>
            )}
            {!searching && (pinnedMembers.length > 0 || pinnedRuns.length > 0) && (
              <section className="group pinned-group">
                <div className="group-head static">
                  <span className="group-name">{t("sidebar.pinned")}</span>
                  {pinnedMembers.length > 0 && (
                    <button
                      type="button"
                      className="pinned-focus-link"
                      onClick={() => toggleFocusMode()}
                      title="进入聚焦模式，专注查看这些置顶会话（Alt+F）"
                    >
                      <Crosshair size={11} />
                      <span>聚焦查看</span>
                    </button>
                  )}
                </div>
                {pinnedMembers.map((m, idx) =>
                  row(m, "__pinned", undefined, undefined, idx < 9 ? idx + 1 : undefined, reorderFocus),
                )}
                {pinnedRuns.map((d) => (
                  <Row
                    key={d.run.id}
                    href={"#/runs/" + d.run.id}
                    active={route[0] === "runs" && route[1] === d.run.id}
                    title={d.run.title}
                    label={d.run.title}
                    dot={undefined}
                    pinKey={"run:" + d.run.id}
                  />
                ))}
              </section>
            )}
            {visibleMachines.map((machine) => {
              const isRemote = machine.key !== CENTRE_MACHINE;
              const remoteNode = isRemote ? remoteNodeMap.get(machine.key) : undefined;
              const nodeOffline = isRemote && !(remoteNode?.online ?? false);
              return (
                <Machine key={machine.key} machine={machine} node={remoteNode} searching={searching}>
                  {machine.groups.map((g) => {
                    const isCentre = !isRemote;
                    const foldKey = projectFoldKey(machine.key, g.key);
                    const groupWorks = isCentre ? workList.filter((w) => workProject(w) === g.key) : [];
                    const workLeads = new Set(isCentre ? allWorks.filter((w) => workProject(w) === g.key).map((w) => w.lead) : []);
                    const sessionMembers = searching
                      ? g.members
                      : g.members.filter((m) => !workLeads.has(m.agent.id) || isSession(m.agent) || pinned.has(sessionKey(m.agent)));
                    return (
                      <Group
                        key={foldKey}
                        group={g}
                        foldKey={foldKey}
                        machineKey={machine.key}
                        remote={isRemote}
                        searching={searching}
                        active={isCentre && route[0] === "w" && route[1] === g.key}
                        onMenu={g.key === CHATS ? undefined : openProjectMenu(g, machine.key, foldKey)}
                        onMove={
                          g.key === CHATS || isRemote
                            ? undefined
                            : () => {
                                const keys = centreGroups.filter((x) => x.key !== CHATS).map((x) => x.key);
                                const i = keys.indexOf(g.key);
                                if (i > 0) [keys[i - 1], keys[i]] = [keys[i], keys[i - 1]];
                                projectOrder.replace(keys);
                              }
                        }
                      >
                        <Capped
                          items={sessionMembers}
                          keep={(m) => isSession(m.agent) || m.agent.status === "running" || m.agent.status === "error" || !!unread[m.agent.id] || todos.some((item) => item.agent === m.agent.id)}
                          searching={searching}
                        >
                          {(m) => row(m, foldKey, sessionMembers.map((x) => x.agent.id), nodeOffline)}
                        </Capped>
                        {!searching && isCentre && <WorkList works={groupWorks} runs={runs} agents={everyone} route={route} />}
                      </Group>
                    );
                  })}
                  {!searching && isRemote && machine.groups.length === 0 && (
                    <p className="machine-empty">{nodeOffline ? "节点离线" : "暂无会话 · 点右侧 + 新建"}</p>
                  )}
                  {!searching && !isRemote && <OtherWorks works={otherWorks} runs={runs} agents={everyone} route={route} />}
                </Machine>
              );
            })}
            {!searching && hiddenProjectEntries.length > 0 && (
              <HiddenProjects
                items={hiddenProjectEntries}
                remoteNodeMap={remoteNodeMap}
                onRestore={(item, withSessions) => void restoreHiddenProject(item.foldKey, item.machineKey, item.groupKey, item.name, withSessions)}
              />
            )}
            {archived.length > 0 && <div hidden={searching}><Archived agents={archived} isSession={isSession} restore={archiving.undo} /></div>}
            {!searching && archivedWorks.length > 0 && <ArchivedWorks works={archivedWorks} runs={runs} agents={everyone} route={route} />}
            {searching && query.trim().length >= 2 && (contentSearching || contentHits.length > 0) && (
              <section className="sidebar-search-hits" aria-label="跨会话消息搜索结果">
                <div className="sidebar-hits-head">
                  <span>消息内容命中</span>
                  <span className="muted tiny">
                    {contentSearching ? "检索中…" : `${contentHits.length} 条`}
                  </span>
                </div>
                {contentHits.map((hit, idx) => {
                  const agent = everyone.find((a) => a.id === hit.agent_id);
                  const title = hit.topic?.trim() || agent?.topic?.trim() || t("session.untitled");
                  const href = hit.message_id
                    ? `#/s/${encodeURIComponent(hit.agent_id)}/m/${encodeURIComponent(hit.message_id)}`
                    : `#/s/${encodeURIComponent(hit.agent_id)}`;
                  const roleTag = hit.role === "user" ? "你" : hit.role === "topic" ? "主题" : "AI";
                  return (
                    <a
                      key={`${hit.agent_id}-${hit.seq}-${idx}`}
                      href={href}
                      className="sidebar-hit-row"
                      title={`${agent ? sessionHeading(agent, title) : title} · ${hit.cwd}`}
                    >
                      <div className="sidebar-hit-top">
                        <span className="member-top">
                          {agent ? <SessionLabel agent={agent} title={title} /> : <span className="sidebar-hit-name">{title}</span>}
                        </span>
                        <span className={`sidebar-hit-role ${hit.role}`}>{roleTag}</span>
                        {hit.archived && <span className="sidebar-hit-role archived">归档</span>}
                        <span className="spacer" />
                        <span className="muted tiny">{ago(hit.ts)}</span>
                      </div>
                      <div className="sidebar-hit-snippet">{hit.snippet}</div>
                    </a>
                  );
                })}
              </section>
            )}
            {searching && !shown.length && !contentSearching && !contentHits.length && <p className="sidebar-empty">{t("sidebar.noMatch", { query })}</p>}
            {!query && loaded && !groups.length && <p className="sidebar-empty">{t("sidebar.empty")}</p>}
          </div>
          {renameTarget && (
            <form
              className="rename-row"
              onSubmit={(e) => {
                e.preventDefault();
                void submitRename();
              }}
            >
              <input
                value={renameTarget.value}
                onChange={(e) => setRenameTarget({ ...renameTarget, value: e.target.value })}
                onKeyDown={(e) => e.key === "Escape" && setRenameTarget(null)}
                placeholder="输入会话标题…"
                autoFocus
              />
              <button type="submit" className="primary small">
                保存
              </button>
              <button type="button" className="ghost small" onClick={() => setRenameTarget(null)}>
                取消
              </button>
            </form>
          )}
          {workMenu && workArchiveActions && (
            <>
              <div className="menu-scrim" onClick={() => setWorkMenu(null)} onContextMenu={(e) => { e.preventDefault(); setWorkMenu(null); }} />
              <div className="context-menu" style={{ left: workMenu.x, top: workMenu.y }} role="menu" aria-label={t("sidebar.workActions", { name: workMenu.work.title })}>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  autoFocus
                  disabled={workArchive.disabled}
                  title={workArchive.reason}
                  onClick={() => void setWorkArchived(workMenu.work, true)}
                >
                  <Icon name="archive" size={13} />
                  <span className="menu-text"><span className="menu-label">{t("sidebar.archiveWork")}</span></span>
                </button>
              </div>
            </>
          )}
          {projectMenu && (
            <>
              <div
                className="menu-scrim"
                onClick={() => setProjectMenu(null)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setProjectMenu(null);
                }}
              />
              <div className="context-menu" style={{ left: projectMenu.x, top: projectMenu.y }} role="menu" aria-label={`项目操作：${projectMenu.group.name}`}>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => hideProject(projectMenu.foldKey, projectMenu.group.name)}
                >
                  <EyeOff size={13} />
                  <span className="menu-text">
                    <span className="menu-label">隐藏项目</span>
                    <span className="menu-sub">保留会话，移至底部「已隐藏项目」</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => void archiveWholeProject(projectMenu.group, projectMenu.machineKey, projectMenu.foldKey)}
                >
                  <Archive size={13} />
                  <span className="menu-text">
                    <span className="menu-label">归档整个项目</span>
                    <span className="menu-sub">归档项目内全部会话与工作组并隐藏</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => {
                    const g = projectMenu.group;
                    const mk = projectMenu.machineKey;
                    setProjectMenu(null);
                    void batchArchiveIdle(g.key, mk);
                  }}
                >
                  <Icon name="archive" size={13} />
                  <span className="menu-text">
                    <span className="menu-label">仅归档本项目空闲会话</span>
                  </span>
                </button>
                {projectMenu.group.members.length > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      const ids = projectMenu.group.members.map((m) => m.agent.id);
                      const added = addManyToFocus(ids);
                      const name = projectMenu.group.name;
                      setProjectMenu(null);
                      flashToast(added > 0 ? `已置顶「${name}」的 ${added} 个会话（聚焦模式同步）` : `「${name}」的会话已全部置顶`);
                    }}
                  >
                    <Icon name="pin" size={13} />
                    <span className="menu-text">
                      <span className="menu-label">置顶本项目会话（同步到聚焦）</span>
                    </span>
                  </button>
                )}
              </div>
            </>
          )}
          {ctxMenu && (
            <>
              <div className="menu-scrim" onClick={() => setCtxMenu(null)} />
              <div className="context-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }} role="menu">
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    toggleInFocus(ctxMenu.agent.id, ctxMenu.agent.topic?.trim() || displayName(ctxMenu.agent));
                    setCtxMenu(null);
                  }}
                >
                  <span className="menu-text">
                    <span className="menu-label">{focusIdSet.has(ctxMenu.agent.id) ? "取消置顶" : "置顶会话（同步到聚焦）"}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    setRenameTarget({ agent: ctxMenu.agent, value: ctxMenu.agent.topic ?? "" });
                    setCtxMenu(null);
                  }}
                >
                  <span className="menu-text">
                    <span className="menu-label">重命名标题…</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    openBeside(ctxMenu.agent.id);
                    setCtxMenu(null);
                  }}
                >
                  <span className="menu-text">
                    <span className="menu-label">{t("sidebar.openBeside")}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    void copyResume(ctxMenu.agent);
                    setCtxMenu(null);
                  }}
                >
                  <span className="menu-text">
                    <span className="menu-label">复制终端恢复命令</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="menu-item"
                  disabled={agents.pending.has(ctxMenu.agent.id)}
                  onClick={() => {
                    archiving.archive(ctxMenu.agent);
                    setCtxMenu(null);
                  }}
                >
                  <span className="menu-text">
                    <span className="menu-label">{t("sidebar.archive")}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    void batchArchiveIdle(homeOf(ctxMenu.agent), agentMachine(ctxMenu.agent));
                    setCtxMenu(null);
                  }}
                >
                  <span className="menu-text">
                    <span className="menu-label">归档本项目空闲会话</span>
                  </span>
                </button>
                {Object.keys(unread).length > 0 && (
                  <button
                    type="button"
                    className="menu-item"
                    onClick={() => {
                      markAllSeen();
                      setCtxMenu(null);
                    }}
                  >
                    <span className="menu-text">
                      <span className="menu-label">全部标为已读</span>
                    </span>
                  </button>
                )}
                {list.filter((w) => wsKey(w.path) !== wsKey(ctxMenu.agent.cwd) && w.agents.every((a) => agentMachineKey(a) === agentMachineKey(ctxMenu.agent))).length > 0 && (
                  <>
                    <div className="menu-head">移入项目</div>
                    {list
                      .filter((w) => wsKey(w.path) !== wsKey(ctxMenu.agent.cwd) && w.agents.every((a) => agentMachineKey(a) === agentMachineKey(ctxMenu.agent)))
                      .map((w) => (
                        <button
                          key={w.key}
                          type="button"
                          className="menu-item"
                          onClick={() => {
                            void api.setAgentCwd(ctxMenu.agent.id, w.path);
                            setCtxMenu(null);
                          }}
                        >
                          <span className="menu-text">
                            <span className="menu-label">{w.name}</span>
                            <span className="menu-sub">{w.path}</span>
                          </span>
                        </button>
                      ))}
                  </>
                )}
              </div>
            </>
          )}
          {toast && !archiving.note && (
            <div className="archive-note" role="status">
              <span className="archive-note-text">{toast.message}</span>
              {toast.undo && (
                <button className="link" onClick={toast.undo}>
                  {t("sidebar.undo")}
                </button>
              )}
              <button className="icon-btn" onClick={() => setToast(null)} aria-label="关闭">
                <Icon name="close" size={12} />
              </button>
            </div>
          )}
          {archiving.note && (
            <div className={"archive-note " + (archiving.note.error ? "failed" : "")} role="status">
              <span className="archive-note-text">{archiving.note.error ?? archiving.note.pending ?? t("sidebar.archivedOne", { name: displayName(archiving.note.agent) })}</span>
              {!archiving.note.error && !archiving.note.pending && (
                <button className="link" onClick={() => archiving.undo(archiving.note!.agent)}>
                  {t("sidebar.undo")}
                </button>
              )}
              <button className="icon-btn" onClick={archiving.close} aria-label={t("common.clear")}>
                <Icon name="close" size={12} />
              </button>
            </div>
          )}
          <div className="foot">
            <UpdateNotice />
            <DevHubNotice />
            <OldHubNotice />
            <SidebarFooter route={route} />
          </div>
        </nav>
        </WorkArchiving.Provider>
        </Archiving.Provider>
        </Runs.Provider>
      </Needs.Provider>
    </Confirmed.Provider>
  );
}

function NeedsYou({ items, agents }: { items: TodoItem[]; agents: Agent[] }) {
  const collapsed = useCollapsed();
  const closed = collapsed.has("__needs_you");
  const [all, setAll] = useState(false);
  const visible = visibleTodos(items, { expanded: all });
  if (!items.length) return null;
  return (
    <section className="group needs-you-group">
      <div className="group-head">
        <button className="group-name" aria-expanded={!closed} onClick={() => toggleCollapsed("__needs_you")}>
          <Icon name={closed ? "chevronRight" : "chevron"} size={13} />
          {t("sidebar.needsYou", { n: items.length })}
        </button>
      </div>
      {!closed && (
        <>
          {visible.items.map((item) => {
            const agent = agents.find((a) => a.id === item.agent);
            const reason = item.reason || (!agent && item.href?.startsWith("#/s/") ? t("sidebar.missingAgent") : undefined);
            const who = agent ? displayName(agent) : item.agent ? t("sidebar.unknownAgent") : "";
            const project = todoProject(item, agent);
            const title = [[project, who].filter(Boolean).join(" · "), item.summary, item.context].filter(Boolean).join("\n");
            const body = (
              <>
                {agent ? <Avatar agent={agent} size={22} /> : <Icon name="folder" size={18} />}
                <span className="todo-body">
                  <span className="todo-source">
                    <strong className="todo-project">{project}</strong>
                    {who && <span className="todo-who">{who}</span>}
                    <span className="todo-action">{actionWord(item)}</span>
                  </span>
                  <span className="todo-summary">{item.summary}</span>
                </span>
              </>
            );
            return item.href && !reason ? (
              <a
                key={item.kind + item.id}
                className="todo-row"
                href={item.href}
                title={title}
                onClick={() => { if (location.hash === item.href) revealQuestion(item.id); }}
              >
                {body}
              </a>
            ) : (
              <div key={item.kind + item.id} className="todo-row unavailable" title={title}>
                {body}
                <span className="todo-reason">{reason || t("sidebar.unavailable")}</span>
              </div>
            );
          })}
          {/* One toggle, in place: splitting it into 展开/收起 unmounts the focused button and
              drops keyboard focus to the page top when it changes. */}
          {items.length > 3 && (
            <button className="more" onClick={() => setAll(!all)} aria-expanded={all}>
              {all ? t("common.less") : t("sidebar.moreTodos", { n: visible.remaining })}
            </button>
          )}
        </>
      )}
    </section>
  );
}

function Group({
  group,
  foldKey,
  machineKey = CENTRE_MACHINE,
  remote = false,
  searching,
  active,
  onMove,
  onMenu,
  children,
}: {
  group: SidebarGroup;
  foldKey?: string;
  machineKey?: string;
  remote?: boolean;
  searching: boolean;
  active: boolean;
  onMove?: () => void;
  onMenu?: (e: ReactMouseEvent) => void;
  children: ReactNode;
}) {
  const collapsed = useCollapsed();
  const key = foldKey ?? group.key;
  const closed = groupClosed(collapsed, key, searching);
  const name = group.key === CHATS ? t("sidebar.standalone") : group.name;
  const needs = useContext(Needs);
  const confirmed = useContext(Confirmed);
  useRunningJobs();
  const waits = (m: SidebarMember) => m.agent.status === "error" || needs.some((item) => item.agent === m.agent.id);
  const waiting = group.members.filter(waits);
  const busy = group.members.filter((m) => {
    if (agentHasRunningJobs(m.agent.id)) return true;
    // "忙" is the hub's delivery state (P1-4); before it has said anything about this session,
    // its process status is the only hint there is.
    const state = deliveryOf(m.agent.id)?.state;
    return state ? state !== "idle" : m.agent.status === "running";
  });
  // Folded, the faces say who is inside: whoever wants attention first.
  const faces = [...waiting, ...busy, ...group.members].filter((m, i, all) => all.indexOf(m) === i).slice(0, 3);
  return (
    <section className="group project-group">
      <div className={"group-head project-head " + (active ? "active" : "")} onContextMenu={onMenu}>
        <button
          className="icon-btn"
          aria-label={t(closed ? "sidebar.expandProject" : "sidebar.collapseProject", { name })}
          aria-expanded={!closed}
          disabled={searching}
          onClick={() => toggleCollapsed(key)}
        >
          <span className="project-glyph">
            <Icon name={group.key === CHATS ? "chat" : "folder"} size={14} />
          </span>
          <span className="project-fold">
            <Icon name={closed ? "chevronRight" : "chevron"} size={13} />
          </span>
        </button>
        {group.key === CHATS || remote ? (
          <button type="button" className="group-name project-name" title={name} onClick={() => !searching && toggleCollapsed(key)}>
            {name}
          </button>
        ) : (
          <a className="group-name project-name" title={name} href={wsHref(group.key)} aria-current={active ? "page" : undefined}>
            {name}
          </a>
        )}
        <span className="project-stat">
          {closed && (
            <span className="face-pile" aria-hidden="true">
              {faces.map((m) => (
                <Avatar key={m.agent.id} agent={m.agent} size={16} />
              ))}
            </span>
          )}
          {confirmed && waiting.length > 0 && (
            <span className="stat-waiting" title={t("sidebar.needsAction", { n: waiting.length })}>
              <Icon name="info" size={11} />
              {waiting.length}
            </span>
          )}
          {confirmed && busy.length > 0 && (
            <span className="stat-busy" title={`${busy.length} ${t("sidebar.working")}`}>
              <i className="working-dot" />
              {busy.length}
            </span>
          )}
        </span>
        <span className="project-actions">
          {onMenu && (
            <button
              type="button"
              className="icon-btn group-more"
              onClick={onMenu}
              title={`隐藏或归档项目「${name}」`}
              aria-label={`项目操作：${name}`}
              aria-haspopup="menu"
            >
              <Ellipsis size={13} />
            </button>
          )}
          {onMove && (
            <button className="icon-btn group-order" onClick={onMove} title={t("sidebar.moveUp")} aria-label={t("sidebar.moveUp")}>
              ↑
            </button>
          )}
          <a
            className="icon-btn group-add"
            href="#/"
            onClick={() => {
              selectNode(remote ? machineKey : "");
              selectWorkspace(group.key === CHATS ? "" : group.key);
              startNew(remote || group.key === CHATS ? "chat" : "run");
            }}
            title={t("sidebar.newIn", { name })}
            aria-label={t("sidebar.newIn", { name })}
          >
            <Icon name="plus" size={14} />
          </a>
        </span>
      </div>
      {!closed && <div className="project-body">{children}</div>}
    </section>
  );
}

const CAP = 5;
function Capped<T>({
  items,
  keep,
  searching,
  children,
}: {
  items: T[];
  keep: (item: T) => boolean;
  searching: boolean;
  children: (item: T) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  const shown = capped(items, keep, CAP, all || searching);
  // Whether folding to CAP actually hides any row; a list whose rows are all kept shows none.
  const collapsible = capped(items, keep, CAP, false).length < items.length;
  return (
    <>
      {shown.map(children)}
      {/* One toggle, in place: splitting it into 更多/收起 unmounts the focused button and
          drops keyboard focus to the page top when it changes. */}
      {!searching && collapsible && (
        <button className="more" onClick={() => setAll(!all)} aria-expanded={all}>
          {all ? t("common.less") : t("common.more", { n: items.length - shown.length })}
        </button>
      )}
    </>
  );
}

type Dot = "live" | "warn" | "danger" | "unread" | undefined;
function SessionRow({
  member,
  active,
  nodeOffline,
  pinSlot,
  dragKey,
  onReorder,
  onMenu,
}: {
  member: SidebarMember;
  active: boolean;
  nodeOffline?: boolean;
  pinSlot?: number;
  dragKey?: { group: string; id: string };
  onReorder?: (fromId: string, toId: string, after: boolean) => void;
  onMenu?: (e: ReactMouseEvent) => void;
}) {
  const { agent } = member;
  const doing = useActivity(agent.id);
  const unread = useUnread()[agent.id];
  const connection = useConnectionStatus();
  const waitingOn = useContext(Needs).filter((item) => item.agent === agent.id);
  const needs = waitingOn.length;
  const confirmed = useContext(Confirmed);
  const uncertain = connection !== "connected" || !confirmed || !agent.status;
  // The hub's delivery state is the one word for "busy" (P1-4); `status` is the process's.
  const delivery = useDelivery(agent.id);
  const bgJobs = useAgentRunningJobs(agent.id);
  const hasBgJob = !uncertain && bgJobs.length > 0;
  const turnRunning = !uncertain && (delivery ? delivery.state === "turn" : agent.status === "running");
  const running = turnRunning || hasBgJob;
  const error = !uncertain && agent.status === "error";
  const status = uncertain
    ? t(connection === "connecting" ? "sidebar.connecting" : "sidebar.unknownStatus")
    : needs
      ? t("sidebar.needsAction", { n: needs })
      : error
        ? t("state.error")
        : delivery?.state === "starting"
          ? "启动中"
          : delivery?.state === "held"
            ? "等它来取"
            : turnRunning
              ? t("sidebar.working")
              : hasBgJob
                ? "后台运行中"
                : nodeOffline
                  ? "节点离线"
                  : agent.status === "stopped"
                    ? t("sidebar.stopped")
                    : t("sidebar.idle");
  const turn = useRowLive(agent);
  const summary = summaryText(member.summary) || summaryText(agent.topic);
  const title = agent.topic?.trim() || summary || t("session.untitled");
  const fresh = unread?.kind === "done";
  const failed = unread?.kind === "error";
  // Nothing to do here: the row stays quiet, the tooltip still says which state it is.
  const quiet = !uncertain && !needs && !error && !running;
  // Only news earns a second line: the rest is one small row, so what is alive stands out by size.
  const compact = quiet && !fresh && !failed;
  const newest = turn?.items.at(-1);
  const step = turnRunning && newest?.type === "tool_call" ? stepLine(newest) : "";
  // The second line is the row's latest news: what it asks, what went wrong, what it does now.
  const line = !uncertain && needs
    ? waitingOn[0].summary
    : error
      ? lastError(agent.id) || summary || status
      : turnRunning
        ? step || summaryText(doing) || summary || status
        : hasBgJob
          ? `后台运行 · ${bgJobs[0].label}`
          : summary || status;
  const tone = uncertain ? "" : needs ? "attention" : error || failed ? "danger" : "";
  const runs = useContext(Runs);
  const work = useMemo(() => sessionWork(agent.id, runs), [agent.id, runs]);
  const plan = work.lead?.tasks ?? [];
  // Where the run it leads works: one small glyph, since the title has to stay readable here.
  const mode = work.lead ? modeWords(work.lead.run) : undefined;
  const branch = (agent.config as Record<string, unknown> | null)?.worktree_branch;
  // A turn that just ended lights its row once: finishing is worth noticing, not worth keeping.
  const wasRunning = useRef(running);
  const [justDone, setJustDone] = useState(false);
  useEffect(() => {
    const ended = wasRunning.current && !running && !uncertain && !error;
    wasRunning.current = running;
    if (!ended) return;
    setJustDone(true);
    const timer = setTimeout(() => setJustDone(false), DONE_FLASH);
    return () => clearTimeout(timer);
  }, [running, uncertain, error]);
  const peek: PeekFacts = {
    agent,
    status: uncertain ? status : fresh || failed ? status + " · " + t("sidebar.unread") : status,
    title,
    summary,
    waiting: uncertain ? [] : waitingOn,
    error: !uncertain && error ? lastError(agent.id) : undefined,
    turn: running ? turn : undefined,
    work,
  };
  return (
    <Row
      href={sessionHref(agent)}
      active={active}
      dim={compact && (agent.status === "stopped" || !!nodeOffline)}
      compact={compact}
      flash={justDone}
      peek={peek}
      title={
        sessionHeading(agent, title) +
        " · " +
        status +
        (relationText(agent) ? " · " + relationText(agent) : "") +
        (fresh || failed ? " · " + t("sidebar.unread") : "") +
        (mode ? " · " + mode.label : "") +
        (typeof branch === "string" ? "\nWorktree 分支：" + branch : "") +
        (summary && summary !== title ? "\n" + summary : "") +
        (mode ? "\n" + mode.title : "") +
        "\n" +
        t("sidebar.besideHint")
      }
      dot={undefined}
      pinKey={sessionKey(agent)}
      beside={agent.id}
      archive={agent}
      dragAgent={agent}
      dragKey={dragKey}
      onReorder={onReorder}
      onMenu={onMenu}
      lead={
        <span className={"face " + (running ? "running" : "")}>
          <Avatar agent={agent} size={compact ? 18 : 24} />
          {!uncertain && needs > 0 && <span className="face-badge warn">{needs}</span>}
          {!uncertain && !needs && (error || failed) && <span className="face-badge danger">!</span>}
          {!uncertain && !needs && !error && fresh && <span className="face-badge fresh" />}
        </span>
      }
      after={
        pinSlot !== undefined ? (
          <span className="pin-slot" title={`Alt+${pinSlot} 快速切换`} aria-hidden="true">
            {pinSlot}
          </span>
        ) : undefined
      }
      label={
        <span className="member-top">
          <SessionLabel agent={agent} title={title} />
          {work.lead && <RunModeMark run={work.lead.run} className="row-mode" />}
          {plan.length > 0 && !running && !(!uncertain && needs > 0) && <span className="member-count">{plan.filter((task) => task.status === "merged").length}/{plan.length}</span>}
          {quiet && !plan.length && member.lastAt && <span className="member-time" title={ago(member.lastAt)}>{shortSince(member.lastAt, Date.now())}</span>}
          {!uncertain && needs > 0 && <time className="member-time attention" title={ago(waitingOn[0].since)}>{[actionWord(waitingOn[0]), shortSince(waitingOn[0].since, Date.now())].filter(Boolean).join(" · ")}</time>}
          {turnRunning && <RowElapsed agentId={agent.id} since={turn?.since} at={turn?.at} items={turn?.items ?? []} />}
          {!turnRunning && hasBgJob && <span className="member-status">后台</span>}
          {uncertain && <span className="member-status quiet">{status}</span>}
        </span>
      }
      live={
        <>
          {!compact && line !== title && (
            <span className={"member-summary " + tone + (step ? " step" : "") + (running ? " running" : "")}>
              {running && <span className="step-mark">⎿</span>}
              <span className="member-summary-text" data-crawl="">{line}</span>
            </span>
          )}
          {plan.length > 0 && <TaskSegments tasks={plan} />}
        </>
      }
    />
  );
}

function SessionLabel({ agent, title }: { agent: Agent; title: string }) {
  const number = sessionNumber(agent.name, agent.name_source);
  return (
    <>
      {number && <span className="session-number">{number}</span>}
      <ModelMark plugin={agent.plugin} model={agent.model} />
      <span className="member-inline session-label" data-crawl="">{title}</span>
    </>
  );
}

/** Hidden / archived projects, folded at the bottom; each can be restored in one click. */
function HiddenProjects({
  items,
  remoteNodeMap,
  onRestore,
}: {
  items: { foldKey: string; machineKey: string; groupKey: string; name: string; activeCount: number; archivedCount: number; busy: boolean; waiting: boolean }[];
  remoteNodeMap: Map<string, RemoteNodeInfo>;
  onRestore: (item: { foldKey: string; machineKey: string; groupKey: string; name: string; activeCount: number; archivedCount: number }, withSessions: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section className="group archived-group hidden-projects-group">
      <div className="group-head">
        <button className="group-name" onClick={() => setOpen(!open)} aria-expanded={open}>
          <EyeOff size={12} />
          <span>已隐藏项目（{items.length}）</span>
          <Icon name={open ? "chevron" : "chevronRight"} size={13} />
        </button>
      </div>
      {open &&
        items.map((item) => {
          const isRemote = item.machineKey !== CENTRE_MACHINE;
          const remoteLabel = isRemote ? remoteNodeMap.get(item.machineKey)?.name || item.machineKey : undefined;
          const meta =
            item.activeCount > 0
              ? `${item.activeCount} 个会话`
              : item.archivedCount > 0
                ? `已归档 · ${item.archivedCount}`
                : "空项目";
          const canRestoreAll = item.activeCount === 0 && item.archivedCount > 0;
          return (
            <div key={item.foldKey} className="nav-row dim hidden-project-row">
              {isRemote ? (
                <div className="row-link" title={`${item.name}${remoteLabel ? ` · ${remoteLabel}` : ""} · ${meta}`}>
                  <span className="row-lead">
                    <Icon name="folder" size={14} />
                  </span>
                  <span className="row-main">
                    <span className="row-label">{item.name}</span>
                  </span>
                  {remoteLabel && <span className="row-tag">{remoteLabel}</span>}
                  <span className="hidden-project-meta">{meta}</span>
                </div>
              ) : (
                <a className="row-link" href={wsHref(item.groupKey)} title={`${item.name} · ${meta}`}>
                  <span className="row-lead">
                    <Icon name="folder" size={14} />
                  </span>
                  <span className="row-main">
                    <span className="row-label">{item.name}</span>
                  </span>
                  <span className="hidden-project-meta">{meta}</span>
                </a>
              )}
              {(item.waiting || item.busy) && (
                <span className={`row-dot ${item.waiting ? "warn" : "live"}`} aria-hidden="true" />
              )}
              <span className="row-actions">
                {canRestoreAll && (
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => onRestore(item, true)}
                    title={`恢复项目「${item.name}」并取消归档其 ${item.archivedCount} 个会话`}
                    aria-label={`恢复项目及会话：${item.name}`}
                  >
                    <Icon name="restore" size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => onRestore(item, false)}
                  title={`恢复显示项目「${item.name}」`}
                  aria-label={`恢复显示：${item.name}`}
                >
                  <Eye size={13} />
                </button>
              </span>
            </div>
          );
        })}
    </section>
  );
}

/** Archived conversations, folded at the bottom; each can be restored (with its recruits). */
function Archived({ agents, isSession, restore }: { agents: Agent[]; isSession: (a: Agent) => boolean; restore: (a: Agent) => void }) {
  const { pending } = useContext(Archiving);
  const [open, setOpen] = useState(false);
  const sorted = open ? agents.slice().sort((a, b) => (b.archived_at ?? "").localeCompare(a.archived_at ?? "")) : [];
  return (
    <section className="group archived-group">
      <div className="group-head">
        <button className="group-name" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Icon name="archive" size={12} />
          {t("sidebar.archived", { n: agents.length })}
          <Icon name={open ? "chevron" : "chevronRight"} size={13} />
        </button>
      </div>
      {open &&
        sorted.map((a) => (
          <div
            key={a.id}
            className={`nav-row dim ${isSession(a) ? "active" : ""}`}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "copy";
              encodeSessionDrag(e.dataTransfer, a);
              e.dataTransfer.setData("text/plain", a.name);
            }}
          >
            <a className="row-link" href={sessionHref(a)} title={`${sessionHeading(a)}（可拖入输入框引用）`}>
              <span className="row-lead">
                <Avatar agent={a} size={16} />
              </span>
              <span className="row-main">
                <span className="member-top"><SessionLabel agent={a} title={a.topic?.trim() || t("session.untitled")} /></span>
              </span>
            </a>
            <span className="row-actions">
              <button
                className="icon-btn"
                disabled={pending.has(a.id)}
                onClick={() => restore(a)}
                title={t("sidebar.restore")}
                aria-label={t("sidebar.restore")}
              >
                <Icon name="restore" size={13} />
              </button>
            </span>
          </div>
        ))}
    </section>
  );
}

/** One line: a link with a label, a status dot at the end, and pin / open-beside on hover. */
function Row({
  href,
  active,
  dim,
  compact,
  flash,
  peek,
  title,
  lead,
  label,
  live,
  tag,
  after,
  dot,
  pinKey,
  beside,
  archive,
  dragAgent,
  dragKey,
  onReorder,
  onMenu,
}: {
  href: string;
  active: boolean;
  dim?: boolean;
  compact?: boolean;
  /** Its turn just ended. */
  flash?: boolean;
  /** What the hover card says; the card then stands in for the tooltip. */
  peek?: PeekFacts;
  title: string;
  lead?: ReactNode;
  label: ReactNode;
  /** What a running turn does now, kept visible after the title truncates (its elapsed time). */
  live?: ReactNode;
  /** A short label kept visible after `label`, which truncates first (a conversation's project). */
  tag?: ReactNode;
  after?: ReactNode;
  dot: Dot;
  pinKey?: string;
  beside?: string;
  /** The conversation this row archives from its hover actions. */
  archive?: Agent;
  /** Session carried when this row is dragged into a composer to reference it. */
  dragAgent?: Agent;
  /** Drag-and-drop identity within a sidebar group. */
  dragKey?: { group: string; id: string };
  onReorder?: (fromId: string, toId: string, after: boolean) => void;
  /** The right-click menu of this row. */
  onMenu?: (e: ReactMouseEvent) => void;
}) {
  const runPins = usePinned();
  const focus = useFocus();
  const { archive: archiveRow, pending } = useContext(Archiving);
  const sessionPinId = pinKey?.startsWith("s:") ? pinKey.slice(2) : null;
  const isPinned = sessionPinId ? focus.ids.includes(sessionPinId) : !!pinKey && runPins.has(pinKey);
  const openAside = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (beside) openBeside(beside);
  };
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hidePeek = () => {
    clearTimeout(timer.current);
    setAnchor(null);
  };
  const showPeek = (el: HTMLElement, delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setAnchor(el.getBoundingClientRect()), delay);
  };
  const crawlTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const uncrawl = useRef<() => void>(undefined);
  const stopCrawl = () => {
    clearTimeout(crawlTimer.current);
    uncrawl.current?.();
    uncrawl.current = undefined;
  };
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      stopCrawl();
    },
    [],
  );
  const hover = peek && {
    onMouseEnter: (e: ReactMouseEvent<HTMLDivElement>) => {
      const row = e.currentTarget;
      showPeek(row, PEEK_DELAY);
      stopCrawl();
      crawlTimer.current = setTimeout(() => (uncrawl.current = crawl(row)), CRAWL_DELAY);
    },
    onMouseLeave: () => {
      hidePeek();
      stopCrawl();
    },
    onMouseDown: hidePeek,
    onFocus: (e: ReactFocusEvent<HTMLDivElement>) => e.target.matches(":focus-visible") && showPeek(e.currentTarget, 0),
    onBlur: hidePeek,
  };
  const [dragging, setDragging] = useState(false);
  const [dropPos, setDropPos] = useState<"before" | "after" | null>(null);
  const dnd =
    dragKey || dragAgent
      ? {
          draggable: true,
          onDragStart: (e: ReactDragEvent<HTMLDivElement>) => {
            hidePeek();
            if (dragKey) draggingSession = dragKey;
            setDragging(true);
            e.dataTransfer.effectAllowed = dragKey ? "copyMove" : "copy";
            if (dragAgent) encodeSessionDrag(e.dataTransfer, dragAgent);
            e.dataTransfer.setData("text/plain", dragKey?.id ?? dragAgent?.name ?? "");
          },
          onDragEnd: () => {
            draggingSession = null;
            setDragging(false);
            setDropPos(null);
          },
          ...(dragKey
            ? {
                onDragOver: (e: ReactDragEvent<HTMLDivElement>) => {
                  if (!draggingSession || draggingSession.group !== dragKey.group || draggingSession.id === dragKey.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  const rect = e.currentTarget.getBoundingClientRect();
                  setDropPos(e.clientY > rect.top + rect.height / 2 ? "after" : "before");
                },
                onDragLeave: () => setDropPos(null),
                onDrop: (e: ReactDragEvent<HTMLDivElement>) => {
                  if (!draggingSession || draggingSession.group !== dragKey.group || draggingSession.id === dragKey.id) return;
                  e.preventDefault();
                  const rect = e.currentTarget.getBoundingClientRect();
                  const after = e.clientY > rect.top + rect.height / 2;
                  onReorder?.(draggingSession.id, dragKey.id, after);
                  draggingSession = null;
                  setDropPos(null);
                },
              }
            : {}),
        }
      : undefined;
  return (
    <div
      className={`nav-row ${active ? "active" : ""} ${dim ? "dim" : ""} ${compact ? "compact" : ""} ${flash ? "just-done" : ""} ${dragging ? "dragging" : ""} ${dropPos ? `drag-over-${dropPos}` : ""}`}
      {...hover}
      {...dnd}
    >
      {peek && anchor && <SessionPeek anchor={anchor} facts={peek} />}
      <a
        className="row-link"
        href={href}
        title={peek ? undefined : title}
        aria-label={peek ? title : undefined}
        onClick={(e) => beside && (e.ctrlKey || e.metaKey) && openAside(e)}
        onMouseDown={(e) => e.button === 1 && beside && e.preventDefault()}
        onAuxClick={(e) => e.button === 1 && beside && openAside(e)}
        onContextMenu={onMenu}
      >
        {lead && <span className="row-lead">{lead}</span>}
        <span className="row-main">
          <span className="row-label">{label}</span>
          {live}
        </span>
        {tag}
        {after}
      </a>
      {dot && <span className={`row-dot ${dot}`} aria-hidden="true" />}
      <span className="row-actions">
        {beside && !active && (
          <button className="icon-btn" onClick={openAside} title={t("sidebar.openBeside")} aria-label={t("sidebar.openBeside")}>
            <Icon name="beside" size={13} />
          </button>
        )}
        {archive && (
          <button
            className="icon-btn"
            disabled={pending.has(archive.id)}
            onClick={(e) => {
              e.preventDefault();
              archiveRow(archive);
            }}
            title={t("sidebar.archive")}
            aria-label={t("sidebar.archive")}
          >
            <Icon name="archive" size={13} />
          </button>
        )}
        {pinKey && (
          <button
            className={`icon-btn ${isPinned ? "on" : ""}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (sessionPinId) {
                toggleInFocus(sessionPinId, archive ? archive.topic?.trim() || displayName(archive) : undefined);
              } else {
                togglePinned(pinKey);
              }
            }}
            title={
              sessionPinId
                ? isPinned
                  ? "取消置顶（移出聚焦模式 · Alt+A）"
                  : "置顶会话（同步到聚焦模式 · Alt+A）"
                : t(isPinned ? "sidebar.unpin" : "sidebar.pin")
            }
            aria-label={t(isPinned ? "sidebar.unpin" : "sidebar.pin")}
          >
            <Icon name="pin" size={13} />
          </button>
        )}
      </span>
    </div>
  );
}

// ---- Pinned rows and collapsed groups, remembered per browser. ----------------------------

function storedSet(key: string) {
  const listeners = new Set<() => void>();
  let value = new Set<string>();
  try {
    value = new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]);
  } catch {
    // Unreadable or unavailable storage: start empty.
  }
  return {
    replace(items: string[]) {
      value = new Set(items);
      try {
        localStorage.setItem(key, JSON.stringify(items));
      } catch {}
      listeners.forEach((l) => l());
    },
    use: () =>
      useSyncExternalStore(
        (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        () => value,
      ),
    toggle(item: string) {
      value = new Set(value);
      if (value.has(item)) value.delete(item);
      else value.add(item);
      try {
        localStorage.setItem(key, JSON.stringify([...value]));
      } catch {
        // The choice then lasts for this page only.
      }
      listeners.forEach((l) => l());
    },
    add(item: string) {
      if (value.has(item)) return;
      value = new Set(value);
      value.add(item);
      try {
        localStorage.setItem(key, JSON.stringify([...value]));
      } catch {}
      listeners.forEach((l) => l());
    },
    remove(item: string) {
      if (!value.has(item)) return;
      value = new Set(value);
      value.delete(item);
      try {
        localStorage.setItem(key, JSON.stringify([...value]));
      } catch {}
      listeners.forEach((l) => l());
    },
  };
}

const projectOrder = storedSet("crossagents.projectOrder");
const pins = storedSet("crossagents.pinned");
const collapsedGroups = storedSet("crossagents.collapsed");
const hiddenProjects = storedSet("crossagents.hiddenProjects");
const usePinned = pins.use;
const togglePinned = pins.toggle;
const useCollapsed = collapsedGroups.use;
const toggleCollapsed = collapsedGroups.toggle;
const useHiddenProjects = hiddenProjects.use;

/** Compact user profile footer card + grouped quota popover. */
function SidebarFooter({ route }: { route: string[] }) {
  const profile = useChatProfile();
  const status = useConnectionStatus();
  const conn = useConnectionState();
  const deviceId = conn?.mode === "remote" ? conn.remote?.deviceId : undefined;
  const { data: info } = useHubData(api.info, [conn?.mode, deviceId], () => false);
  const { data: devices } = useHubData(
    () => api.listDevices().then((r) => r.devices),
    [deviceId],
    (e) => e.type === "device.updated" || e.type === "device.revoked",
    () => !!deviceId,
  );
  const features = useHubFeatures();

  const statusTone = status === "connected" ? "ok" : status === "connecting" ? "warn" : "danger";
  const statusText =
    status === "connected"
      ? t("hub.connected")
      : status === "connecting"
        ? t("hub.connecting")
        : t("hub.offline", { reason: status.replace(/^offline: /, "") });

  const host = info?.machine?.hostname;
  const { name: displayTitle, level } = footerIdentity(conn, devices, host, profile.name, !!window.crossagents?.connection);
  const cardTitle = [
    t("sidebar.device", { name: displayTitle }),
    level && t("sidebar.permission", { level: level[0].toUpperCase() + level.slice(1) }),
    statusText,
    host && t("sidebar.center", { host }),
    t("build.page", { tag: buildTag(__BUILD__), dev: __BUILD__.dev ? t("build.dev") : "" }),
    info && t("build.hub", { tag: buildTag(info), dev: info.debug ? t("build.dev") : "" }),
    missingText(features),
    info?.home,
  ].filter(Boolean).join("\n");

  return (
    <div className="foot-user-wrap">
      <div className="foot-user">
        <a className="foot-profile" href="#/settings" title={cardTitle}>
          <span className="foot-avatar-wrap">
            <ChatAvatar image={profile.avatar} size={30} />
            <span
              className={`foot-status-dot ${statusTone} ${status === "connecting" ? "pulse" : ""}`}
              role="img"
              aria-label={statusText}
            />
          </span>
          <span className="foot-identity">
            <span className="foot-name">{displayTitle}</span>
            <span className="foot-meta">
              {status !== "connected" ? (
                <span className={`foot-meta-state ${statusTone}`}>{statusText}</span>
              ) : (
                <>
                  <span className="foot-meta-where">{statusText}</span>
                  <span className="ver">v{__BUILD__.version}{__BUILD__.dev && <span className="dev">dev</span>}</span>
                </>
              )}
            </span>
          </span>
        </a>
        <div className="foot-actions">
          <QuotaPill />
          <a
            className={"icon-btn foot-settings-btn " + (route[0] === "settings" ? "on" : "")}
            href="#/settings"
            title={t("nav.settings")}
            aria-label={t("nav.settings")}
          >
            <Icon name="settings" size={15} />
          </a>
        </div>
      </div>
    </div>
  );
}

/** Compact quota pill (`4/8`) with a hover/focus popover grouped by device -> CLIs. */
function QuotaPill() {
  const quota = useQuota();
  const nodes = useNodes();
  const conn = useConnectionState();
  const accounts = quota.data?.accounts ?? [];
  if (!accounts.length) return null;

  const toCell = (a: (typeof accounts)[number]) => {
    const top = tightest([{ ...a, windows: a.status.rate_limits }])?.window;
    const used = top ? Math.max(0, Math.min(100, Math.round(top.used_percent))) : 0;
    const offline = a.node_online === false;
    const unavailable = offline || !a.status.logged_in || a.at_risk || a.egress_block || a.status.limit_reached || used >= 100;
    const tone = unavailable ? "danger" : top ? level(top.used_percent, a.status.limit_reached) : "ok";
    const rank = tone === "ok" ? 0 : tone === "warn" ? 1 : 2;
    return { a, top, used, tone, offline, unavailable, rank };
  };

  const cells = accounts.map(toCell);
  const okCount = cells.filter((c) => !c.unavailable).length;
  const pillTone =
    okCount === 0
      ? "danger"
      : okCount < accounts.length || cells.some((c) => c.tone === "warn")
        ? "warn"
        : "ok";

  const providerMeta = quota.data?.provider_meta ?? {};
  // Group by device first (本机 → 中心 → other nodes), then list each device's CLIs/accounts.
  const deviceGroups = groupAccountsByDevice(accounts, nodes.data ?? [], conn).map((g) => {
    const items = g.accounts.map(toCell).sort((x, y) => x.rank - y.rank || x.used - y.used);
    const ok = items.filter((c) => !c.unavailable).length;
    const providerCounts = new Map<string, number>();
    for (const c of items) {
      providerCounts.set(c.a.account.provider, (providerCounts.get(c.a.account.provider) ?? 0) + 1);
    }
    return { ...g, items, ok, total: items.length, providerCounts };
  });

  return (
    <div className="foot-quota-wrap">
      <a
        className={`foot-quota-pill ${pillTone}`}
        href="#/usage"
        title={t("quota.fleet", { ok: okCount, total: accounts.length })}
        aria-label={t("quota.fleet", { ok: okCount, total: accounts.length })}
      >
        <span className={`dot ${pillTone}`} aria-hidden="true" />
        <span className="foot-quota-count">
          {okCount}/{accounts.length}
        </span>
      </a>
      <div className="quota-peek" role="region" aria-label={t("quota.peekTitle")}>
        <div className="quota-peek-head">
          <span>按设备查看 CLI / 账号</span>
          <span className="quota-peek-head-right">
            <span className="quota-peek-summary">
              {okCount}/{accounts.length} 可用
            </span>
            <a className="quota-peek-manage" href="#/usage">
              管理
            </a>
          </span>
        </div>
        <div className="quota-peek-groups">
          {deviceGroups.map((g) => (
            <div key={g.key} className="quota-peek-group">
              <div className="quota-peek-vendor">
                <OsIcon os={g.os} size={12} />
                <span className="quota-peek-vendor-name">{g.name}</span>
                {g.role && (
                  <span className={`quota-peek-role ${g.isThisMachine ? "is-self" : ""}`}>
                    {g.role}
                  </span>
                )}
                {!g.online && <span className="quota-peek-role is-offline">离线</span>}
                <span className={`quota-peek-vendor-count ${g.ok === 0 ? "danger" : g.ok < g.total ? "warn" : "ok"}`}>
                  {g.ok}/{g.total}
                </span>
              </div>
              <div className="quota-peek-list">
                {g.items.map(({ a, top, used, tone, offline, unavailable }) => {
                  const statusLabel = offline
                    ? "节点离线"
                    : a.at_risk
                      ? t("quota.atRisk")
                      : a.egress_block
                        ? "出口异常"
                        : !a.status.logged_in
                          ? t("quota.unlogged")
                          : a.status.limit_reached || used >= 100
                            ? "已耗尽"
                            : top
                              ? `已用 ${used}%`
                              : "充足";
                  const reset = top?.resets_at ? resetText(top.resets_at) : undefined;
                  const vendor = vendorLabel(a.account.provider, providerMeta[a.account.provider]);
                  const cleaned = cleanAccountLabel(a.account.label || a.account.id, g.isThisMachine);
                  const isDefaultLabel =
                    !cleaned ||
                    cleaned.toLowerCase() === vendor.toLowerCase() ||
                    cleaned.toLowerCase() === `${vendor.toLowerCase()} 登录` ||
                    cleaned.toLowerCase() === `本机 ${vendor.toLowerCase()} 登录` ||
                    cleaned.toLowerCase() === a.account.provider.toLowerCase();
                  const showSub = (g.providerCounts.get(a.account.provider) ?? 0) > 1 || !isDefaultLabel;
                  const rowLabel = showSub ? `${vendor} · ${cleaned}` : vendor;
                  return (
                    <div key={`${a.node ?? "local"}:${a.account.id}`} className={"quota-peek-item" + (unavailable ? " is-down" : "")}>
                      <div className="quota-peek-row">
                        <span className={`dot ${tone}`} aria-hidden="true" />
                        <VendorMark plugin={a.account.provider} size={12} />
                        <span className="quota-peek-name" title={`${g.name} · ${rowLabel}`}>
                          {rowLabel}
                        </span>
                        <span className={`quota-peek-val ${tone}`}>{statusLabel}</span>
                      </div>
                      {(a.agents.length > 0 || reset) && (
                        <div className="quota-peek-sub">
                          {a.agents.length > 0 && (
                            <span className="quota-peek-agents">{a.agents.map((ag) => `@${ag}`).join(" ")}</span>
                          )}
                          {reset && <span className="quota-peek-reset">{reset}</span>}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * The installed GUI found a development hub (`hub start` from `target/`) where its own should
 * run: it leaves it alone, so say so, or the page and the backend quietly disagree on version.
 * In remote mode none of this applies: the hub is elsewhere and the GUI never manages it.
 */
function DevHubNotice() {
  const status = useConnectionStatus();
  const connection = useConnectionState();
  const remote = connection?.mode === "remote";
  const [dev, setDev] = useState<DevHub | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (status === "connected" && !remote) window.crossagents?.devHub?.().then(setDev, () => {});
  }, [status, remote]);
  if (!dev || remote) return null;
  const switchHub = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await window.crossagents?.useShippedHub?.();
      setDev((await window.crossagents?.devHub?.()) ?? null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="dev-hub" title={t("hub.devTitle", { exe: dev.exe })}>
      <span>{t("hub.dev", { shipped: dev.shipped })}</span>
      {error && <span className="err">{error}</span>}
      <button className="link" disabled={busy} onClick={switchHub}>
        {busy ? t("hub.switching") : t("hub.useShipped")}
      </button>
    </div>
  );
}

/**
 * A hub built before `HubInfo.features`: its entries would just be missing, so say which — and
 * that the version is what says so, since 0.2.6 already has some of them — and how to get the
 * rest. Reloading reconnects and asks `/v1/info` again, which is also how a refused entry gets
 * another try.
 */
function OldHubNotice() {
  const features = useHubFeatures();
  const hidden = hiddenByHub(features);
  if (features.listed !== null || !hidden.length) return null;
  const names = hidden.map((f) => FEATURE_LABELS[f]).join("、");
  const version = features.version ?? "未知";
  return (
    <div
      className="dev-hub"
      title={`旧版 hub 的 /v1/info 不带功能清单，按版本 ${version} 推断这些入口不可用：${names}。换成同一版本的新 hub 后会自己出现。`}
    >
      <span>旧版 hub：按版本推断 {names} 不可用</span>
      <button className="link" onClick={() => window.location.reload()}>
        重新连接
      </button>
    </div>
  );
}

/**
 * A machine and the workspaces on it: the centre hub machine plus any connected (or known
 * offline) remote execution nodes. Folding is remembered per machine; hovering offers `+`
 * to start a new Chat directly on that machine.
 */
function Machine({
  machine,
  node,
  searching,
  children,
}: {
  machine: SidebarMachine;
  node?: RemoteNodeInfo;
  searching: boolean;
  children: ReactNode;
}) {
  const isCentre = machine.key === CENTRE_MACHINE;
  const state = useConnectionState();
  const status = useConnectionStatus();
  const [info, setInfo] = useState<HubInfo>();
  useEffect(() => {
    if (isCentre && status === "connected") api.info().then(setInfo, () => {});
  }, [isCentre, status, state?.mode]);
  const collapsed = useCollapsed();
  const foldKey = machineFoldKey(machine.key);
  const closed = groupClosed(collapsed, foldKey, searching);

  if (!isCentre) {
    const online = node?.online ?? false;
    const os = normalizeNodeOs(node?.os);
    const name = node?.name || machine.key;
    const isSelf = isThisMachineNode(node, state);
    const installed = (node?.plugins ?? []).filter((p) => p.installed).map((p) => vendorLabel(p.name));
    const title = [
      node?.hostname && node.hostname !== name ? `${name} (${node.hostname})` : name,
      isSelf ? "本机" : undefined,
      online ? "执行节点在线" : "执行节点离线，客户端仍可查看中心的对话",
      node?.os && node.os !== "unknown" ? (node.arch ? `${node.os}/${node.arch}` : node.os) : undefined,
      // `installed` is only that the CLI was found; the account may still be signed out.
      installed.length ? `已发现 CLI: ${installed.join(", ")}` : undefined,
      node?.default_cwd || undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <section className="group machine">
        <div className="group-head machine-head">
          <button
            className="icon-btn"
            aria-label={`${closed ? "展开" : "折叠"}机器 ${name}`}
            aria-expanded={!closed}
            disabled={searching}
            onClick={() => toggleCollapsed(foldKey)}
          >
            <Icon name={closed ? "chevronRight" : "chevron"} size={13} />
          </button>
          <a className={`machine-name conn-where ${online ? "ok" : "muted"}`} href="#/settings/devices" title={title}>
            <OsIcon os={os} size={14} />
            <span className="text">{name}</span>
            {isSelf && <span className="machine-via is-self">本机</span>}
            {!online && <span className="machine-via">节点离线</span>}
            <span className={`dot ${online ? "ok" : "off"}`} />
          </a>
          {online && (
            <a
              className="icon-btn machine-add"
              href="#/"
              onClick={() => {
                selectNode(machine.key);
                selectWorkspace("");
                startNew("chat");
              }}
              title={`在 ${name} 上新建会话`}
              aria-label={`在 ${name} 上新建会话`}
            >
              <Icon name="plus" size={13} />
            </a>
          )}
        </div>
        {!closed && <div className="machine-body">{children}</div>}
      </section>
    );
  }

  // A plain browser tab has no connection bridge: the mark then follows the hub connection alone.
  const words = state ? markWords(state) : undefined;
  const tone = words?.tone ?? (status === "connected" ? "ok" : status === "connecting" ? "warn" : "danger");
  const host = info?.machine?.hostname;
  const remote = state?.mode === "remote";
  const name = host || (remote ? (state?.remote?.target.host || words?.text || "远程中心") : undefined) || "本机";
  const title = [host, remote ? "远程中心（Hub 所在机器）" : undefined, words?.title ?? (status === "connected" ? "已连接" : "未连接")].filter(Boolean).join(" · ");
  return (
    <section className="group machine">
      <div className="group-head machine-head">
        <button
          className="icon-btn"
          aria-label={`${closed ? "展开" : "折叠"}机器 ${name}`}
          aria-expanded={!closed}
          disabled={searching}
          onClick={() => toggleCollapsed(foldKey)}
        >
          <Icon name={closed ? "chevronRight" : "chevron"} size={13} />
        </button>
        <a className={`machine-name conn-where ${tone}`} href="#/settings/connection" title={title}>
          <OsIcon os={info?.machine?.os} size={14} />
          {words?.route ? (
            <span className="machine-route">
              <span className="text">{name}</span>
              <span className="machine-via" data-role="sidebar-path">{words.route}</span>
            </span>
          ) : <span className="text">{name}</span>}
          {remote && <span className="machine-via">中心</span>}
          <span className={`dot ${tone === "muted" ? "off" : tone}`} />
        </a>
        <a
          className="icon-btn machine-add"
          href="#/"
          onClick={() => {
            selectNode("");
            selectWorkspace("");
            startNew("chat");
          }}
          title={`在 ${name} 上新建会话`}
          aria-label={`在 ${name} 上新建会话`}
        >
          <Icon name="plus" size={13} />
        </a>
      </div>
      {!closed && <div className="machine-body">{children}</div>}
    </section>
  );
}

/** Keep the download available in Settings → About after the banner is dismissed. */
function UpdateNotice() {
  const [state] = useUpdateState();
  const ui = useUiUpdate();
  const [later, setLater] = useState<string>();
  const ready = state?.state === "ready";
  const version = ready ? state.version : ui && `ui:${ui.id}`;
  if (!version || later === version) return null;
  return (
    <div className="update-ready">
      <span className="update-text">{ready ? `${state.version} 已下载` : "界面更新已就绪"}</span>
      <div className="update-actions">
        <button className="link" onClick={() => setLater(version)} title="稍后可在「设置 → 关于」中更新">稍后</button>
        <button className="primary small" disabled={ui?.applying} onClick={ready ? requestRestart : ui?.apply}>
          {ready ? "重启并安装" : ui?.applying ? "正在应用…" : "立即应用"}
        </button>
      </div>
      {!ready && ui?.message && <span role="status">{ui.message}</span>}
    </div>
  );
}
