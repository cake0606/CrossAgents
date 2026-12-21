// Tmux-inspired Focus Mode top status bar, quick session picker, off-focus urgent guard,
// and global Vim/tmux Alt-key keyboard controller.

import { useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import type { Agent } from "@bindings/Agent";
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  Columns2,
  Crosshair,
  HelpCircle,
  Maximize2,
  Minimize2,
  Plus,
  Search,
  X,
} from "lucide-react";
import { deliveryOf, useUnread } from "./activity";
import { useRunTree } from "./App";
import { Avatar, displayName, useAgents } from "./components";
import {
  FOCUS_SHORTCUTS,
  clearFocusToast,
  currentFocusedSession,
  currentPaneSlot,
  cycleActivePane,
  exitFocusMode,
  flipActivePair,
  focusNow,
  focusPaneSide,
  isInTerminal,
  jumpToNextAttention,
  openFocusedId,
  openFocusedIndex,
  removeFromFocus,
  reorderFocus,
  swapSplitPanes,
  toggleFocusMode,
  toggleInFocus,
  togglePaneZoom,
  toggleVerticalSplit,
  useFocus,
} from "./focus";
import { agentHasRunningJobs, useRunningJobs } from "./jobs";
import { todoItems } from "./lib/todos";
import { focusedOf, useLayout } from "./panes";
import { useQuestions } from "./questions";
import { wsName, homeOf, isChat } from "./workspace";
import "./focus.css";

const DIGIT_CODES = ["Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7", "Digit8", "Digit9"];

/** Short readable label for a session inside the compact FocusBar tab. */
function shortLabel(agent: Agent): string {
  return agent.topic?.trim() || displayName(agent);
}

/**
 * Always-mounted host in efficiency mode: handles Vim/tmux Alt shortcuts and renders the top
 * FocusBar when Focus Mode is active (plus transient toast feedback).
 */
