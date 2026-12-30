import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, ExternalLink, Files, Maximize2, Minimize2, Minus, Pin, Plus, RefreshCw, X } from "lucide-react";
import { api, errorText, getBridge, scopePath } from "./api";
import { Prose } from "./components";
import { previewKind, watchRevision } from "./lib/preview";
import { saveBlob } from "./lib/download";
import { loadAgentMedia } from "./lib/mediaLoader";
import { openTool } from "./panes";
import { selectPreview, usePreviewChoice } from "./previewSelection";
import "./preview.css";

type Source = { agent: string; path: string };
type Frame = { version: string; page: number; pages: number; src: string; text?: string };

export function PreviewPane({ agent }: { agent: string }) {
  const choice = usePreviewChoice(agent);
  const [auto, setAuto] = useState(() => localStorage.getItem("crossagents.autoPreview") !== "off");
  const [input, setInput] = useState("");
  const [editing, setEditing] = useState(false);
  const path = choice?.path;
  const browse = () => openTool("files", { agent });
  const picker = (
    <form className="pv-picker" onSubmit={e => {
      e.preventDefault();
      const value = input.trim();
      if (!previewKind(value)) return;
      selectPreview(agent, value, choice?.pinned);
      setEditing(false);
    }}>
      <input aria-label="工作区文件路径" placeholder="工作区路径，如 output/report.pptx" value={input} onChange={e => setInput(e.target.value)} />
      <button type="submit" className="ghost small" disabled={!previewKind(input.trim())}>打开</button>
      {path && <button type="button" className="ghost icon" title="取消" onClick={() => setEditing(false)}><X size={15} /></button>}
    </form>
  );
  return (
    <div className="pv">
      {!path || editing ? picker : (
        <header className="pv-bar">
          <button className="ghost icon" title="浏览工作目录" onClick={browse}><Files size={16} /></button>
          <button className="pv-name" title={path + " · 点击切换文件"} onClick={() => { setInput(path); setEditing(true); }}>{path.split(/[\\/]/).pop()}</button>
          <button className="ghost icon" title={choice.pinned ? "取消固定，跟随新文件" : "固定当前文件"} aria-pressed={choice.pinned}
            onClick={() => selectPreview(agent, path, !choice.pinned, false)}><Pin size={15} /></button>
        </header>
      )}
      {path ? <LiveFile key={path} path={path} agent={agent} /> : (
        <div className="pv-empty">
          <Files size={32} strokeWidth={1.4} />
          <strong>预览会话文件</strong>
          <span>从文件树打开演示文稿、文档或图片。<br/>文件保存后，预览会自动更新。</span>
          <button type="button" className="ghost" onClick={browse}>浏览工作目录</button>
        </div>
      )}
      <label className="pv-auto"><input type="checkbox" checked={auto} onChange={e => {
        setAuto(e.target.checked);
        localStorage.setItem("crossagents.autoPreview", e.target.checked ? "on" : "off");
      }} />新成品自动打开预览</label>
    </div>
  );
}

