// A scrollbar drawn by the page, even on systems that hide native scrollbars. Both the
// conversation and the dock tabs keep the real scroll position in the native scroller.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

const MIN_THUMB = 28;
const X = { viewport: "clientWidth", length: "scrollWidth", offset: "scrollLeft", pointer: "clientX", start: "left" } as const;
const Y = { viewport: "clientHeight", length: "scrollHeight", offset: "scrollTop", pointer: "clientY", start: "top" } as const;

export function ScrollThumb({ scroller, horizontal = false }: { scroller: RefObject<HTMLDivElement | null>; horizontal?: boolean }) {
  const axis = horizontal ? X : Y;
  const track = useRef<HTMLDivElement>(null);
  const [geo, setGeo] = useState({ offset: 0, size: 0 });
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const update = () => {
      const length = track.current?.[axis.viewport] ?? el[axis.viewport];
      const range = el[axis.length] - el[axis.viewport];
      if (range <= 1) return setGeo({ offset: 0, size: 0 });
      const size = Math.min(length, Math.max(MIN_THUMB, (el[axis.viewport] / el[axis.length]) * length));
      const offset = (Math.min(Math.max(el[axis.offset], 0), range) / range) * (length - size);
      setGeo({ offset, size });
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    // Both a streaming reply and a page title arriving late can change the content length.
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, [scroller, axis]);

  /** Distance the content moves per pixel of thumb movement. */
  const ratio = () => {
    const el = scroller.current!;
    const length = track.current![axis.viewport];
    return (el[axis.length] - el[axis.viewport]) / Math.max(1, length - geo.size);
  };

  const drag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = scroller.current;
    if (!el) return;
    const start = e[axis.pointer];
    const initial = el[axis.offset];
    const k = ratio();
    setDragging(true);
    const move = (ev: PointerEvent) => {
      el[axis.offset] = initial + (ev[axis.pointer] - start) * k;
    };
    const up = () => {
      setDragging(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  // A click on the track centres the thumb there.
  const jump = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = scroller.current;
    const box = track.current?.getBoundingClientRect();
    if (!el || !box || e.button !== 0) return;
    el[axis.offset] = (e[axis.pointer] - box[axis.start] - geo.size / 2) * ratio();
  };

  const prefix = horizontal ? "tab-scroll" : "scroll";
  const style = horizontal
    ? { width: geo.size, transform: `translateX(${geo.offset}px)` }
    : { height: geo.size, transform: `translateY(${geo.offset}px)` };
  return (
    <div className={`${prefix}-track ${geo.size ? "" : "off"} ${dragging ? "dragging" : ""}`} ref={track} onPointerDown={jump} aria-hidden="true">
      <div className={`${prefix}-thumb`} style={style} onPointerDown={drag} />
    </div>
  );
}
