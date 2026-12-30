/**
 * The little CSS a workspace needs, injected once as a single <style> element
 * and removed when the last workspace is disposed.
 *
 * Structure:
 *   container (yours; must have a definite height)
 *   └─ .whgl-workspace        fills the container, positioning context
 *      ├─ canvas.whgl-canvas  the ONE GL canvas, absolutely behind everything
 *      └─ .whgl-grid          CSS grid of cells, absolutely on top
 *         └─ .whgl-cell       one per view (grid-column/row: span n)
 *            └─ canvas.whgl-overlay   transparent 2D labels, fills the cell
 *
 * Both canvases are sized by CSS (100% of their box), so changing their
 * backing-store size never changes layout; that is what makes it safe to
 * render synchronously from a ResizeObserver callback.
 */

import { THEME } from './overlay';

const STYLE_ID = 'whitehatgl-style';

const CSS = `
.whgl-workspace {
  position: relative;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  contain: layout paint;
  background: ${THEME.background};
  color: ${THEME.text};
  font: ${THEME.fontSize}px ${THEME.fontFamily};
}
.whgl-canvas {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  display: block;
}
.whgl-grid {
  position: absolute;
  inset: 0;
  display: grid;
  grid-auto-rows: minmax(0, 1fr);
  gap: 0;
}
.whgl-cell {
  position: relative;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  box-shadow: inset 0 0 0 1px rgba(159, 176, 192, 0.07);
}
.whgl-overlay {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  display: block;
  pointer-events: none;
}
`;

/** Live workspaces per document (a workspace may live in an iframe or popup document). */
const refs = new WeakMap<Document, number>();

export function acquireStyle(doc: Document): void {
  refs.set(doc, (refs.get(doc) ?? 0) + 1);
  if (doc.getElementById(STYLE_ID)) return;
  const el = doc.createElement('style');
  el.id = STYLE_ID;
  el.textContent = CSS;
  doc.head.appendChild(el);
}

export function releaseStyle(doc: Document): void {
  const n = Math.max(0, (refs.get(doc) ?? 0) - 1);
  refs.set(doc, n);
  if (n === 0) doc.getElementById(STYLE_ID)?.remove();
}
