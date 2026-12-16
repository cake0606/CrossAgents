import { keys, notify, offlineDevice, read, write } from "./offline.ts";
import type { HubTransport } from "./transport";
import type { LocalUpload, AttachmentUpload, SessionRefInput } from "./types";
import { extractErrorMessage } from "./store.ts";

export interface Payload {
  text: string;
  attachments?: LocalUpload[];
  session_refs?: SessionRefInput[];
  client_message_id: string;
  steer?: boolean;
  now?: boolean;
}
interface Entry {
  agent: string;
  created: number;
  body: Payload;
  state: "waiting" | "sending" | "failed";
  error?: string;
}
const key = (e: Entry) => "send:" + e.body.client_message_id;
const uploads = new Map<string, AbortController>();
export function cancelUpload(agent: string) {
  uploads.get(agent)?.abort();
}
const running = new Map<string, Entry>();
let link: HubTransport | null = null;
export function queue(agent?: string) {
  return keys("send:").map(k => read<Entry>(k)!).filter(e => !agent || e.agent === agent)
    .sort((a,b) => a.created - b.created);
}
export const progress = new Map<string, { sent: number; total: number }>();
export const active = (e: Entry) => running.get(e.agent)?.body === e.body;

export function resume(transport: HubTransport | null) {
  link = transport;
  if (link) for (const agent of new Set(queue().map(e => e.agent))) void drain(agent);
}

export class OutboxStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboxStorageError";
  }
}

// Preserves the same `client_message_id` for an unconfirmed direct-send attempt across
// SessionScreen unmount/remount (e.g. navigating back to Chats and returning while IndexedDB
// is unwritable), scoped by pairing + agent and invalidated as soon as the content changes.
const directPending = new Map<string, { fingerprint: string; id: string }>();

function directScopeKey(agentId: string): string {
  return `${offlineDevice() ?? "__no_device__"}:${agentId}`;
}

export function directClientMessageId(agentId: string, fingerprint: string): string {
  const k = directScopeKey(agentId);
  const existing = directPending.get(k);
  if (existing && existing.fingerprint === fingerprint) return existing.id;
  const id = crypto.randomUUID();
  directPending.set(k, { fingerprint, id });
  return id;
}

export function clearDirectClientMessageId(agentId?: string) {
  if (agentId === undefined) directPending.clear();
  else directPending.delete(directScopeKey(agentId));
}

let lastCreated = 0;
export async function enqueue(agent: string, body: Payload) {
  const created = lastCreated = Math.max(Date.now(), lastCreated + 1, (queue(agent).at(-1)?.created ?? 0) + 1);
  const entry: Entry = { agent, body, created, state: "waiting" };
  if (!await write({ [key(entry)]: entry, ["draft:" + agent]: undefined, ["files:" + agent]: undefined }, true))
    throw new OutboxStorageError("无法保存待发消息，请检查浏览器存储空间。草稿已保留");
  notify();
  void drain(agent);
}

export async function change(e: Entry, retry: boolean) {
  if (active(e) || read(key(e)) !== e) return;
  if (!await write({ [key(e)]: retry ? { ...e, state: "waiting", error: undefined } : undefined },
      true, {key:key(e), state:e.state}))
    throw new Error("无法更新待发消息，请检查浏览器存储空间");
  notify();
  void drain(e.agent);
}

async function encodeFiles(files: LocalUpload[], signal: AbortSignal) {
  const encoded: AttachmentUpload[] = [];
  for (const {name,mime,blob} of files) {
    signal.throwIfAborted();
    let data: string;
    if (typeof FileReader !== "undefined") {
      data = await new Promise<string>((resolve,reject) => {
        const reader = new FileReader();
        const abort = () => reader.abort();
        signal.addEventListener("abort",abort,{once:true});
        reader.onloadend = () => signal.removeEventListener("abort",abort);
        reader.onabort = () => reject(new Error("上传已取消"));
        reader.onerror = () => reject(new Error("无法读取附件 " + name));
        reader.onload = () => {
          const url = String(reader.result);
          resolve(url.slice(url.indexOf(",")+1));
        };
        reader.readAsDataURL(blob);
      });
    } else {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      signal.throwIfAborted();
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      data = btoa(bin);
    }
    encoded.push({name,mime,data});
  }
  return encoded;
}

export const ACK_TIMEOUT_MS = 120_000;
export const MAX_UPLOAD_MS = 600_000;

let timeouts = { ackMs: ACK_TIMEOUT_MS, maxUploadMs: MAX_UPLOAD_MS };
/** Test hook for overriding stall/ACK and max upload timeouts. */
export function setOutboxTimeouts(next: Partial<{ ackMs: number; maxUploadMs: number }>) {
  timeouts = {
    ackMs: next.ackMs ?? ACK_TIMEOUT_MS,
    maxUploadMs: next.maxUploadMs ?? MAX_UPLOAD_MS,
  };
}

