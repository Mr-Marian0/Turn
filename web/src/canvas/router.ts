import type { Rect } from '../geometry';

/**
 * Line routing that goes around cards.
 *
 * A connection keeps its plain curve unless that curve would cross a card. Then it is routed as
 * horizontal/vertical segments with rounded corners, found with A* on a sparse grid made from the
 * borders of nearby cards (an "orthogonal visibility" grid). Turns cost extra, so routes prefer
 * few bends. If no route exists the curve is kept.
 */
export type Pt = { x: number; y: number };
type Side = 'l' | 'r' | 't' | 'b';

const STUB = 26; // straight run out of a card before the first turn
const MARGIN = 16; // clearance kept around cards
const BEND = 70; // cost of one turn, in pixels of length
const REACH = 360; // how far around the two ends the router looks for a way past

const clamp = (v: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : Math.min(Math.max(v, lo), hi));
const center = (r: Rect): Pt => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
const inflate = (r: Rect, m: number): Rect => ({ x: r.x - m, y: r.y - m, w: r.w + m * 2, h: r.h + m * 2 });
const inside = (p: Pt, r: Rect) => p.x > r.x + 0.5 && p.x < r.x + r.w - 0.5 && p.y > r.y + 0.5 && p.y < r.y + r.h - 0.5;

export function sidesFor(a: Rect, b: Rect): [Side, Side] {
  const ca = center(a), cb = center(b);
  const dx = cb.x - ca.x, dy = cb.y - ca.y;
  if (Math.abs(dx) * 0.8 >= Math.abs(dy)) return dx >= 0 ? ['r', 'l'] : ['l', 'r'];
  return dy >= 0 ? ['b', 't'] : ['t', 'b'];
}

function anchor(r: Rect, s: Side, toward: Pt): Pt {
  if (s === 'r' || s === 'l') return { x: s === 'r' ? r.x + r.w : r.x, y: clamp(toward.y, r.y + 28, r.y + r.h - 28) };
  return { x: clamp(toward.x, r.x + 40, r.x + r.w - 40), y: s === 'b' ? r.y + r.h : r.y };
}

function step(p: Pt, s: Side, d: number): Pt {
  return s === 'r' ? { x: p.x + d, y: p.y } : s === 'l' ? { x: p.x - d, y: p.y } : s === 'b' ? { x: p.x, y: p.y + d } : { x: p.x, y: p.y - d };
}

/** Does the cubic curve between two cards cross any obstacle? (sampled) */
export function curveBlocked(pts: [Pt, Pt, Pt, Pt], obstacles: Rect[]) {
  const [p0, c1, c2, p3] = pts;
  for (let i = 2; i <= 18; i++) {
    const t = i / 20, u = 1 - t;
    const p = {
      x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p3.y,
    };
    if (obstacles.some((o) => inside(p, inflate(o, 4)))) return true;
  }
  return false;
}

// direction indices: 0 right, 1 left, 2 down, 3 up
const DIR_OF: Record<Side, number> = { r: 0, l: 1, b: 2, t: 3 };
const INWARD: Record<Side, number> = { r: 1, l: 0, b: 3, t: 2 };

