export const FIT = { scale: 1, x: 0, y: 0 };
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 10;

type View = typeof FIT;
type Size = { width: number; height: number };

/** Keep the original fitted area covered when enlarged, and center smaller images. */
export function boundView(view: View, size: Size): View {
  if (view.scale <= 1) return { scale: view.scale, x: 0, y: 0 };
  const limit = (offset: number, length: number) => {
    const extra = length * (view.scale - 1) / 2;
    return Math.max(-extra, Math.min(extra, offset));
  };
  return { scale: view.scale, x: limit(view.x, size.width), y: limit(view.y, size.height) };
}

/** Anchor coordinates are relative to the center of the viewport. */
export function zoomAt(view: View, factor: number, size: Size, x = 0, y = 0): View {
  const scale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, view.scale * factor));
  const ratio = scale / view.scale;
  return boundView({ scale, x: x + (view.x - x) * ratio, y: y + (view.y - y) * ratio }, size);
}
