import assert from "node:assert/strict";
import { test } from "node:test";
import { boundView, FIT, MAX_ZOOM, MIN_ZOOM, zoomAt } from "./imageZoom.ts";

const size = { width: 800, height: 400 };

test("zoom keeps the same detail under the cursor, even after a pan", () => {
  const view = { scale: 2, x: -120, y: 70 };
  const next = zoomAt(view, 1.25, size, 200, -30);
  assert.deepEqual(next, { scale: 2.5, x: -200, y: 95 });
  assert.deepEqual(zoomAt(next, 0.8, size, 200, -30), view);
});

test("pan, resize and zoom-out never lose the picture offscreen", () => {
  const panned = boundView({ scale: 2, x: 900, y: -700 }, size);
  assert.deepEqual(panned, { scale: 2, x: 400, y: -200 });
  assert.deepEqual(boundView(panned, { width: 200, height: 300 }), { scale: 2, x: 100, y: -150 });
  assert.deepEqual(zoomAt(panned, 0.5, size, 300, 60), FIT);
  assert.deepEqual(zoomAt(panned, 0.01, size), { ...FIT, scale: MIN_ZOOM });
  assert.deepEqual(zoomAt(FIT, 100, size), { ...FIT, scale: MAX_ZOOM });
});
