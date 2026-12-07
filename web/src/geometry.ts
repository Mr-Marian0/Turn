import type { CanvasNode, Viewport } from './types';

export const SIZES = {
  session: { w: 400, h: 340 },
  turn: { w: 440, h: 380 },
  draft: { w: 400, h: 250 },
  note: { w: 260, h: 170 },
  collapsedH: 58,
};

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const nodeRect = (n: CanvasNode): Rect => ({ x: n.x, y: n.y, w: n.w, h: n.collapsed ? SIZES.collapsedH : n.h });

export function overlaps(a: Rect, b: Rect, pad = 24) {
  return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
}

/** First free spot scanning downward then rightward from (x, y). */
export function findFreeSpot(nodes: CanvasNode[], x: number, y: number, w: number, h: number): { x: number; y: number } {
  const rects = nodes.filter((n) => !n.hidden).map(nodeRect);
  for (let col = 0; col < 12; col++) {
    for (let row = 0; row < 14; row++) {
      const r = { x: x + col * (w + 60), y: y + row * 70, w, h };
      if (!rects.some((o) => overlaps(o, r))) return { x: r.x, y: r.y };
    }
  }
  return { x, y };
}

export function screenToWorld(v: Viewport, sx: number, sy: number) {
  return { x: (sx - v.x) / v.zoom, y: (sy - v.y) / v.zoom };
}

export function clampZoom(z: number) {
  return Math.min(2, Math.max(0.12, z));
}

/** Viewport centring a rect in a screen of size (sw, sh). */
export function viewportFor(r: Rect, sw: number, sh: number, maxZoom = 1, pad = 80): Viewport {
  const zoom = clampZoom(Math.min(maxZoom, (sw - pad * 2) / Math.max(r.w, 1), (sh - pad * 2) / Math.max(r.h, 1)));
  return { zoom, x: sw / 2 - (r.x + r.w / 2) * zoom, y: sh / 2 - (r.y + r.h / 2) * zoom };
}

export function boundsOf(rects: Rect[]): Rect | null {
  if (!rects.length) return null;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const r of rects) {
    x1 = Math.min(x1, r.x);
    y1 = Math.min(y1, r.y);
    x2 = Math.max(x2, r.x + r.w);
    y2 = Math.max(y2, r.y + r.h);
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

// ---------- project colour: the "spine" ----------
const SPINES = ['#7fb7a4', '#8fa6e8', '#d98a9b', '#b49ae0', '#6fb8d6', '#c7b56b', '#e38d6a', '#a3c46f'];
export function projectColor(key: string | null | undefined) {
  if (!key) return '#6b7380';
  let h = 2166136261;
  const k = key.toLowerCase();
  for (let i = 0; i < k.length; i++) h = Math.imul(h ^ k.charCodeAt(i), 16777619);
  return SPINES[Math.abs(h) % SPINES.length];
}

export function projectName(cwd: string | null | undefined) {
  if (!cwd) return 'Unknown project';
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

export function timeAgo(ms: number | string | undefined | null) {
  if (!ms) return '';
  const t = typeof ms === 'string' ? Date.parse(ms) : ms;
  const d = (Date.now() - t) / 1000;
  if (d < 45) return 'just now';
  if (d < 3600) return `${Math.round(d / 60)}m ago`;
  if (d < 86400) return `${Math.round(d / 3600)}h ago`;
  if (d < 86400 * 7) return `${Math.round(d / 86400)}d ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
