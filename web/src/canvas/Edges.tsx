import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getState, useStore } from '../store';
import { cardsOf, drawInPath, foldedAway, groupMemberIds, groupRect, isFresh, isShown, select } from '../actions';
import { curveBlocked, roundedPath, route, type Pt } from './router';
import { nodeRect, projectColor, type Rect } from '../geometry';
import type { CanvasEdge, CanvasNode } from '../types';

export function anchorPath(a: Rect, b: Rect) {
  const acx = a.x + a.w / 2, acy = a.y + a.h / 2;
  const bcx = b.x + b.w / 2, bcy = b.y + b.h / 2;
  const dx = bcx - acx, dy = bcy - acy;
  let x1, y1, x2, y2, c1x, c1y, c2x, c2y;
  if (Math.abs(dx) * 0.8 >= Math.abs(dy)) {
    const dir = Math.sign(dx) || 1;
    x1 = dir > 0 ? a.x + a.w : a.x;
    y1 = Math.min(Math.max(bcy, a.y + 28), a.y + a.h - 28);
    x2 = dir > 0 ? b.x : b.x + b.w;
    y2 = Math.min(Math.max(acy, b.y + 28), b.y + b.h - 28);
    const k = Math.max(50, Math.abs(x2 - x1) * 0.45);
    c1x = x1 + dir * k; c1y = y1; c2x = x2 - dir * k; c2y = y2;
  } else {
    const dir = Math.sign(dy) || 1;
    x1 = Math.min(Math.max(bcx, a.x + 40), a.x + a.w - 40);
    y1 = dir > 0 ? a.y + a.h : a.y;
    x2 = Math.min(Math.max(acx, b.x + 40), b.x + b.w - 40);
    y2 = dir > 0 ? b.y : b.y + b.h;
    const k = Math.max(50, Math.abs(y2 - y1) * 0.45);
    c1x = x1; c1y = y1 + dir * k; c2x = x2; c2y = y2 - dir * k;
  }
  const pts: [Pt, Pt, Pt, Pt] = [{ x: x1, y: y1 }, { x: c1x, y: c1y }, { x: c2x, y: c2y }, { x: x2, y: y2 }];
  return { pts, d: `M${x1},${y1} C${c1x},${c1y} ${c2x},${c2y} ${x2},${y2}`, mx: (x1 + 3 * c1x + 3 * c2x + x2) / 8, my: (y1 + 3 * c1y + 3 * c2y + y2) / 8, x1, y1, x2, y2 };
}

function colorFor(n: CanvasNode | undefined) {
  if (!n) return '#6b7380';
  const { ws, sessions } = getState();
  const owner = n.kind === 'turn' && n.turn ? ws.nodes[n.turn.ownerId] : n;
  const sid = owner?.sessionId;
  const cwd = (sid && sessions[sid]?.cwd) || owner?.draft?.cwd || (owner?.draft?.sourceSessionId && sessions[owner.draft.sourceSessionId]?.cwd);
  return projectColor(cwd || null);
}

type PathData = { d: string; mx: number; my: number; x1: number; y1: number; x2: number; y2: number };
type Resolved = { edge: CanvasEdge; from: CanvasNode; to: CanvasNode; ra: Rect; rb: Rect; key: string };

const rectKey = (r: Rect) => `${r.x},${r.y},${r.w},${r.h}`;