/** Orthogonal route from card a to card b avoiding `obstacles` (which may include a and b). */
export function route(a: Rect, b: Rect, obstacles: Rect[]): Pt[] | null {
  const [sa, sb] = sidesFor(a, b);
  const p0 = anchor(a, sa, center(b));
  const p3 = anchor(b, sb, center(a));
  const p1 = step(p0, sa, STUB);
  const p2 = step(p3, sb, STUB);

  const region = {
    x: Math.min(p1.x, p2.x) - REACH, y: Math.min(p1.y, p2.y) - REACH,
    x2: Math.max(p1.x, p2.x) + REACH, y2: Math.max(p1.y, p2.y) + REACH,
  };
  const obs = obstacles
    .map((o) => inflate(o, MARGIN))
    .filter((o) => o.x < region.x2 && o.x + o.w > region.x && o.y < region.y2 && o.y + o.h > region.y);
  if (obs.some((o) => inside(p1, o) || inside(p2, o))) return null;

  const xs = new Set([p1.x, p2.x, (p1.x + p2.x) / 2]);
  const ys = new Set([p1.y, p2.y, (p1.y + p2.y) / 2]);
  let minX = region.x, maxX = region.x2, minY = region.y, maxY = region.y2;
  for (const o of obs) {
    xs.add(o.x); xs.add(o.x + o.w); ys.add(o.y); ys.add(o.y + o.h);
    minX = Math.min(minX, o.x - 30); maxX = Math.max(maxX, o.x + o.w + 30);
    minY = Math.min(minY, o.y - 30); maxY = Math.max(maxY, o.y + o.h + 30);
  }
  xs.add(minX); xs.add(maxX); ys.add(minY); ys.add(maxY);
  const X = [...xs].sort((m, n) => m - n);
  const Y = [...ys].sort((m, n) => m - n);
  const W = X.length, H = Y.length;
  if (W * H > 12000) return null; // pathological crowd: keep the curve

  const blocked = (x: number, y: number) => obs.some((o) => inside({ x, y }, o));
  const si = X.indexOf(p1.x), sj = Y.indexOf(p1.y), gi = X.indexOf(p2.x), gj = Y.indexOf(p2.y);
  const idx = (i: number, j: number, d: number) => ((i * H + j) << 2) | d;

  const N = W * H * 4;
  const cost = new Float64Array(N).fill(Infinity);
  const prev = new Int32Array(N).fill(-1);
  const heap = new MinHeap();
  const h = (i: number, j: number) => Math.abs(X[i] - X[gi]) + Math.abs(Y[j] - Y[gj]);
  const start = idx(si, sj, DIR_OF[sa]);
  cost[start] = 0;
  heap.push(start, h(si, sj));
  const goalDir = INWARD[sb];
  let best = -1;

  while (heap.size) {
    const s = heap.pop();
    const d = s & 3, cell = s >> 2, i = Math.floor(cell / H), j = cell % H;
    const c = cost[s];
    if (c > cost[s]) continue; // stale heap entry
    if (i === gi && j === gj) {
      best = s; // the end penalty is already in the cost, so the first arrival is the cheapest
      break;
    }
    for (let nd = 0; nd < 4; nd++) {
      if ((d ^ 1) === nd && d >> 1 === nd >> 1) continue; // no U-turns
      const ni = nd === 0 ? i + 1 : nd === 1 ? i - 1 : i;
      const nj = nd === 2 ? j + 1 : nd === 3 ? j - 1 : j;
      if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
      if (blocked(X[ni], Y[nj]) || blocked((X[i] + X[ni]) / 2, (Y[j] + Y[nj]) / 2)) continue;
      const arrivesSideways = ni === gi && nj === gj && nd !== goalDir; // would need a last turn into the card
      const nc = c + Math.abs(X[ni] - X[i]) + Math.abs(Y[nj] - Y[j]) + (nd === d ? 0 : BEND) + (arrivesSideways ? BEND : 0);
      const ns = idx(ni, nj, nd);
      if (nc < cost[ns]) {
        cost[ns] = nc;
        prev[ns] = s;
        heap.push(ns, nc + h(ni, nj));
      }
    }
  }
  if (best < 0) return null;

  const cells: Pt[] = [];
  for (let s = best; s >= 0; s = prev[s]) {
    const cell = s >> 2;
    cells.push({ x: X[Math.floor(cell / H)], y: Y[cell % H] });
  }
  cells.reverse();
  return simplify([p0, ...cells, p3]);
}

function simplify(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && last.x === p.x && last.y === p.y) continue;
    if (out.length >= 2) {
      const a = out[out.length - 2];
      if ((a.x === last.x && last.x === p.x) || (a.y === last.y && last.y === p.y)) out.pop();
    }
    out.push(p);
  }
  return out;
}

/** SVG path for a polyline with rounded corners, plus its midpoint (for labels/markers) and end. */
export function roundedPath(pts: Pt[], radius = 14) {
  let d = `M${pts[0].x},${pts[0].y}`;
  for (let k = 1; k < pts.length - 1; k++) {
    const a = pts[k - 1], p = pts[k], b = pts[k + 1];
    const r = Math.min(radius, dist(a, p) / 2, dist(p, b) / 2);
    const p1 = toward(p, a, r), p2 = toward(p, b, r);
    d += ` L${p1.x},${p1.y} Q${p.x},${p.y} ${p2.x},${p2.y}`;
  }
  const end = pts[pts.length - 1];
  d += ` L${end.x},${end.y}`;
  // midpoint along the length
  let total = 0;
  for (let k = 1; k < pts.length; k++) total += dist(pts[k - 1], pts[k]);
  let left = total / 2, mid = pts[0];
  for (let k = 1; k < pts.length; k++) {
    const seg = dist(pts[k - 1], pts[k]);
    if (left <= seg) {
      mid = toward(pts[k - 1], pts[k], left);
      break;
    }
    left -= seg;
  }
  return { d, mx: mid.x, my: mid.y, x1: pts[0].x, y1: pts[0].y, x2: end.x, y2: end.y };
}

const dist = (a: Pt, b: Pt) => Math.hypot(b.x - a.x, b.y - a.y);
function toward(from: Pt, to: Pt, len: number): Pt {
  const l = dist(from, to) || 1;
  return { x: from.x + ((to.x - from.x) / l) * len, y: from.y + ((to.y - from.y) / l) * len };
}

class MinHeap {
  private k: number[] = [];
  private p: number[] = [];
  get size() {
    return this.k.length;
  }
  push(key: number, pri: number) {
    const k = this.k, p = this.p;
    let i = k.length;
    k.push(key);
    p.push(pri);
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (p[up] <= pri) break;
      k[i] = k[up]; p[i] = p[up];
      i = up;
    }
    k[i] = key; p[i] = pri;
  }
  pop(): number {
    const k = this.k, p = this.p;
    const top = k[0];
    const lk = k.pop()!, lp = p.pop()!;
    if (k.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= k.length) break;
        if (c + 1 < k.length && p[c + 1] < p[c]) c++;
        if (p[c] >= lp) break;
        k[i] = k[c]; p[i] = p[c];
        i = c;
      }
      k[i] = lk; p[i] = lp;
    }
    return top;
  }
}
