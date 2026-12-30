import { useCallback, useDeferredValue, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { TranscriptTurn } from "@bindings/TranscriptTurn";
import { isInTerminal } from "../focus";
import { isImeEvent } from "../lib/ime";
import { findInTurns, matchingOffsets, type FindHit } from "../lib/sessionFind";
import { shortcut, shortcutPlatform } from "../lib/shortcuts";

export type FindHandle = { open: () => void };
export const findTitle = "在当前会话中查找 (" + shortcut(shortcutPlatform, "Ctrl+F") + ")";

// The transcript index counts occurrences in rendered text. Map them back to
// ranges, including phrases that span links, bold text or inline code. Do not
// wrap or replace React's text nodes: a streaming reply may still change them.
function ranges(root: Element, query: string) {
  const pieces: { node: Text; start: number }[] = [];
  let text = "";
  function visit(node: Node) {
    if (node instanceof Text) {
      pieces.push({ node, start: text.length });
      text += node.data;
    } else if (node instanceof Element) {
      if (node.matches("br, hr, .mermaid-block, .media-card, .thumb, .tool-image-loading, .tool-image-error")) {
        text += "\n";
        return;
      }
      const separate = node.matches("p, li, th, td, pre, h1, h2, h3, h4, h5, h6");
      if (separate) text += "\n";
      for (const child of node.childNodes) visit(child);
      if (separate) text += "\n";
    }
  }
  visit(root);
  let i = 0;
  return matchingOffsets(text, query).map(start => {
    const end = start + query.length;
    while (pieces[i].start + pieces[i].node.length <= start) i++;
    const range = new Range();
    range.setStart(pieces[i].node, start - pieces[i].start);
    while (pieces[i].start + pieces[i].node.length < end) i++;
    range.setEnd(pieces[i].node, end - pieces[i].start);
    return range;
  });
}

function paint(scroller: HTMLElement, query: string, matched: Set<string>, active: FindHit) {
  const others = typeof Highlight !== "undefined" ? new Highlight() : undefined;
  let current: Range | undefined;
  for (const turn of scroller.querySelectorAll<HTMLElement>(".turn[data-turn]")) {
    const id = turn.dataset.turn!;
    if (!matched.has(id)) continue;
    // Preserve the peer input's place even while the peer is folded.
    turn.querySelectorAll("[data-find-part]").forEach((part, index) => {
      const body = part.querySelector(part.classList.contains("peer") ? ".peer-text" : ".prose");
      if (!body) return;
      ranges(body, query).forEach((range, occurrence) => {
        if (id === active.turn && index === active.part && occurrence === active.occurrence) current = range;
        else others?.add(range);
      });
    });
  }
  if (others && CSS.highlights) {
    CSS.highlights.set("session-hit", others);
    if (current) CSS.highlights.set("session-current", new Highlight(current));
    else CSS.highlights.delete("session-current");
  }
  return current;
}

function center(scroller: HTMLElement, range: Range) {
  const parent = range.startContainer.parentElement;
  const nested = parent?.closest<HTMLElement>(".peer-text, pre, .prose-table");
  if (nested) {
    const rect = range.getBoundingClientRect();
    const box = nested.getBoundingClientRect();
    if (rect.top < box.top || rect.bottom > box.bottom) nested.scrollTop += rect.top - box.top - box.height / 2;
    if (rect.left < box.left || rect.right > box.right) nested.scrollLeft += rect.left - box.left - box.width / 2;
  }
  const pos = range.getBoundingClientRect();
  scroller.scrollTop += pos.top - scroller.getBoundingClientRect().top - (scroller.clientHeight - pos.height) / 2;
}

/** Only the focused half of a split owns the shortcut and the document highlights. */
export function useSessionFind(turns: TranscriptTurn[], scroller: RefObject<HTMLDivElement | null>,
  handle: RefObject<FindHandle | null>, active: boolean) {
  const [value, setValue] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const open = useCallback(() => {
    if (input.current) {
      input.current.select();
      return;
    }
    const selection = window.getSelection();
    const selected = scroller.current?.contains(selection?.anchorNode ?? null) &&
      scroller.current.contains(selection?.focusNode ?? null) ? selection?.toString().trim() : "";
    previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setValue(selected?.split(/\r?\n/)[0] ?? "");
    setIndex(0);
  }, [scroller]);
  useImperativeHandle(handle, () => ({ open }), [open]);
  const close = () => {
    setValue(null);
    previous.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!active) { setValue(null); return; }
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") return;
      if (isInTerminal(event.target) || (event.target instanceof Element &&
        event.target.closest("dialog, [role=dialog], .tool-column, .sidebar, .web-pane"))) return;
      event.preventDefault();
      open();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, open]);
  const visible = active && value !== null;
  useLayoutEffect(() => { if (visible) input.current?.select(); }, [visible]);

  const deferred = useDeferredValue(value?.trim() ?? "");
  const query = visible ? deferred : "";
  const hits = useMemo(() => findInTurns(turns, query), [turns, query]);
  const matched = useMemo(() => new Set(hits.map(hit => hit.turn)), [hits]);
  const at = Math.min(index, hits.length - 1);
  const hit = hits[at];
  const position = useRef("");
  const move = (direction: number) => {
    if (hit && hits.length === 1 && scroller.current) {
      const range = paint(scroller.current, query, matched, hit);
      if (range) center(scroller.current, range);
    } else if (hit) setIndex((at + direction + hits.length) % hits.length);
    input.current?.focus();
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !hit) { position.current = ""; return; }
    const target = JSON.stringify([query, hit.turn, hit.part, hit.occurrence]);
    let disposed = false;
    const refresh = () => {
      if (disposed) return;
      const range = paint(el, query, matched, hit);
      if (range && position.current !== target) {
        center(el, range);
        position.current = target;
      }
    };
    // Earlier turns, folded messages and inline file links can mount after
    // the input event. Keep highlights current without stealing scroll on output.
    const observer = new MutationObserver(records => {
      if (records.some(record => record.target === el.firstElementChild ||
          (record.target instanceof Element && record.target.closest("[data-find-part]")))) refresh();
    });
    observer.observe(el, { subtree: true, childList: true, characterData: true });
    queueMicrotask(refresh);
    return () => {
      disposed = true;
      observer.disconnect();
      CSS.highlights?.delete("session-hit");
      CSS.highlights?.delete("session-current");
    };
  }, [scroller, query, hit, matched]);

  const bar = visible && (
    <div className="session-find" role="search" aria-label="查找当前会话" data-ui-busy="true"
      onKeyDown={e => {
        if (isImeEvent(e)) return;
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
        else if (e.target === input.current && (e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          move(e.key === "ArrowUp" || (e.shiftKey && e.key === "Enter") ? -1 : 1);
        }
      }}>
      <Search size={14} aria-hidden="true" />
      <input ref={input} role="searchbox" aria-label="查找当前会话" placeholder="查找当前会话" spellCheck={false}
        value={value} onChange={e => { setValue(e.target.value); setIndex(0); }} />
      <span role="status" aria-live="polite">{query && (hit ? `${at + 1} / ${hits.length}` : "未找到")}</span>
      <button className="ghost icon" disabled={!hit} title="上一个 (Shift+Enter)" aria-label="上一个匹配" onClick={() => move(-1)}><ChevronUp size={16} /></button>
      <button className="ghost icon" disabled={!hit} title="下一个 (Enter)" aria-label="下一个匹配" onClick={() => move(1)}><ChevronDown size={16} /></button>
      <button className="ghost icon" title="关闭 (Esc)" aria-label="关闭会话查找" onClick={close}><X size={15} /></button>
    </div>
  );
  return { bar, hit };
}