export const Edges = memo(function Edges({ visibleIds, link }: { visibleIds: CanvasNode[]; link: null | { from: string; x: number; y: number } }) {
  const nodes = useStore((s) => s.ws.nodes);
  const edges = useStore((s) => s.ws.edges);
  const selectedEdge = useStore((s) => s.selection.edge);
  const selectedNodes = useStore((s) => s.selection.nodes);
  const hiddenLines = useStore((s) => s.ws.settings.hiddenLines);
  const vis = useMemo(() => new Set(visibleIds.map((n) => n.id)), [visibleIds]);

  // Conversation order: session → card #1 → #2 → … Derived from the cards themselves (stored
  // 'turn' edges from older workspaces are ignored), so hiding or slicing a card re-threads the line.
  // A folded conversation has no order line: its cards are in the stack.
  const sequence = useMemo(() => {
    const out: CanvasEdge[] = [];
    const ws = getState().ws;
    for (const owner of Object.values(nodes)) {
      if (owner.kind !== 'session' && owner.kind !== 'draft') continue;
      if (owner.folded && !owner.hidden) continue;
      const chain = [...(owner.hidden ? [] : [owner]), ...cardsOf(owner.id, ws)];
      for (let i = 1; i < chain.length; i++) out.push({ id: `seq:${chain[i - 1].id}:${chain[i].id}`, from: chain[i - 1].id, to: chain[i].id, kind: 'turn', createdAt: 0 });
    }
    return out;
  }, [nodes]);

  // Endpoints as drawn: a card folded into its stack is stood in for by its conversation card,
  // so connections to it stay visible. Kinds switched off in the Lines menu are left out.
  const resolved = useMemo(() => {
    const ws = getState().ws;
    const stand = (n: CanvasNode) => (foldedAway(n, ws) ? ws.nodes[n.turn!.ownerId] : n);
    const out: Resolved[] = [];
    for (const e of [...Object.values(edges).filter((x) => x.kind !== 'turn'), ...sequence]) {
      if (hiddenLines?.[e.kind]) continue;
      const a0 = nodes[e.from], b0 = nodes[e.to];
      if (!a0 || !b0 || a0.hidden || b0.hidden) continue;
      const from = stand(a0), to = stand(b0);
      if (!from || !to || from.id === to.id) continue;
      const ra = nodeRect(from);
      const rb = (e.toGroup && groupRect(to.id, ws)) || nodeRect(to);
      out.push({ edge: e, from, to, ra, rb, key: `${rectKey(ra)}|${rectKey(rb)}` });
    }
    return out;
  }, [nodes, edges, sequence, hiddenLines]);

  const shown = resolved.filter((r) => vis.has(r.from.id) || vis.has(r.to.id));

  // Routing runs once things settle (not on every frame of a drag): lines that would cross a card
  // get a path around it. Until then, and for unblocked lines, the plain curve is drawn.
  const [routes, setRoutes] = useState<Map<string, { key: string; p: PathData }>>(new Map());
  useEffect(() => {
    const t = window.setTimeout(() => {
      const ws = getState().ws;
      const cards = Object.values(ws.nodes).filter((n) => isShown(n, ws)).map((n) => ({ id: n.id, r: nodeRect(n) }));
      const next = new Map<string, { key: string; p: PathData }>();
      for (const r of shown) {
        const skip = new Set([r.from.id, r.to.id, ...(r.edge.toGroup ? groupMemberIds(r.to.id, ws) : [])]);
        const others = cards.filter((c) => !skip.has(c.id)).map((c) => c.r);
        if (!others.length || !curveBlocked(anchorPath(r.ra, r.rb).pts, others)) continue;
        const path = route(r.ra, r.rb, [...others, r.ra, r.rb]);
        if (path) next.set(r.edge.id, { key: r.key, p: roundedPath(path) });
      }
      setRoutes(next);
    }, 140);
    return () => window.clearTimeout(t);
  }, [resolved, vis]);

  // Lit: lines touching a selected card, plus the whole order line of any conversation with a selected card.
  const litOwners = useMemo(() => {
    const ws = getState().ws;
    const set = new Set<string>();
    for (const id of selectedNodes) {
      const n = ws.nodes[id];
      if (n?.kind === 'turn' && n.turn) set.add(n.turn.ownerId);
      else if (n) set.add(n.id);
    }
    return set;
  }, [selectedNodes]);
  const ownerKey = (n: CanvasNode) => (n.kind === 'turn' && n.turn ? n.turn.ownerId : n.id);

  return (
    <svg className={`edges ${selectedNodes.length || selectedEdge ? 'has-focus' : ''}`} width="1" height="1" aria-hidden>
      <defs>
        {/* Arrowheads have a fixed size in canvas pixels (not scaled by line thickness) and a dark
            outline, so the direction reads even over a coloured box. The tip sits on the card edge. */}
        <marker id="arrow" viewBox="-2 -2 24 22" refX="19" refY="9" markerWidth="24" markerHeight="22" markerUnits="userSpaceOnUse" orient="auto">
          <path className="arrow-head" d="M1,1 L19,9 L1,17 L5,9 z" fill="context-stroke" />
        </marker>
        <marker id="seq-arrow" viewBox="-2 -2 24 22" refX="19" refY="9" markerWidth="24" markerHeight="22" markerUnits="userSpaceOnUse" orient="auto">
          <path className="arrow-head" d="M1,1 L19,9 L1,17 L5,9 z" fill="context-stroke" />
        </marker>
      </defs>
      {shown.map((r) => {
        const routed = routes.get(r.edge.id);
        const p: PathData = routed && routed.key === r.key ? routed.p : anchorPath(r.ra, r.rb);
        const lit =
          selectedNodes.includes(r.edge.from) || selectedNodes.includes(r.edge.to) || selectedNodes.includes(r.from.id) || selectedNodes.includes(r.to.id) ||
          (r.edge.kind === 'turn' && litOwners.has(ownerKey(r.from)));
        return <EdgePath key={r.edge.id} edge={r.edge} from={r.from} p={p} selected={selectedEdge === r.edge.id} lit={lit} fresh={isFresh(r.to)} />;
      })}
      {link && nodes[link.from] && (
        <path className="edge edge--linking" d={anchorPath(nodeRect(nodes[link.from]), { x: link.x, y: link.y, w: 1, h: 1 }).d} />
      )}
    </svg>
  );
});

