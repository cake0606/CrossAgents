// Search the transcript itself, including turns outside the conversation's rendered window.
import type { TranscriptTurn } from "@bindings/TranscriptTurn";
import { parseBlocks, parseInline, type Block, type Inline } from "./markdown.ts";

export type FindHit = { turn: string; part: number; occurrence: number };

// A literal Unicode match keeps indices in the original UTF-16 string. Lowercasing first can
// move a DOM Range (e.g. İ becomes two code points). Never interpret a query as a pattern.
function literal(query: string) {
  return query.trim() ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu") : null;
}

export function matchingOffsets(text: string, query: string): number[] {
  const re = literal(query);
  if (!re) return [];
  const offsets: number[] = [];
  for (const match of text.matchAll(re)) offsets.push(match.index);
  return offsets;
}

// Mirror Prose: only the labels of links, no attachment metadata, no syntax around spans.
// Breaks and non-text elements separate words rather than joining unrelated phrases.
function inlineText(spans: Inline[]): string {
  let text = "";
  for (const span of spans) {
    if ("text" in span) text += span.text;
    else if ("children" in span) text += inlineText(span.children);
    else text += "\n";
  }
  return text;
}

function proseText(source: string): string {
  const lines: string[] = [];
  const inline = (text: string) => lines.push(inlineText(parseInline(text)));
  function visit(blocks: Block[]) {
    for (const block of blocks) {
      switch (block.t) {
        case "p":
        case "h":
          inline(block.text);
          break;
        case "code":
          if (block.lang.toLowerCase() !== "mermaid") lines.push(block.text);
          break;
        case "quote":
          visit(block.blocks);
          break;
        case "list":
          for (const item of block.items) {
            inline(item.text);
            visit(item.children);
          }
          break;
        case "table":
          block.head.forEach(inline);
          for (const row of block.rows) row.forEach(inline);
          break;
        case "hr":
          break;
      }
    }
  }
  visit(parseBlocks(source));
  return lines.join("\n");
}

// session.ts replaces a turn when its content changes. Reuse parsed history on each keystroke
// without retaining discarded sessions, or reusing stale text for a streaming message id.
const indexed = new WeakMap<TranscriptTurn, string[]>();

function partsOf(turn: TranscriptTurn): string[] {
  const cached = indexed.get(turn);
  if (cached) return cached;
  const parts: string[] = [];
  if (turn.input) parts.push(turn.from && turn.from.kind !== "human" ? turn.input : proseText(turn.input));
  for (const item of turn.items) {
    if (item.type === "steer" || (item.type === "output" && item.stream === "text")) parts.push(proseText(item.text));
  }
  indexed.set(turn, parts);
  return parts;
}

/** Part and occurrence are zero-based within the turn and part respectively. */
export function findInTurns(turns: readonly TranscriptTurn[], query: string): FindHit[] {
  const re = literal(query);
  if (!re) return [];
  const hits: FindHit[] = [];
  for (const turn of turns) {
    const parts = partsOf(turn);
    for (let part = 0; part < parts.length; part++) {
      let occurrence = 0;
      // A global test advances past each match and resets on the final miss.
      while (re.test(parts[part])) hits.push({ turn: turn.message_id, part, occurrence: occurrence++ });
    }
  }
  return hits;
}