function LiveFile({ agent, path }: Source) {
  const kind = previewKind(path);
  const [visible, setVisible] = useState(!document.hidden);
  const [version, setVersion] = useState("");
  const [retry, setRetry] = useState(0);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(100);
  const [expanded, setExpanded] = useState(false);
  const [frame, setFrame] = useState<Frame>();
  const [previous, setPrevious] = useState<Frame>();
  const [compare, setCompare] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [probeError, setProbeError] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const current = useRef<Frame | undefined>(undefined);
  const [openedCopy, setOpenedCopy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  useEffect(() => {
    if (!visible) return;
    return watchRevision(() => api.agentPreview(agent, path), v => {
      setVersion(v);
      setProbeError("");
    }, reason => setProbeError(errorText(reason)));
  }, [agent, path, visible, retry]);

  useEffect(() => {
    if (!visible || !version) return;
    let live = true;
    async function load() {
      setError("");
      setFetching(true);
      let next: Frame;
      if (kind === "pages") {
        const data = await api.agentPreview(agent, path, version, page);
        if (!live || !data.jpeg || !data.pages) return;
        next = { version, page: Math.min(page, data.pages), pages: data.pages, src: "data:image/jpeg;base64," + data.jpeg };
      } else {
        const media = await loadAgentMedia(agent, path, undefined, version);
        if (!live) return;
        const text = kind === "html" || kind === "markdown";
        if (text && media.size > 2 * 1024 * 1024) throw new Error("文本超过 2 MiB，请下载查看");
        next = { version, page: 1, pages: 1, src: media.url, text: text ? await media.blob.text() : undefined };
      }
      if (!live) return;
      const old = current.current;
      if (old?.version !== version || old.page !== next.page) {
        setPrevious(old?.page === next.page ? old : undefined);
        setCompare(false);
      }
      current.current = next;
      setFrame(next);
      setPage(next.page);
    }
    void load().catch(e => { if (live) setError(errorText(e)); }).finally(() => { if (live) setFetching(false); });
    return () => { live = false; };
  }, [agent, path, kind, version, page, visible, retry]);

  async function download() {
    setSaving(true);
    setSaveError("");
    try {
      const latest = probeError ? undefined : await api.agentPreview(agent, path);
      const media = await loadAgentMedia(agent, path, undefined, latest?.version);
      await saveBlob(media.blob, media.name);
    } catch (e) { setSaveError(errorText(e)); }
    finally { setSaving(false); }
  }

  const bridge = getBridge();
  async function openExternal() {
    try {
      const opened = await bridge?.openPath?.(scopePath({kind: "agent", agent}), path);
      setOpenedCopy(!!opened?.copy);
    } catch (e) { setSaveError(errorText(e)); }
  }

  const pages = frame?.pages ?? 1;
  const message = probeError || error;
  const shown = compare && previous ? previous : frame;
  const visual = kind === "pages" || kind === "image";
  const status = message ? "同步失败" : !version ? "检查文件…" : fetching || !frame || frame.version !== version ? "更新中…" : compare ? "上一版" : "实时同步";
  const content = (
    <>
      <div className="pv-bar pv-controls">
        <span className={message ? "pv-warn" : "pv-state"} role="status">{status}</span>
        <button className="ghost icon" aria-label="刷新预览" title="刷新预览" onClick={() => setRetry(n => n + 1)}><RefreshCw size={14}/></button>
        <span style={{flex: 1}} />
        {previous && visual && <button className="ghost small" aria-pressed={compare} onClick={() => setCompare(!compare)}>{compare ? "当前版" : "上一版"}</button>}
        {bridge?.openPath && <button className="ghost icon" onClick={() => void openExternal()} title="用默认程序打开（远程文件为副本）" aria-label="用默认程序打开"><ExternalLink size={15} /></button>}
        <button className="ghost icon" disabled={saving} onClick={() => void download()} title="下载最新源文件" aria-label="下载最新源文件"><Download size={16}/></button>
        <button className="ghost icon" onClick={() => setExpanded(!expanded)} title={expanded ? "退出放大" : "放大预览"} aria-label={expanded ? "退出放大" : "放大预览"}>
          {expanded ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}
        </button>
      </div>
      {openedCopy && <div className="fv-banner" role="status">打开的是副本，改动不会写回中心</div>}
      {(message || saveError) && <div role="alert" className="pv-error">{saveError || message}{message && frame && " · 保留上次预览"}</div>}
      <div className="pv-stage">
        {shown ? <PreviewContent kind={kind} path={path} frame={shown} zoom={zoom} /> :
          !message && <span className="muted small">正在准备预览…</span>}
      </div>
      {visual && frame && (
        <div className="pv-bar pv-pages">
          {kind === "pages" && <>
            <button className="ghost icon" disabled={page <= 1} onClick={() => setPage(page - 1)} aria-label="上一页"><ChevronLeft size={17}/></button>
            <span>{page} / {pages}</span>
            <button className="ghost icon" disabled={page >= pages} onClick={() => setPage(page + 1)} aria-label="下一页"><ChevronRight size={17}/></button>
            <button className="ghost small" disabled={compare || fetching || !!message} onClick={() => {
              window.dispatchEvent(new CustomEvent("preview-quote", { detail: { agent, text: path + " 第 " + page + " 页：" } }));
              setExpanded(false);
            }}>引用此页</button>
          </>}
          <span style={{flex: 1}} />
          <button className="ghost icon" aria-label="缩小" disabled={zoom <= 50} onClick={() => setZoom(zoom-25)}><Minus size={14}/></button>
          <button className="ghost small" title="适应窗口" onClick={() => setZoom(100)}>{zoom}%</button>
          <button className="ghost icon" aria-label="放大" disabled={zoom >= 300} onClick={() => setZoom(zoom+25)}><Plus size={14}/></button>
        </div>
      )}
      {visible && frame && pages > 1 && <div className="pv-strip">
        {Array.from({length: Math.min(pages, 5)}, (_, i) => Math.max(1, Math.min(page-2, pages-4)) + i).map(n =>
          <Thumbnail key={frame.version + ":" + n} agent={agent} path={path} page={n} version={frame.version} active={page === n} onPick={() => setPage(n)} />
        )}
      </div>}
    </>
  );
  useEffect(() => { if (expanded) dialog.current?.showModal(); }, [expanded]);
  return expanded ? <dialog className="pv-modal" ref={dialog} onCancel={() => setExpanded(false)}>{content}</dialog> : content;
}

function PreviewContent({ kind, path, frame, zoom }: {
  kind: ReturnType<typeof previewKind>; path: string; frame: Frame; zoom: number;
}) {
  switch (kind) {
    case "image":
    case "pages":
      return <img alt={path + " 第 " + frame.page + " 页"} src={frame.src}
        style={{ width: zoom + "%", maxHeight: zoom <= 100 ? "100%" : undefined }} />;
    case "video": return <video controls src={frame.src} />;
    case "audio": return <audio controls src={frame.src} />;
    case "html": {
      const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`;
      return <iframe title={path} sandbox="" referrerPolicy="no-referrer" srcDoc={csp + frame.text} />;
    }
    default: return <article><Prose doc text={frame.text ?? ""} /></article>;
  }
}

function Thumbnail({ agent, path, version, page, active, onPick }: Source & { version: string; page: number; active: boolean; onPick: () => void }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    let live = true;
    void api.agentPreview(agent, path, version, page, true).then(data => {
      if (live && data.jpeg) setSrc("data:image/jpeg;base64," + data.jpeg);
    }, () => {});
    return () => { live = false; };
  }, [agent, path, page, version]);
  return <button type="button" aria-pressed={active} aria-label={"第 " + page + " 页"} onClick={onPick}>
    {src && <img alt="" src={src} />}<span>{page}</span>
  </button>;
}
