// Global Cmd/Ctrl+K Command Palette: jump to any session, pin/unpin, switch projects,
// run focus/layout/theme/window actions, or navigate anywhere without leaving the keyboard.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Agent } from "@bindings/Agent";
import {
  ArrowLeftRight,
  BarChart3,
  BookOpen,
  CheckCheck,
  Columns2,
  Compass,
  Crosshair,
  Folder,
  GitBranch,
  GitFork,
  Home,
  LayoutPanelLeft,
  Maximize2,
  MessageSquarePlus,
  Moon,
  PanelRight,
  Pin,
  Puzzle,
  RotateCw,
  Search,
  Settings,
  Sparkles,
  Sun,
  SunMoon,
  Terminal,
  Users,
  X,
} from "lucide-react";
import { deliveryOf, markAllSeen, useUnread } from "./activity";
import { api, errorText } from "./api";
import { useRunTree } from "./App";
import { Avatar, displayName, useAgents } from "./components";
import {
  currentFocusedSession,
  flashFocusToast,
  jumpToNextAttention,
  openFocusedId,
  swapSplitPanes,
  toggleFocusMode,
  toggleInFocus,
  togglePaneZoom,
  toggleVerticalSplit,
  useFocus,
} from "./focus";
import { agentHasRunningJobs, useRunningJobs } from "./jobs";
import { sessionNumber } from "./lib/agentName";
import {
  GROUP_LABELS,
  applyPaletteScope,
  filterPaletteItems,
  type PaletteGroup,
  type PaletteItem,
  type PaletteScope,
} from "./lib/commandPalette";
import { useFeatureSupport } from "./lib/features";
import { isImeEvent } from "./lib/ime";
import { shortcut, shortcutPlatform } from "./lib/shortcuts";
import { MODES, setTheme, useTheme } from "./lib/theme";
import { todoItems } from "./lib/todos";
import { requestRestart } from "./lib/updates";
import { startNew } from "./menubar";
import { openBeside } from "./panes";
import { useQuestions } from "./questions";
import { toggleRail, useRail } from "./rail";
import { isSidebarHidden, toggleSidebar } from "./titlebar";
import { setWindowMode } from "./windowMode";
import { homeOf, isChat, selectWorkspace, useWorkspaces, wsName } from "./workspace";
import "./commandPalette.css";

// ---- External open/close store so any shortcut, menu, or button can summon the palette ----

type PaletteStore = {
  open: boolean;
  seed: string;
  seq: number;
};

let store: PaletteStore = { open: false, seed: "", seq: 0 };
const listeners = new Set<() => void>();

function emit(next: PaletteStore) {
  store = next;
  listeners.forEach((l) => l());
}

export function openCommandPalette(initialQuery = "") {
  emit({ open: true, seed: initialQuery, seq: store.seq + 1 });
}

export function closeCommandPalette() {
  if (!store.open) return;
  emit({ ...store, open: false });
}

export function toggleCommandPalette(initialQuery = "") {
  if (store.open) closeCommandPalette();
  else openCommandPalette(initialQuery);
}

function usePaletteStore(): PaletteStore {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => store,
  );
}

// ---- Palette entry model -----------------------------------------------------------------

type Entry = PaletteItem & {
  icon: ReactNode;
  keys?: string;
  badge?: ReactNode;
  dot?: "live" | "warn" | "danger" | "fresh";
  /** For session items: allows inline pin/unpin without leaving the palette. */
  sessionAgent?: Agent;
  /** Primary action (Enter / click). */
  run: () => void;
  /** Optional secondary action (Shift+Enter), e.g. open session beside or start chat in project. */
  runAlt?: () => void;
  altLabel?: string;
};

const SCOPES: { id: PaletteScope; label: string; prefix: string }[] = [
  { id: "all", label: "全部", prefix: "" },
  { id: "sessions", label: "会话", prefix: "@" },
  { id: "commands", label: "命令", prefix: ">" },
  { id: "projects", label: "项目", prefix: "#" },
];

function shortLabel(agent: Agent): string {
  return agent.topic?.trim() || displayName(agent);
}

export function CommandPalette({ onToggleTerminal }: { onToggleTerminal: () => void }) {
  const state = usePaletteStore();
  if (!state.open) return null;
  return <CommandPaletteDialog key={state.seq} initialQuery={state.seed} onToggleTerminal={onToggleTerminal} />;
}