/**
 * Three looks, so lines never read alike:
 *  - order inside a conversation: solid, conversation colour, arrowhead into the next card;
 *  - branch: thick, conversation colour, a knot where it leaves the parent, arrowhead into the new conversation;
 *  - your own connections: neutral paper colour, a marker in the middle, dash pattern by type.
 */
const EdgePath = memo(function EdgePath({ edge, from, p, selected, lit, fresh }: { edge: CanvasEdge; from: CanvasNode; p: PathData; selected: boolean; lit: boolean; fresh: boolean }) {
  const color = edge.kind === 'branch' || edge.kind === 'turn' ? colorFor(from) : undefined;
  const cls = `edge edge--${edge.kind} ${edge.purpose ? `edge--${edge.purpose}` : ''} ${edge.toGroup ? 'edge--to-group' : ''} ${selected ? 'is-selected' : ''} ${lit ? 'is-lit' : ''}`;
  const marker = edge.kind === 'turn' || edge.kind === 'branch' ? 'url(#seq-arrow)' : edge.kind === 'manual' && edge.purpose === 'depends' ? 'url(#arrow)' : undefined;
  const g = useRef<SVGGElement>(null);
  const halo = useRef<SVGPathElement>(null);
  const line = useRef<SVGPathElement>(null);
  // Only a line into a card that was just created draws itself in (manual lines keep their dash pattern).
  useLayoutEffect(() => {
    if (fresh && edge.kind !== 'manual') drawInPath([halo.current, line.current].filter((x): x is SVGPathElement => !!x), g.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <g ref={g} className={`edge-g edge-g--${edge.kind} ${selected || lit ? 'is-on' : ''}`}>
      {edge.kind === 'turn' && <path ref={halo} className="edge-halo" d={p.d} />}
      <path ref={line} className={cls} d={p.d} style={color ? { stroke: color } : undefined} markerEnd={marker} />
      {edge.kind === 'branch' && <circle className="edge-knot" cx={p.x1} cy={p.y1} r={4.5} style={{ fill: color }} />}
      {edge.kind === 'manual' && <circle className={`edge-mid ${selected ? 'is-selected' : ''}`} cx={p.mx} cy={p.my} r={5} />}
      {edge.label && (
        <text className="edge-label" x={p.mx} y={p.my - 8} textAnchor="middle">
          {edge.label}
        </text>
      )}
      {edge.kind === 'manual' && (
        <path
          className="edge-hit"
          d={p.d}
          data-edge-id={edge.id}
          onPointerDown={(ev) => {
            ev.stopPropagation();
            select([], edge.id);
          }}
        />
      )}
    </g>
  );
});