export function FocusBar({ route }: { route: string[] }) {
  const focus = useFocus();
  const agentsData = useAgents();
  const tree = useRunTree();
  const questions = useQuestions();
  const unread = useUnread();
  const runningJobs = useRunningJobs();
  const { state: panes, focus: paneFocus } = useLayout();

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  const [urgentOpen, setUrgentOpen] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; after: boolean } | null>(null);
  const pickerInputRef = useRef<HTMLInputElement>(null);

  const activeAgents = useMemo(
    () => (agentsData.data ?? []).filter((a) => !a.archived_at),
    [agentsData.data],
  );
  const agentById = useMemo(() => new Map(activeAgents.map((a) => [a.id, a])), [activeAgents]);
  const validIdSet = useMemo(() => new Set(activeAgents.map((a) => a.id)), [activeAgents]);

  const runs = tree.data ?? [];
  const todos = useMemo(
    () => todoItems({ items: questions.data?.items ?? [], runs, now: Date.now() }),
    [questions.data, runs],
  );
  const waitingSet = useMemo(() => new Set(todos.map((item) => item.agent)), [todos]);

  const isRunning = (a: Agent) => {
    if (agentHasRunningJobs(a.id)) return true;
    const d = deliveryOf(a.id)?.state;
    return d ? d !== "idle" : a.status === "running";
  };

  const priorityOf = (id: string): number => {
    const a = agentById.get(id);
    if (!a) return 0;
    if (waitingSet.has(id) || a.status === "error" || unread[id]?.kind === "error") return 3;
    if (unread[id]?.kind === "done") return 2;
    return 0;
  };

  // Keep refs fresh for the single window keydown listener.
  const latestRef = useRef({ validIdSet, agentById, priorityOf });
  latestRef.current = { validIdSet, agentById, priorityOf };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (isInTerminal(e.target)) return;

      const code = e.code;
      const { validIdSet: valid, agentById: byId, priorityOf: getPriority } = latestRef.current;
      const cur = focusNow();

      if (code === "KeyF") {
        e.preventDefault();
        toggleFocusMode(valid);
        return;
      }

      if (code === "KeyA") {
        const activeId = currentFocusedSession();
        if (!activeId) return;
        e.preventDefault();
        const a = byId.get(activeId);
        toggleInFocus(activeId, a ? shortLabel(a) : undefined);
        return;
      }

      const slot = currentPaneSlot();
      const hasSplit = !!(slot.primary && slot.beside);
      const focusEnabled = cur.active || cur.ids.length > 0;

      if (code === "KeyH" && (hasSplit || cur.zoomBackup || cur.active)) {
        e.preventDefault();
        focusPaneSide("primary");
        return;
      }
      if (code === "KeyL" && (hasSplit || cur.zoomBackup || cur.active)) {
        e.preventDefault();
        focusPaneSide("beside");
        return;
      }
      if (code === "KeyZ" && (hasSplit || cur.zoomBackup || cur.active)) {
        e.preventDefault();
        togglePaneZoom();
        return;
      }
      if (code === "KeyS" && (hasSplit || cur.active)) {
        e.preventDefault();
        swapSplitPanes();
        return;
      }

      if (!focusEnabled) return;

      const digitIdx = DIGIT_CODES.indexOf(code);
      if (digitIdx !== -1) {
        if (digitIdx < cur.ids.filter((id) => valid.has(id)).length) {
          e.preventDefault();
          openFocusedIndex(digitIdx, valid);
        }
        return;
      }
      if (code === "KeyJ") {
        e.preventDefault();
        cycleActivePane(1, valid);
        return;
      }
      if (code === "KeyK") {
        e.preventDefault();
        cycleActivePane(-1, valid);
        return;
      }
      if (code === "KeyV") {
        e.preventDefault();
        toggleVerticalSplit(valid);
        return;
      }
      if (code === "KeyW") {
        e.preventDefault();
        flipActivePair(valid);
        return;
      }
      if (code === "KeyN") {
        e.preventDefault();
        jumpToNextAttention(getPriority, valid);
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  useEffect(() => {
    if (!pickerOpen) return;
    requestAnimationFrame(() => pickerInputRef.current?.focus());
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setPickerOpen(false);
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [pickerOpen]);

  useEffect(() => {
    if (!helpOpen && !urgentOpen) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setHelpOpen(false);
        setUrgentOpen(false);
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [helpOpen, urgentOpen]);

  const primaryId = route[0] === "s" && route[1] ? route[1] : null;
  const besideId = primaryId && panes.beside && panes.beside !== primaryId ? panes.beside : null;
  const activePaneId = primaryId ? focusedOf(primaryId, besideId, paneFocus) : null;
  const isSplit = !!(primaryId && besideId);

  const focusedAgents = useMemo(
    () => focus.ids.map((id) => agentById.get(id)).filter((a): a is NonNullable<typeof a> => !!a),
    [focus.ids, agentById],
  );
  const focusedSet = useMemo(() => new Set(focusedAgents.map((a) => a.id)), [focusedAgents]);

  // Off-focus sessions that urgently need human action or errored, so Focus Mode stays safe.
  const offFocusUrgent = useMemo(
    () =>
      activeAgents.filter(
        (a) =>
          !focusedSet.has(a.id) &&
          (waitingSet.has(a.id) || a.status === "error" || unread[a.id]?.kind === "error"),
      ),
    [activeAgents, focusedSet, waitingSet, unread],
  );

  // Picker candidates: focused first, then waiting/running, then newest.
  const pickerAgents = useMemo(() => {
    const q = pickerQuery.trim().toLocaleLowerCase();
    const list = activeAgents.filter((a) => {
      if (!q) return true;
      const proj = isChat(a) ? "" : wsName(homeOf(a));
      return [a.topic, a.name, a.model, proj].some((s) => s?.toLocaleLowerCase().includes(q));
    });
    return list.sort((a, b) => {
      const score = (x: Agent) =>
        (focusedSet.has(x.id) ? 4 : 0) +
        (waitingSet.has(x.id) || x.status === "error" ? 2 : 0) +
        (isRunning(x) ? 1 : 0);
      const diff = score(b) - score(a);
      if (diff) return diff;
      return b.created_at.localeCompare(a.created_at);
    });
  }, [activeAgents, pickerQuery, focusedSet, waitingSet, runningJobs]);

  const toastEl = focus.toast ? (
    <div className="focus-toast" role="status" onClick={clearFocusToast}>
      <Crosshair size={12} />
      <span>{focus.toast}</span>
    </div>
  ) : null;

  if (!focus.active) return toastEl;

  return (
    <>
      <div className="focus-bar" role="region" aria-label="聚焦工作栏">
        <button
          type="button"
          className={`focus-badge ${helpOpen ? "on" : ""}`}
          onClick={() => {
            setHelpOpen((v) => !v);
            setPickerOpen(false);
            setUrgentOpen(false);
          }}
          title="聚焦模式快捷键说明（Alt+F 开关）"
        >
          <Crosshair size={12} />
          <span>FOCUS</span>
        </button>

        <div className="focus-tabs" role="tablist" aria-label="置顶聚焦会话列表">
          {focusedAgents.length === 0 && (
            <span className="focus-empty-hint">还没有置顶会话 · 点右侧 + 置顶，或在任意会话按 Alt+A 置顶</span>
          )}
          {focusedAgents.map((agent, idx) => {
            const isPrimary = agent.id === primaryId;
            const isBeside = agent.id === besideId;
            const isActivePane = agent.id === activePaneId;
            const paneTag = isSplit ? (isPrimary ? "L" : isBeside ? "R" : null) : isPrimary ? "●" : null;
            const running = isRunning(agent);
            const waiting = waitingSet.has(agent.id);
            const err = agent.status === "error" || unread[agent.id]?.kind === "error";
            const fresh = unread[agent.id]?.kind === "done";
            const dotClass = err ? "danger" : waiting ? "warn" : running ? "live" : fresh ? "fresh" : "";
            const label = shortLabel(agent);
            const isDropBefore = dropTarget?.id === agent.id && !dropTarget.after;
            const isDropAfter = dropTarget?.id === agent.id && dropTarget.after;

            return (
              <div
                key={agent.id}
                role="tab"
                aria-selected={isActivePane}
                draggable
                onDragStart={(e: ReactDragEvent<HTMLDivElement>) => {
                  setDragId(agent.id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", agent.id);
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setDropTarget(null);
                }}
                onDragOver={(e: ReactDragEvent<HTMLDivElement>) => {
                  if (!dragId || dragId === agent.id) return;
                  e.preventDefault();
                  const rect = e.currentTarget.getBoundingClientRect();
                  setDropTarget({ id: agent.id, after: e.clientX > rect.left + rect.width / 2 });
                }}
                onDragLeave={() => setDropTarget((cur) => (cur?.id === agent.id ? null : cur))}
                onDrop={(e: ReactDragEvent<HTMLDivElement>) => {
                  if (!dragId || dragId === agent.id) return;
                  e.preventDefault();
                  const rect = e.currentTarget.getBoundingClientRect();
                  const after = e.clientX > rect.left + rect.width / 2;
                  reorderFocus(dragId, agent.id, after);
                  setDragId(null);
                  setDropTarget(null);
                }}
                className={[
                  "focus-tab",
                  isPrimary || isBeside ? "visible" : "",
                  isActivePane ? "active" : "",
                  dragId === agent.id ? "dragging" : "",
                  isDropBefore ? "drop-before" : "",
                  isDropAfter ? "drop-after" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                title={`${idx < 9 ? `Alt+${idx + 1} · ` : ""}${label}\n单击：在当前栏打开（已显示则跳焦点）\nShift+单击：在另一栏打开\n中键：取消置顶`}
                onClick={(e) => {
                  openFocusedId(agent.id, e.shiftKey || e.ctrlKey || e.metaKey);
                }}
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) removeFromFocus(agent.id);
                }}
              >
                {idx < 9 && <span className="focus-slot">{idx + 1}</span>}
                {paneTag && <span className={`focus-pane-tag ${isActivePane ? "on" : ""}`}>{paneTag}</span>}
                <Avatar agent={agent} size={15} />
                <span className="focus-tab-title">{label}</span>
                {dotClass && <span className={`focus-dot ${dotClass}`} aria-hidden="true" />}
                <button
                  type="button"
                  className="focus-tab-x"
                  title="取消置顶（移出聚焦栏，不归档）"
                  aria-label={`取消置顶 ${label}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    removeFromFocus(agent.id);
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>

        <div className="focus-actions">
          {offFocusUrgent.length > 0 && (
            <button
              type="button"
              className={`focus-urgent-pill ${urgentOpen ? "on" : ""}`}
              onClick={() => {
                setUrgentOpen((v) => !v);
                setPickerOpen(false);
                setHelpOpen(false);
              }}
              title="未置顶的会话中还有等你处理或出错的项"
            >
              <AlertTriangle size={12} />
              <span>其他 {offFocusUrgent.length}</span>
            </button>
          )}

          <button
            type="button"
            className={`focus-icon-btn ${pickerOpen ? "on" : ""}`}
            onClick={() => {
              setPickerOpen((v) => !v);
              setHelpOpen(false);
              setUrgentOpen(false);
              setPickerQuery("");
            }}
            title="管理置顶会话（添加 / 取消置顶）"
            aria-label="管理置顶会话"
          >
            <Plus size={14} />
          </button>

          <button
            type="button"
            className={`focus-icon-btn ${isSplit ? "on" : ""}`}
            onClick={() => toggleVerticalSplit(validIdSet)}
            title={isSplit ? "关闭双栏（Alt+V）" : "开启左右双栏（Alt+V）"}
            aria-label="切换双栏"
          >
            <Columns2 size={13} />
          </button>

          {isSplit && (
            <button
              type="button"
              className="focus-icon-btn"
              onClick={() => swapSplitPanes()}
              title="左右两栏互换位置（Alt+S）"
              aria-label="左右互换"
            >
              <ArrowLeftRight size={13} />
            </button>
          )}

          {(isSplit || focus.zoomBackup) && (
            <button
              type="button"
              className={`focus-icon-btn ${!isSplit && focus.zoomBackup ? "on" : ""}`}
              onClick={() => togglePaneZoom()}
              title={!isSplit && focus.zoomBackup ? "恢复双栏（Alt+Z）" : "放大当前栏（Alt+Z）"}
              aria-label="放大或恢复当前栏"
            >
              {!isSplit && focus.zoomBackup ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          )}

          <button
            type="button"
            className={`focus-icon-btn ${helpOpen ? "on" : ""}`}
            onClick={() => {
              setHelpOpen((v) => !v);
              setPickerOpen(false);
              setUrgentOpen(false);
            }}
            title="Vim / tmux 快捷键速查"
            aria-label="快捷键速查"
          >
            <HelpCircle size={13} />
          </button>

          <button
            type="button"
            className="focus-exit-btn"
            onClick={exitFocusMode}
            title="退出聚焦模式并恢复侧栏（Alt+F）"
          >
            退出
          </button>
        </div>
      </div>

      {pickerOpen && (
        <>
          <div className="focus-pop-scrim" onClick={() => setPickerOpen(false)} />
          <div className="focus-popover focus-picker" role="dialog" aria-label="管理置顶会话">
            <div className="focus-picker-search">
              <Search size={13} />
              <input
                ref={pickerInputRef}
                value={pickerQuery}
                onChange={(e) => setPickerQuery(e.target.value)}
                placeholder="搜索会话置顶 / 取消置顶…"
              />
              {pickerQuery && (
                <button type="button" className="focus-icon-btn" onClick={() => setPickerQuery("")} aria-label="清空">
                  <X size={12} />
                </button>
              )}
            </div>
            <div className="focus-picker-list">
              {pickerAgents.length === 0 && <div className="focus-picker-empty">没有匹配的活跃会话</div>}
              {pickerAgents.map((agent) => {
                const picked = focusedSet.has(agent.id);
                const proj = isChat(agent) ? "独立对话" : wsName(homeOf(agent));
                const running = isRunning(agent);
                const waiting = waitingSet.has(agent.id);
                const err = agent.status === "error" || unread[agent.id]?.kind === "error";
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className={`focus-picker-row ${picked ? "picked" : ""}`}
                    onClick={() => toggleInFocus(agent.id, shortLabel(agent))}
                  >
                    <span className={`focus-picker-check ${picked ? "on" : ""}`}>
                      {picked && <Check size={11} />}
                    </span>
                    <Avatar agent={agent} size={18} />
                    <span className="focus-picker-info">
                      <span className="focus-picker-title">{shortLabel(agent)}</span>
                      <span className="focus-picker-meta">
                        {proj}
                        {agent.model ? ` · ${agent.model}` : ""}
                      </span>
                    </span>
                    {(err || waiting || running) && (
                      <span className={`focus-dot ${err ? "danger" : waiting ? "warn" : "live"}`} />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}

      {urgentOpen && (
        <>
          <div className="focus-pop-scrim" onClick={() => setUrgentOpen(false)} />
          <div className="focus-popover focus-urgent-pop" role="dialog" aria-label="未置顶待处理会话">
            <div className="focus-pop-head">
              <strong>未置顶的待处理会话</strong>
              <span className="muted tiny">{offFocusUrgent.length} 项</span>
            </div>
            <div className="focus-picker-list">
              {offFocusUrgent.map((agent) => {
                const err = agent.status === "error" || unread[agent.id]?.kind === "error";
                return (
                  <div key={agent.id} className="focus-urgent-row">
                    <button
                      type="button"
                      className="focus-urgent-jump"
                      onClick={() => {
                        openFocusedId(agent.id, false);
                        setUrgentOpen(false);
                      }}
                    >
                      <Avatar agent={agent} size={18} />
                      <span className="focus-picker-info">
                        <span className="focus-picker-title">{shortLabel(agent)}</span>
                        <span className="focus-picker-meta">{err ? "出错" : "等你处理"}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="focus-urgent-add"
                      onClick={() => {
                        toggleInFocus(agent.id, shortLabel(agent));
                        openFocusedId(agent.id, false);
                        setUrgentOpen(false);
                      }}
                    >
                      置顶并查看
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      {helpOpen && (
        <>
          <div className="focus-pop-scrim" onClick={() => setHelpOpen(false)} />
          <div className="focus-popover focus-help-pop" role="dialog" aria-label="聚焦模式快捷键">
            <div className="focus-pop-head">
              <strong>聚焦模式 · Vim / tmux 快捷键</strong>
              <span className="muted tiny">内置终端内自动放行</span>
            </div>
            <dl className="focus-keys-list">
              {FOCUS_SHORTCUTS.map(([keys, desc]) => (
                <div key={keys} className="focus-key-row">
                  <dt>
                    <kbd>{keys}</kbd>
                  </dt>
                  <dd>{desc}</dd>
                </div>
              ))}
            </dl>
          </div>
        </>
      )}

      {toastEl}
    </>
  );
}
