// Small parts of the terminal tabs (src/terminal.tsx). Pure; tested in terminals.test.ts.

import { dockTabs, shownTab, type DockId, type Docks } from "./docks.ts";

export const TERMINAL_FONTS = [
  { key: "nerd", label: "JetBrainsMono Nerd Font Mono" },
  { key: "consolas", label: "Consolas" },
  { key: "jetbrains", label: "JetBrains Mono" },
] as const;
export type TerminalFont = typeof TERMINAL_FONTS[number]["key"];

// The same patched face has a short family name on Windows. Keep the icon
// glyphs available when Consolas supplies the ordinary characters.
const NERD_MONO = '"JetBrainsMono Nerd Font Mono", "JetBrainsMono NFM"';

export function terminalFontKey(value: unknown): TerminalFont {
  return TERMINAL_FONTS.find(f => f.key === value)?.key ?? "nerd";
}

export function terminalFontFamily(key: TerminalFont, fallback: string): string {
  const base = fallback || "monospace";
  if (key === "jetbrains") return base;
  return key === "consolas" ? `Consolas, ${NERD_MONO}, ${base}` : `${NERD_MONO}, ${base}`;
}

export const DEFAULT_TERMINAL_DOCK: DockId = "right";

/** The panel the toggle should fold, if it is showing a terminal from this project. */
export function openTerminalDock<T extends string>(
  docks: Docks<T>, shows: (tab: T) => boolean, floating: boolean, floatTab: T | null, rightOpen: boolean,
): DockId | null {
  const terminal = (dock: DockId) => shownTab(dockTabs(docks, dock, shows, floating, floatTab))?.startsWith("term:");
  if (rightOpen && terminal("right")) return "right";
  if (!floating && docks.bottom.open && terminal("bottom")) return "bottom";
  return null;
}

/** What one input request carries at most: at three bytes a character, under the hub's 64 KiB. */
export const MAX_BATCH_CHARS = 20_000;

/**
 * The next batch to send, taken from the front of `queue`: pieces typed since the last one went,
 * together. A paste over the limit goes in parts, without splitting a surrogate pair.
 */
export function takeBatch(queue: string[], max = MAX_BATCH_CHARS): string {
  let out = "";
  while (queue.length) {
    const room = max - out.length;
    const next = queue[0];
    if (next.length <= room) {
      out += next;
      queue.shift();
      continue;
    }
    if (out) break;
    const low = next.charCodeAt(room - 1);
    const cut = low >= 0xd800 && low <= 0xdbff ? room - 1 : room;
    queue[0] = next.slice(cut);
    return next.slice(0, cut);
  }
  return out;
}

export function fromBase64(data: string): Uint8Array {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}

/** 终端 1, 终端 2… in each project, oldest first: `terms` comes in that order. */
export function termLabels(terms: { id: string; project: string }[]): Map<string, string> {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const term of terms) {
    const n = (counts.get(term.project) ?? 0) + 1;
    counts.set(term.project, n);
    labels.set(term.id, n === 1 ? "终端" : `终端 ${n}`);
  }
  return labels;
}