/**
 * Posts a message payload with a progress-aware stall/ACK timeout:
 * - While attachment bytes keep advancing (`sent > lastSent`), the idle timer resets up to
 *   `maxUploadMs` (600 s, matching iroh's upload budget for 40 MiB attachments).
 * - Once upload finishes (or for text-only sends), waits up to `ackMs` (120 s) for the Hub ACK.
 */
async function postWithProgressTimeout(
  transport: HubTransport,
  agent: string,
  body: Record<string, unknown>,
  controller: AbortController,
  hasAttachments: boolean,
  onProgress?: (sent: number, total: number) => void,
) {
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let capTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSent = -1;
  let rejectTimeout: ((err: Error) => void) | undefined;

  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      controller.abort();
      rejectTimeout?.(new Error("等待确认超时"));
    }, timeouts.ackMs);
  };

  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      rejectTimeout = reject;
      armStall();
      if (hasAttachments) {
        capTimer = setTimeout(() => {
          controller.abort();
          reject(new Error("上传超时，请重试"));
        }, timeouts.maxUploadMs);
      }
    });

    return await Promise.race([
      transport.request("POST", "/v1/agents/" + encodeURIComponent(agent) + "/messages", body, {
        signal: controller.signal,
        onProgress(sent, total) {
          if (sent > lastSent) {
            lastSent = sent;
            armStall();
          }
          // Once the upload body is fully sent, stop the overall upload cap so the
          // post-upload Hub ACK always gets its full `ackMs` budget.
          if (total > 0 && sent >= total && capTimer !== undefined) {
            clearTimeout(capTimer);
            capTimer = undefined;
          }
          onProgress?.(sent, total);
        },
      }),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(stallTimer);
    clearTimeout(capTimer);
  }
}

/**
 * Online-only direct send fallback used when browser IndexedDB storage is unavailable
 * (e.g. private browsing / quota failure) so live messaging is not hard-blocked.
 */
export async function sendDirect(transport: HubTransport, agent: string, payload: Payload) {
  const controller = new AbortController();
  uploads.set(agent, controller);
  try {
    const { attachments, ...rest } = payload;
    if (attachments?.length) {
      progress.set(agent, { sent: 0, total: 1 });
      notify();
    }
    const body = attachments
      ? { ...rest, attachments: await encodeFiles(attachments, controller.signal) }
      : rest;
    const result = await postWithProgressTimeout(
      transport,
      agent,
      body,
      controller,
      Boolean(attachments?.length),
      (sent, total) => {
        if (attachments?.length) {
          progress.set(agent, { sent, total });
          notify();
        }
      },
    );
    if (result.status < 200 || result.status >= 300) {
      throw new Error(extractErrorMessage(result.status, result.body));
    }
  } finally {
    uploads.delete(agent);
    progress.delete(agent);
    notify();
  }
}

// Keep one FIFO per agent. A crash after the claim is ambiguous. Only the user may
// retry that entry, always with the original payload and idempotency key.
async function drain(agent: string) {
  if (running.has(agent)) return;
  const entry = queue(agent)[0];
  const transport = link;
  if (!transport || transport.isClosed() || entry?.state !== "waiting" || entry.error) return;
  running.set(agent, entry);
  const id = key(entry);
  const claim: Entry = { ...entry, state: "sending" };
  try {
    if (!await write({ [id]: claim }, true, {key:id, state:"waiting"})) {
      if (read(id) === entry) entry.error = "本机存储不可用，尚未发送";
      return;
    }
    if (link !== transport || transport.isClosed()) {
      await write({ [id]: entry }, true, {key:id,state:"sending"});
      return;
    }
    notify();
    const controller = new AbortController();
    uploads.set(agent, controller);
    const {attachments, ...payload} = entry.body;
    if (attachments?.length) {
      progress.set(agent,{sent:0,total:1});
      notify();
    }
    const body = attachments ? {...payload,attachments:await encodeFiles(attachments,controller.signal)} : payload;
    if (read(id) !== claim) return;
    if (link !== transport || transport.isClosed()) {
      await write({ [id]: entry }, true, {key:id,state:"sending"});
      return;
    }
    const result = await postWithProgressTimeout(
      transport,
      agent,
      body,
      controller,
      Boolean(attachments?.length),
      (sent, total) => {
        if (running.get(agent) === entry && entry.body.attachments) {
          progress.set(agent, { sent, total });
          notify();
        }
      },
    );
    if (read(id) !== claim) return;
    if (result.status < 200 || result.status >= 300) throw new Error(extractErrorMessage(result.status, result.body));
    if (!await write({ [id]: undefined }, true, {key:id,state:"sending"})) throw new Error("已发送，本地记录清理失败");
  } catch (err) {
    if (read(id) === claim) {
      const error = err instanceof Error ? err.message : String(err);
      await write({ [id]: { ...claim, state: "failed", error } }, true, {key:id,state:"sending"});
    }
  } finally {
    uploads.delete(agent);
    running.delete(agent);
    progress.delete(agent);
    notify();
    void drain(agent);
  }
}
