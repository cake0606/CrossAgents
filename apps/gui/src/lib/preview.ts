import type { TranscriptTurn } from "@bindings/TranscriptTurn";
import { fileLinkTarget } from "./filelinks.ts";
import { toolChanges, toolFailed } from "./toolcall.ts";

export function previewKind(path: string) {
  if (/\.(pptx?|docx?|xlsx?|pdf)$/i.test(path)) return "pages";
  if (/\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(path)) return "image";
  if (/\.(mp3|wav|m4a|ogg|flac)$/i.test(path)) return "audio";
  if (/\.(mp4|webm|mov)$/i.test(path)) return "video";
  if (/\.html?$/i.test(path)) return "html";
  if (/\.(md|markdown)$/i.test(path)) return "markdown";
}

export function binaryPreview(path: string) {
  const k = previewKind(path);
  return !!k && k !== "html" && k !== "markdown";
}

// Prefer the editable source to its exported slides and screenshots. Do not
// follow arbitrary command arguments, reads, or every README edit.
export function outputPath(turn: TranscriptTurn): string | undefined {
  const paths: string[] = [];
  for (const f of turn.diff?.files ?? []) if (binaryPreview(f.path)) paths.push(f.path);
  for (const item of turn.items) {
    if (item.type === "tool_call" && !toolFailed(item)) {
      // Scripts can announce the first saved draft before the command ends.
      const output = item.output ?? item.detail?.output;
      if (output?.includes("Preview: ")) {
        for (const line of output.split("\n")) {
          if (!line.startsWith("Preview: ")) continue;
          const path = line.slice(9).trim();
          if (previewKind(path) && !path.includes("://")) paths.push(path);
        }
      }
      if (item.status !== "completed") continue;
      for (const change of toolChanges(item)) {
        if (change.kind !== "delete" && binaryPreview(change.path)) paths.push(change.path);
      }
      if (item.kind === "edit" && !item.detail?.changes.length) {
        const title = item.title.replace(/^(Edit|Write|Apply)\s+/i, "");
        if (title !== item.title && binaryPreview(title)) paths.push(title);
      }
    }
    if (item.type === "output" && item.stream === "text") {
      for (const match of item.text.matchAll(/(!?)\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
        const file = fileLinkTarget(match[2]);
        if (file && !file.line && (binaryPreview(file.path) || (match[1] && previewKind(file.path)))) paths.push(file.path);
      }
    }
  }
  const valid = paths.filter(p => !/(^|[\\/])(~\$|\.~lock\.)/.test(p));
  return valid.findLast(p => /\.(pptx?|docx?|xlsx?)$/i.test(p)) ?? valid.at(-1);
}

// Probe immediately; only request a render once a revision survives a full
// polling interval. A slow connection must never pile up concurrent polls.
export function watchRevision(
  probe: () => Promise<{ version: string }>,
  ready: (version: string) => void,
  fail: (reason: unknown) => void,
  interval = 1000,
) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let pending: string | undefined;
  let delivered: string | undefined;
  async function poll() {
    let delay = interval;
    try {
      const { version } = await probe();
      if (!stopped && pending === version && delivered !== version) {
        delivered = version;
        ready(version);
      }
      pending = version;
    } catch (err) {
      pending = delivered = undefined;
      if (!stopped) fail(err);
      delay = interval * 5;
    }
    if (!stopped) timer = setTimeout(poll, delay);
  }
  void poll();
  return () => { stopped = true; clearTimeout(timer); };
}