function CommandPaletteDialog({
  initialQuery,
  onToggleTerminal,
}: {
  initialQuery: string;
  onToggleTerminal: () => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const agentsData = useAgents();
  const { list: workspaces } = useWorkspaces();
  const tree = useRunTree();
  const questions = useQuestions();
  const unread = useUnread();
  const runningJobs = useRunningJobs();
  const focus = useFocus();
  const theme = useTheme();
  const rail = useRail();
  const git = useFeatureSupport("git");
  const lessons = useFeatureSupport("lessons");
  const work = useFeatureSupport("work");

  const activeAgents = useMemo(
    () => (agentsData.data ?? []).filter((a) => !a.archived_at),
    [agentsData.data],
  );
  const agentById = useMemo(() => new Map(activeAgents.map((a) => [a.id, a])), [activeAgents]);
  const validIdSet = useMemo(() => new Set(activeAgents.map((a) => a.id)), [activeAgents]);
  const pinIndexMap = useMemo(() => new Map(focus.ids.map((id, i) => [id, i])), [focus.ids]);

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

  const currentId = currentFocusedSession();
  const currentAgent = currentId ? agentById.get(currentId) : undefined;
  const doneUnreadCount = Object.values(unread).filter((u) => u.kind === "done").length;

  const allEntries = useMemo<Entry[]>(() => {
    const out: Entry[] = [];

    // 1. Context-aware commands for the active session.
    if (currentAgent) {
      const isPinned = pinIndexMap.has(currentAgent.id);
      const label = shortLabel(currentAgent);
      out.push({
        id: "ctx:pin",
        group: "context",
        title: isPinned ? `取消置顶「${label}」` : `置顶当前会话「${label}」`,
        subtitle: "与聚焦模式共用同一份列表",
        keywords: ["pin", "unpin", "focus", "置顶", "取消置顶", "聚焦"],
        priority: 100,
        keys: "Alt+A",
        icon: <Pin size={15} />,
        run: () => {
          toggleInFocus(currentAgent.id, label);
          closeCommandPalette();
        },
      });
      if (!isChat(currentAgent) && homeOf(currentAgent) && (!git.known || (git.show && !git.disabled))) {
        const repoPath = homeOf(currentAgent);
        out.push({
          id: "ctx:git",
          group: "context",
          title: `查看当前项目 Git：${wsName(repoPath)}`,
          subtitle: repoPath,
          keywords: ["git", "diff", "branch", "commit", "仓库", "分支"],
          priority: 80,
          icon: <GitBranch size={15} />,
          run: () => {
            closeCommandPalette();
            window.location.hash = `/git/${encodeURIComponent(repoPath)}`;
          },
        });
      }
      out.push({
        id: "ctx:resume",
        group: "context",
        title: `复制「${label}」的终端恢复命令`,
        subtitle: currentAgent.name,
        keywords: ["resume", "cli", "terminal", "copy", "恢复", "终端", "复制"],
        priority: 60,
        hiddenWhenEmpty: true,
        icon: <Terminal size={15} />,
        run: () => {
          closeCommandPalette();
          void api
            .resumeCommand(currentAgent.id)
            .then(async (res) => {
              if (res.command) {
                await navigator.clipboard.writeText(res.command);
                flashFocusToast(`已复制 ${displayName(currentAgent)} 的终端恢复命令`);
              } else {
                flashFocusToast(res.unavailable ?? "这个会话暂时没有终端恢复命令");
              }
            })
            .catch((err) => flashFocusToast(errorText(err)));
        },
      });
    }

    // 2. Sessions (pinned first, then waiting/error, running, fresh, newest).
    const sortedAgents = [...activeAgents].sort((a, b) => {
      const pa = pinIndexMap.get(a.id);
      const pb = pinIndexMap.get(b.id);
      if (pa !== undefined || pb !== undefined) {
        if (pa === undefined) return 1;
        if (pb === undefined) return -1;
        return pa - pb;
      }
      const rank = (x: Agent) =>
        (waitingSet.has(x.id) || x.status === "error" || unread[x.id]?.kind === "error" ? 4 : 0) +
        (isRunning(x) ? 2 : 0) +
        (unread[x.id]?.kind === "done" ? 1 : 0);
      const diff = rank(b) - rank(a);
      if (diff) return diff;
      return b.created_at.localeCompare(a.created_at);
    });

    sortedAgents.forEach((agent, idx) => {
      const label = shortLabel(agent);
      const proj = isChat(agent) ? "独立对话" : wsName(homeOf(agent));
      const num = sessionNumber(agent.name, agent.name_source);
      const pinIdx = pinIndexMap.get(agent.id);
      const running = isRunning(agent);
      const waiting = waitingSet.has(agent.id);
      const err = agent.status === "error" || unread[agent.id]?.kind === "error";
      const fresh = unread[agent.id]?.kind === "done";
      const dot: Entry["dot"] = err ? "danger" : waiting ? "warn" : running ? "live" : fresh ? "fresh" : undefined;
      const statusWord = err ? "出错" : waiting ? "等你处理" : running ? "运行中" : fresh ? "有新回复" : "";
      const subParts = [proj, agent.model, statusWord].filter(Boolean);
      const branch = (agent.config as Record<string, unknown> | null)?.worktree_branch;

      out.push({
        id: `s:${agent.id}`,
        group: "sessions",
        title: label,
        subtitle: subParts.join(" · "),
        keywords: [
          agent.name,
          num ?? "",
          proj,
          agent.model ?? "",
          agent.plugin,
          typeof branch === "string" ? branch : "",
          pinIdx !== undefined ? "pinned 置顶 聚焦" : "",
        ].filter(Boolean),
        priority: Math.max(0, 60 - idx) + (pinIdx !== undefined ? 40 : 0),
        icon: <Avatar agent={agent} size={20} />,
        dot,
        sessionAgent: agent,
        badge:
          pinIdx !== undefined ? (
            <span className="cp-pin-badge" title={pinIdx < 9 ? `置顶 #${pinIdx + 1}（Alt+${pinIdx + 1}）` : "已置顶"}>
              <Pin size={10} />
              {pinIdx < 9 && <span>{pinIdx + 1}</span>}
            </span>
          ) : undefined,
        run: () => {
          closeCommandPalette();
          if (focus.active) {
            openFocusedId(agent.id, false);
          } else {
            window.location.hash = `/s/${encodeURIComponent(agent.id)}`;
          }
        },
        runAlt: () => {
          closeCommandPalette();
          if (focus.active) {
            openFocusedId(agent.id, true);
          } else {
            openBeside(agent.id);
          }
        },
        altLabel: "分栏打开",
      });
    });

    // 3. Global commands.
    out.push(
      {
        id: "cmd:focus",
        group: "commands",
        title: focus.active ? "退出聚焦模式" : "进入聚焦模式（查看置顶会话）",
        subtitle: focus.active ? "恢复侧栏布局" : `当前已置顶 ${focus.ids.filter((id) => validIdSet.has(id)).length} 个会话`,
        keywords: ["focus", "zen", "tmux", "聚焦", "专注", "置顶"],
        priority: 95,
        keys: "Alt+F",
        icon: <Crosshair size={15} />,
        run: () => {
          closeCommandPalette();
          toggleFocusMode(validIdSet);
        },
      },
      {
        id: "cmd:new-chat",
        group: "commands",
        title: "新建对话",
        subtitle: "开启一个新的 Agent 会话",
        keywords: ["new", "chat", "session", "create", "新建", "对话", "会话"],
        priority: 90,
        keys: "Ctrl+N",
        icon: <MessageSquarePlus size={15} />,
        run: () => {
          closeCommandPalette();
          startNew("chat");
        },
      },
      {
        id: "cmd:new-worktree",
        group: "commands",
        title: "在独立 Git Worktree 中新建对话",
        subtitle: "隔离分支与改动，不影响主工作区",
        keywords: ["new", "worktree", "wt", "branch", "git", "isolated", "新建", "隔离", "分支"],
        priority: 88,
        icon: <GitFork size={15} />,
        run: () => {
          closeCommandPalette();
          startNew("chat", { worktree: true });
        },
      },
      {
        id: "cmd:new-work",
        group: "commands",
        title: "新建工作组（Work / 多 Agent 协作）",
        subtitle: "围绕目标拆解任务并由团队并行执行",
        keywords: ["new", "work", "run", "team", "orchestrate", "工作组", "编排", "新建"],
        priority: 82,
        icon: <Sparkles size={15} />,
        run: () => {
          closeCommandPalette();
          startNew("run");
        },
      },
      {
        id: "cmd:split",
        group: "commands",
        title: "开 / 关左右双栏",
        subtitle: "同时对照两个置顶会话",
        keywords: ["split", "beside", "pane", "columns", "双栏", "分屏", "并排"],
        priority: 76,
        keys: "Alt+V",
        icon: <Columns2 size={15} />,
        run: () => {
          closeCommandPalette();
          toggleVerticalSplit(validIdSet);
        },
      },
      {
        id: "cmd:next-attention",
        group: "commands",
        title: "跳到下一个待处理 / 出错 / 新完成的置顶会话",
        keywords: ["next", "attention", "urgent", "unread", "待处理", "下一个", "通知"],
        priority: 74,
        keys: "Alt+N",
        icon: <Compass size={15} />,
        run: () => {
          closeCommandPalette();
          jumpToNextAttention(priorityOf, validIdSet);
        },
      },
      {
        id: "cmd:terminal",
        group: "commands",
        title: "打开 / 隐藏内置终端",
        keywords: ["terminal", "shell", "xterm", "console", "终端"],
        priority: 72,
        keys: "Ctrl+`",
        icon: <Terminal size={15} />,
        run: () => {
          closeCommandPalette();
          onToggleTerminal();
        },
      },
      {
        id: "cmd:sidebar-search",
        group: "commands",
        title: "在侧栏中搜索全部消息正文",
        subtitle: "按聊天内容全文检索历史会话",
        keywords: ["search", "find", "grep", "content", "全文", "搜索", "内容"],
        priority: 70,
        icon: <Search size={15} />,
        run: () => {
          closeCommandPalette();
          if (isSidebarHidden()) toggleSidebar();
          requestAnimationFrame(() => {
            const el = document.querySelector<HTMLInputElement>(".sidebar .search input");
            el?.focus();
            el?.select();
          });
        },
      },
      {
        id: "cmd:sidebar",
        group: "commands",
        title: isSidebarHidden() ? "显示侧栏" : "隐藏侧栏",
        keywords: ["sidebar", "nav", "toggle", "侧栏", "导航"],
        priority: 64,
        keys: "Ctrl+B",
        hiddenWhenEmpty: true,
        icon: <LayoutPanelLeft size={15} />,
        run: () => {
          closeCommandPalette();
          toggleSidebar();
        },
      },
      {
        id: "cmd:rail",
        group: "commands",
        title: rail.hidden ? "显示右侧信息栏" : "隐藏右侧信息栏",
        keywords: ["rail", "info", "inspector", "信息栏", "右侧栏"],
        priority: 62,
        keys: "Ctrl+I",
        hiddenWhenEmpty: true,
        icon: <PanelRight size={15} />,
        run: () => {
          closeCommandPalette();
          toggleRail();
        },
      },
      {
        id: "cmd:swap",
        group: "commands",
        title: "左右两栏互换位置",
        keywords: ["swap", "panes", "互换", "双栏"],
        priority: 58,
        keys: "Alt+S",
        hiddenWhenEmpty: true,
        icon: <ArrowLeftRight size={15} />,
        run: () => {
          closeCommandPalette();
          swapSplitPanes();
        },
      },
      {
        id: "cmd:zoom",
        group: "commands",
        title: "放大当前栏 ↔ 恢复双栏（tmux zoom）",
        keywords: ["zoom", "maximize", "restore", "放大", "最大化"],
        priority: 56,
        keys: "Alt+Z",
        hiddenWhenEmpty: true,
        icon: <Maximize2 size={15} />,
        run: () => {
          closeCommandPalette();
          togglePaneZoom();
        },
      },
    );

    if (doneUnreadCount > 0) {
      out.push({
        id: "cmd:mark-read",
        group: "commands",
        title: `全部标为已读（${doneUnreadCount} 项新完成）`,
        keywords: ["read", "unread", "clear", "已读", "清空未读"],
        priority: 85,
        icon: <CheckCheck size={15} />,
        run: () => {
          markAllSeen();
          closeCommandPalette();
          flashFocusToast("已将所有新完成会话标为已读");
        },
      });
    }

    // Theme & window modes (searchable without cluttering empty state).
    for (const m of MODES) {
      out.push({
        id: `cmd:theme:${m.key}`,
        group: "commands",
        title: `切换主题：${m.label}${theme.mode === m.key ? "（当前）" : ""}`,
        keywords: ["theme", "appearance", m.key, m.label, "主题", "外观", "深色", "浅色"],
        priority: 40,
        hiddenWhenEmpty: true,
        icon: m.key === "dark" ? <Moon size={15} /> : m.key === "light" ? <Sun size={15} /> : <SunMoon size={15} />,
        run: () => {
          setTheme({ mode: m.key });
          closeCommandPalette();
        },
      });
    }

    out.push(
      {
        id: "cmd:win:efficiency",
        group: "commands",
        title: "窗口模式：效率模式（完整工作台）",
        keywords: ["window", "mode", "efficiency", "窗口", "效率模式"],
        priority: 35,
        keys: "Alt+Shift+1",
        hiddenWhenEmpty: true,
        icon: <LayoutPanelLeft size={15} />,
        run: () => {
          closeCommandPalette();
          void setWindowMode("efficiency");
        },
      },
      {
        id: "cmd:win:classic",
        group: "commands",
        title: "窗口模式：经典窄侧边栏模式",
        keywords: ["window", "mode", "classic", "qq", "窗口", "经典模式"],
        priority: 34,
        keys: "Alt+Shift+2",
        hiddenWhenEmpty: true,
        icon: <PanelRight size={15} />,
        run: () => {
          closeCommandPalette();
          void setWindowMode("classic");
        },
      },
      {
        id: "cmd:win:mini",
        group: "commands",
        title: "窗口模式：迷你悬浮窗",
        keywords: ["window", "mode", "mini", "float", "窗口", "迷你窗", "悬浮窗"],
        priority: 33,
        keys: "Alt+Shift+3",
        hiddenWhenEmpty: true,
        icon: <Maximize2 size={15} />,
        run: () => {
          closeCommandPalette();
          void setWindowMode("mini");
        },
      },
    );

    // 4. Projects / Workspaces.
    workspaces.forEach((ws, idx) => {
      const liveCount = ws.agents.filter((a) => !a.archived_at).length;
      out.push({
        id: `proj:${ws.key}`,
        group: "projects",
        title: ws.name,
        subtitle: `${ws.path}${liveCount > 0 ? ` · ${liveCount} 个活跃会话` : ""}`,
        keywords: [ws.path, ws.name, "project", "workspace", "项目", "工作区"],
        priority: Math.max(0, 40 - idx),
        icon: <Folder size={15} />,
        run: () => {
          closeCommandPalette();
          selectWorkspace(ws.key);
          window.location.hash = `/w/${encodeURIComponent(ws.key)}`;
        },
        runAlt: () => {
          closeCommandPalette();
          selectWorkspace(ws.key);
          startNew("chat");
        },
        altLabel: "在此新建对话",
      });
    });

    // 5. Navigation pages.
    out.push({
      id: "nav:home",
      group: "navigation",
      title: "首页 / 新建工作",
      keywords: ["home", "start", "首页"],
      priority: 50,
      icon: <Home size={15} />,
      run: () => {
        closeCommandPalette();
        window.location.hash = "/";
      },
    });
    if (!git.known || (git.show && !git.disabled)) {
      out.push({
        id: "nav:git",
        group: "navigation",
        title: "Git 仓库与提交图",
        keywords: ["git", "commits", "branches", "diff", "仓库", "分支"],
        priority: 48,
        icon: <GitBranch size={15} />,
        run: () => {
          closeCommandPalette();
          window.location.hash = "/git";
        },
      });
    }
    out.push(
      {
        id: "nav:usage",
        group: "navigation",
        title: "用量与额度统计",
        keywords: ["usage", "quota", "cost", "token", "用量", "额度", "费用"],
        priority: 45,
        icon: <BarChart3 size={15} />,
        run: () => {
          closeCommandPalette();
          window.location.hash = "/usage";
        },
      },
      {
        id: "nav:expertise",
        group: "navigation",
        title: "专长与知识库",
        keywords: ["expertise", "skills", "knowledge", "专长", "技能"],
        priority: 42,
        icon: <Sparkles size={15} />,
        run: () => {
          closeCommandPalette();
          window.location.hash = "/expertise";
        },
      },
    );
    if (!lessons.known || (lessons.show && !lessons.disabled)) {
      out.push({
        id: "nav:lessons",
        group: "navigation",
        title: "经验教训",
        keywords: ["lessons", "issues", "经验", "问题"],
        priority: 40,
        icon: <BookOpen size={15} />,
        run: () => {
          closeCommandPalette();
          window.location.hash = "/lessons";
        },
      });
    }
    if (!work.known || (work.show && !work.disabled)) {
      out.push({
        id: "nav:agents",
        group: "navigation",
        title: "队友 / 智能体配置",
        keywords: ["agents", "teammates", "models", "队友", "智能体", "模型"],
        priority: 38,
        icon: <Users size={15} />,
        run: () => {
          closeCommandPalette();
          window.location.hash = "/settings/agents";
        },
      });
    }
    out.push(
      {
        id: "nav:extensions",
        group: "navigation",
        title: "扩展管理",
        keywords: ["extensions", "plugins", "扩展", "插件"],
        priority: 36,
        icon: <Puzzle size={15} />,
        run: () => {
          closeCommandPalette();
          window.location.hash = "/extensions";
        },
      },
      {
        id: "nav:settings",
        group: "navigation",
        title: "应用设置",
        keywords: ["settings", "preferences", "config", "设置", "偏好"],
        priority: 34,
        keys: "Ctrl+,",
        icon: <Settings size={15} />,
        run: () => {
          closeCommandPalette();
          window.location.hash = "/settings";
        },
      },
    );

    if (window.crossagents?.updates?.restart) {
      out.push({
        id: "app:restart",
        group: "commands",
        title: "重启 CrossAgents…",
        keywords: ["restart", "relaunch", "update", "重启", "更新", "重新启动"],
        hiddenWhenEmpty: true,
        icon: <RotateCw size={15} />,
        run: () => {
          closeCommandPalette();
          requestRestart();
        },
      });
    }
    return out;
  }, [
    activeAgents,
    currentAgent,
    doneUnreadCount,
    focus.active,
    focus.ids,
    git.disabled,
    git.known,
    git.show,
    lessons.disabled,
    lessons.known,
    lessons.show,
    onToggleTerminal,
    pinIndexMap,
    rail.hidden,
    runningJobs,
    theme.mode,
    unread,
    validIdSet,
    waitingSet,
    work.disabled,
    work.known,
    work.show,
    workspaces,
  ]);

  const filtered = useMemo(() => filterPaletteItems(allEntries, query), [allEntries, query]);
  const results = filtered.items;
  const clampedIdx = results.length === 0 ? -1 : Math.min(activeIdx, results.length - 1);
  const selectedItem = clampedIdx >= 0 ? results[clampedIdx] : undefined;

  // Focus input on mount and reset highlight when query changes.
  useEffect(() => {
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, []);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  // Keep the highlighted item scrolled into view.
  useEffect(() => {
    if (clampedIdx < 0) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-cp-index="${clampedIdx}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [clampedIdx]);

  // Capture Escape globally while open so underlying views do not also react to it.
  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeCommandPalette();
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, []);

  const onInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeEvent(e)) return;

    if (e.key === "ArrowDown" || (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "n")) {
      e.preventDefault();
      if (results.length > 0) setActiveIdx((i) => (i + 1) % results.length);
      return;
    }
    if (e.key === "ArrowUp" || (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "p")) {
      e.preventDefault();
      if (results.length > 0) setActiveIdx((i) => (i - 1 + results.length) % results.length);
      return;
    }
    if (e.key === "Home" && results.length > 0) {
      e.preventDefault();
      setActiveIdx(0);
      return;
    }
    if (e.key === "End" && results.length > 0) {
      e.preventDefault();
      setActiveIdx(results.length - 1);
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyP" && selectedItem?.sessionAgent) {
      e.preventDefault();
      const agent = selectedItem.sessionAgent;
      toggleInFocus(agent.id, shortLabel(agent));
      return;
    }
    if (e.key === "Enter" && selectedItem) {
      e.preventDefault();
      if (e.shiftKey && selectedItem.runAlt) selectedItem.runAlt();
      else selectedItem.run();
    }
  };

  // Show group headers when browsing (empty text) so sections are scannable.
  const showHeaders = filtered.query.terms.length === 0;
  let lastGroup: PaletteGroup | null = null;

  return (
    <div className="cp-backdrop" role="presentation" onMouseDown={closeCommandPalette}>
      <div
        className="cp-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="cp-head">
          <Search size={15} className="cp-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className="cp-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder="搜索会话、项目或命令…（@ 会话 · > 命令 · # 项目）"
            aria-label="搜索会话、项目或命令"
            autoComplete="off"
            spellCheck={false}
          />
          {query && (
            <button
              type="button"
              className="cp-clear"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              aria-label="清空搜索"
            >
              <X size={13} />
            </button>
          )}
          <kbd className="cp-esc-kbd">Esc</kbd>
        </div>

        <div className="cp-scopes" role="tablist" aria-label="过滤范围">
          {SCOPES.map((s) => {
            const active = filtered.scope === s.id;
            return (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`cp-scope-pill ${active ? "on" : ""}`}
                onClick={() => {
                  setQuery((q) => applyPaletteScope(q, s.id));
                  inputRef.current?.focus();
                }}
              >
                {s.prefix && <span className="cp-scope-prefix">{s.prefix}</span>}
                <span>{s.label}</span>
              </button>
            );
          })}
        </div>

        <div className="cp-list" ref={listRef} role="listbox">
          {results.length === 0 && (
            <div className="cp-empty">
              没有匹配「{filtered.query.text}」的结果 · 试试切换顶部范围或用「在侧栏中搜索全部消息正文」
            </div>
          )}
          {results.map((item, idx) => {
            const header = showHeaders && item.group !== lastGroup ? GROUP_LABELS[item.group] : null;
            lastGroup = item.group;
            const active = idx === clampedIdx;
            const pinned = item.sessionAgent ? pinIndexMap.has(item.sessionAgent.id) : false;

            return (
              <div key={item.id}>
                {header && <div className="cp-group-label">{header}</div>}
                <div
                  role="option"
                  aria-selected={active}
                  data-cp-index={idx}
                  className={`cp-row ${active ? "active" : ""}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={(e) => {
                    if (e.shiftKey && item.runAlt) item.runAlt();
                    else item.run();
                  }}
                >
                  <span className="cp-row-icon">
                    {item.icon}
                    {item.dot && <span className={`cp-dot ${item.dot}`} aria-hidden="true" />}
                  </span>
                  <span className="cp-row-body">
                    <span className="cp-row-title">{item.title}</span>
                    {item.subtitle && <span className="cp-row-sub">{item.subtitle}</span>}
                  </span>
                  <span className="cp-row-right">
                    {item.badge}
                    {item.sessionAgent && (
                      <button
                        type="button"
                        className={`cp-row-pin ${pinned ? "on" : ""}`}
                        title={pinned ? "取消置顶（Alt+P）" : "置顶会话（Alt+P）"}
                        aria-label={pinned ? "取消置顶" : "置顶会话"}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleInFocus(item.sessionAgent!.id, shortLabel(item.sessionAgent!));
                        }}
                      >
                        <Pin size={12} />
                      </button>
                    )}
                    {item.keys && <kbd className="cp-kbd">{shortcut(shortcutPlatform, item.keys)}</kbd>}
                  </span>
                </div>
              </div>
            );
          })}
        </div>

        <div className="cp-foot">
          <span className="cp-hint">
            <kbd>↑↓</kbd> 选择
          </span>
          <span className="cp-hint">
            <kbd>↵</kbd> 打开 / 执行
          </span>
          {selectedItem?.runAlt && (
            <span className="cp-hint">
              <kbd>⇧↵</kbd> {selectedItem.altLabel ?? "副操作"}
            </span>
          )}
          {selectedItem?.sessionAgent && (
            <span className="cp-hint">
              <kbd>{shortcut(shortcutPlatform, "Alt+P")}</kbd> 置顶 / 取消置顶
            </span>
          )}
          <span className="cp-hint cp-foot-right">
            <kbd>{shortcut(shortcutPlatform, "Ctrl+K")}</kbd> 随时唤起
          </span>
        </div>
      </div>
    </div>
  );
}
