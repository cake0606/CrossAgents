import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Minus, Plus, RotateCcw, X } from "lucide-react";
import { boundView, FIT, MAX_ZOOM, MIN_ZOOM, zoomAt } from "./lib/imageZoom";

function sizeOf(img: HTMLImageElement) {
  return { width: img.offsetWidth, height: img.offsetHeight };
}

export function ImageLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const [view, setView] = useState(FIT);

  const zoom = useCallback((factor: number, pointer?: { clientX: number; clientY: number }) => {
    const img = image.current!;
    const size = sizeOf(img);
    const rect = img.parentElement!.getBoundingClientRect();
    const x = pointer && Number.isFinite(pointer.clientX) ? pointer.clientX - rect.left - rect.width / 2 : 0;
    const y = pointer && Number.isFinite(pointer.clientY) ? pointer.clientY - rect.top - rect.height / 2 : 0;
    setView(prev => zoomAt(prev, factor, size, x, y));
  }, []);

  useLayoutEffect(() => {
    const modal = dialog.current!;
    const img = image.current!;
    modal.showModal();
    const resize = new ResizeObserver(() => {
      const size = sizeOf(img);
      setView(prev => boundView(prev, size));
    });
    resize.observe(img);

    // WKWebView reports trackpad pinch as cumulative GestureEvent.scale.
    // Other engines use Ctrl+wheel. Native non-passive listeners prevent page zoom.
    let pinch: number | undefined;
    function gesture(e: Event) {
      e.preventDefault();
      const event = e as MouseEvent & { scale: number };
      if (e.type === "gestureend") {
        pinch = undefined;
      } else if (event.scale > 0) {
        if (pinch) zoom(event.scale / pinch, event);
        pinch = event.scale;
      }
    }
    function wheel(e: WheelEvent) {
      e.preventDefault();
      if (pinch || !e.deltaY) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
      const delta = e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0025);
      zoom(Math.exp(-Math.max(-0.5, Math.min(0.5, delta))), e);
    }
    const gestures = ["gesturestart", "gesturechange", "gestureend"];
    for (const type of gestures) modal.addEventListener(type, gesture, { passive: false });
    modal.addEventListener("wheel", wheel, { passive: false });
    return () => {
      resize.disconnect();
      for (const type of gestures) modal.removeEventListener(type, gesture);
      modal.removeEventListener("wheel", wheel);
      modal.close();
    };
  }, [zoom]);

  return createPortal(
    <dialog ref={dialog} className="lightbox" aria-label={alt || "图片预览"} onCancel={onClose}
      onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === "Escape") onClose();
        else if (e.key === "+" || e.key === "=") zoom(1.25);
        else if (e.key === "-") zoom(0.8);
        else if (e.key === "0") setView(FIT);
        else return;
        e.preventDefault();
      }}>
      <div className="lightbox-stage" onClick={e => {
        if (e.target === e.currentTarget || view.scale <= 1) onClose();
      }}>
        <img ref={image} src={src} alt={alt} draggable={false}
          className={view.scale > 1 ? "pannable" : undefined}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          onPointerDown={e => {
            if (view.scale <= 1 || e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { id: e.pointerId, x: e.clientX - view.x, y: e.clientY - view.y };
          }}
          onPointerMove={e => {
            const start = drag.current;
            if (!start || start.id !== e.pointerId) return;
            const size = sizeOf(e.currentTarget);
            const x = e.clientX - start.x;
            const y = e.clientY - start.y;
            setView(prev => boundView({ ...prev, x, y }, size));
          }}
          onPointerUp={() => { drag.current = null; }}
          onLostPointerCapture={() => { drag.current = null; }}
        />
      </div>
      <div className="lightbox-tools" role="group" aria-label="图片工具">
        <button type="button" aria-label="缩小" title="缩小 (-)" disabled={view.scale <= MIN_ZOOM} onClick={() => zoom(0.8)}><Minus size={18} /></button>
        <output>{Math.round(view.scale * 100)}%</output>
        <button type="button" aria-label="放大" title="放大 (+)" disabled={view.scale >= MAX_ZOOM} onClick={() => zoom(1.25)}><Plus size={18} /></button>
        <button type="button" aria-label="复位" title="复位 (0)" onClick={() => setView(FIT)}><RotateCcw size={16} />复位</button>
        <button type="button" aria-label="关闭图片" title="关闭 (Esc)" onClick={onClose}><X size={18} /></button>
      </div>
    </dialog>,
    document.body,
  );
}
