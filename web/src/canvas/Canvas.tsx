import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getState, patchUi, setState, updateWs, useStore } from '../store';
import { addManualEdge, addNote, cardsOf, createNewSessionDraft, foldGroup, foldedAway, GROUP_PAD, groupMemberIds, groupRect, isLocked, screen, select, setViewport, STACK, tidyGroup, toggleGroupLock, unfoldGroup } from '../actions';
import { I } from '../nodes/NodeView';
import { api } from '../api';
import { projectColor, projectName } from '../geometry';
import { clampZoom, nodeRect, screenToWorld } from '../geometry';
import { Edges } from './Edges';
import { EdgeEditor } from './EdgeEditor';
import { NodeView } from '../nodes/NodeView';
import type { CanvasNode } from '../types';

type Gesture =
  | { kind: 'pan'; sx: number; sy: number; vx: number; vy: number; moved: boolean; keepSelection?: boolean }
  | { kind: 'drag'; sx: number; sy: number; origin: Record<string, { x: number; y: number }>; moved: boolean; clickId?: string }
  | { kind: 'resize'; id: string; axis: 'e' | 's' | 'se'; sx: number; sy: number; w: number; h: number }
  | { kind: 'connect'; from: string; sx: number; sy: number };

const INTERACTIVE = 'button, input, textarea, select, a, [data-nodrag]';

export function Canvas() {
  const ref = useRef<HTMLDivElement>(null);
  const viewport = useStore((s) => s.ws.viewport);
  const nodesMap = useStore((s) => s.ws.nodes);
  const selection = useStore((s) => s.selection);
  const gesture = useRef<Gesture | null>(null);
  // Pointer moves are applied once per frame so a fast drag never falls behind the cursor.
  const lastMove = useRef<{ clientX: number; clientY: number } | null>(null);
  const frame = useRef(0);
  // What a connection being dragged would attach to: a card, or a whole conversation box.
  const linkTarget = useRef<{ el: HTMLElement; nodeId?: string; groupId?: string } | null>(null);
  const [link, setLink] = useState<null | { from: string; x: number; y: number }>(null);
  const [size, setSize] = useState({ w: window.innerWidth, h: window.innerHeight });

  // Holding Ctrl shows the grab cursor everywhere: Ctrl + drag pans even over boxes and cards.
  useEffect(() => {
    const el = ref.current!;
    const set = (on: boolean) => el.classList.toggle('is-pan-ready', on);
    const onKey = (e: KeyboardEvent) => set(e.ctrlKey);
    const off = () => set(false);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', off); // Ctrl released while the window was in the background
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', off);
    };
  }, []);

  useLayoutEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      screen.w = r.width;
      screen.h = r.height;
      setSize({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---------- wheel: zoom on canvas, scroll inside nodes ----------
  useEffect(() => {
    const el = ref.current!;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement;
      const inNode = target.closest('.node');
      if (inNode && !e.ctrlKey) {
        const sc = target.closest('.scroll') as HTMLElement | null;
        if (sc && sc.scrollHeight > sc.clientHeight + 1) return; // native scroll inside the node
        e.preventDefault();
        return;
      }
      e.preventDefault();
      const v = getState().ws.viewport;
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      if (e.shiftKey && !e.ctrlKey) {
        setViewport({ ...v, x: v.x - (e.deltaY || e.deltaX) });
        return;
      }
      const speed = e.ctrlKey ? 0.01 : 0.0016;
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const z = clampZoom(v.zoom * Math.exp(-delta * speed));
      setViewport({ zoom: z, x: px - ((px - v.x) / v.zoom) * z, y: py - ((py - v.y) / v.zoom) * z });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // ---------- pointer gestures ----------
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button === 2) return;
    const t = e.target as HTMLElement;
    const nodeEl = t.closest('[data-node-id]') as HTMLElement | null;
    const id = nodeEl?.dataset.nodeId;
    patchUi({ menu: null });

    const handle = t.closest('[data-resize]') as HTMLElement | null;
    const groupEl = !id && !t.closest(INTERACTIVE) ? (t.closest('[data-group]') as HTMLElement | null) : null;
    if (e.ctrlKey && e.button === 0 && !t.closest(INTERACTIVE)) {
      // Ctrl + left drag pans the view from anywhere: over a conversation box or a card too, so the
      // canvas can still be moved when boxes cover the whole screen. Controls keep their own clicks.
      const v = getState().ws.viewport;
      gesture.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: v.x, vy: v.y, moved: false, keepSelection: true };
    } else if (!id && t.closest(INTERACTIVE)) {
      return; // buttons on a conversation box handle their own click
    } else if (groupEl) {
      // Dragging a conversation box (its label or its margin) moves the session card and all its cards together.
      const ids = groupMemberIds(groupEl.dataset.group!);
      select(ids);
      // A locked conversation stays put; inside an unlocked one, a card locked on its own stays put too.
      const ws = getState().ws;
      const movable = ids.filter((nid) => !isLocked(ws.nodes[nid], ws));
      if (!movable.length) return;
      const origin: Record<string, { x: number; y: number }> = {};
      for (const nid of movable) origin[nid] = { x: ws.nodes[nid].x, y: ws.nodes[nid].y };
      gesture.current = { kind: 'drag', sx: e.clientX, sy: e.clientY, origin, moved: false };
    } else if (handle && id) {
      const n = getState().ws.nodes[id];
      if (isLocked(n)) return;
      gesture.current = { kind: 'resize', id, axis: (handle.dataset.resize as 'e' | 's' | 'se') || 'se', sx: e.clientX, sy: e.clientY, w: n.w, h: n.h };
    } else if (t.closest('[data-port]') && id) {
      gesture.current = { kind: 'connect', from: id, sx: e.clientX, sy: e.clientY };
      const w = toWorld(e);
      setLink({ from: id, x: w.x, y: w.y });
    } else if (id) {
      const sel = getState().selection.nodes;
      if (e.shiftKey) select(sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]);
      else if (!sel.includes(id)) select([id]);
      if (!t.closest('[data-drag]') || t.closest(INTERACTIVE)) return;
      const ids = getState().selection.nodes.includes(id) ? getState().selection.nodes : [id];
      const ws = getState().ws;
      const origin: Record<string, { x: number; y: number }> = {};
      for (const nid of ids) {
        const n = ws.nodes[nid];
        if (n && !isLocked(n, ws)) origin[nid] = { x: n.x, y: n.y }; // locked cards stay where they are
      }
      if (!Object.keys(origin).length) {
        // Only locked cards would move: select, don't drag (a plain click still narrows a multi-selection).
        if (!e.shiftKey && getState().selection.nodes.length > 1) select([id]);
        return;
      }
      // A plain click (no drag) on one card of a multi-selection narrows the selection to it on release.
      gesture.current = { kind: 'drag', sx: e.clientX, sy: e.clientY, origin, moved: false, clickId: e.shiftKey ? undefined : id };
    } else if (t.closest('[data-edge-id]') || t.closest('.edge-editor')) {
      return;
    } else {
      const v = getState().ws.viewport;
      gesture.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: v.x, vy: v.y, moved: false };
    }
    // A Ctrl-pan often starts on card text: same reason, a text selection would cancel the pan.
    if (gesture.current.kind !== 'pan' || gesture.current.keepSelection) {
      // Stop the browser from starting a text selection or a native drag of selected text:
      // either one cancels the pointer stream, which is what made resizing stop half-way.
      e.preventDefault();
      window.getSelection()?.removeAllRanges();
    }
    ref.current?.classList.add(`is-${gesture.current.kind === 'resize' ? `resizing-${gesture.current.axis}` : gesture.current.kind}`);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const applyMove = (e: { clientX: number; clientY: number }) => {
    const g = gesture.current;
    if (!g) return;
    const z = getState().ws.viewport.zoom;
    const dx = e.clientX - g.sx;
    const dy = e.clientY - g.sy;
    if (g.kind === 'pan') {
      if (Math.abs(dx) + Math.abs(dy) > 3) g.moved = true;
      setViewport({ ...getState().ws.viewport, x: g.vx + dx, y: g.vy + dy });
    } else if (g.kind === 'drag') {
      if (!g.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
      g.moved = true;
      updateWs((ws) => {
        const nodes = { ...ws.nodes };
        for (const [nid, o] of Object.entries(g.origin)) if (nodes[nid]) nodes[nid] = { ...nodes[nid], x: Math.round(o.x + dx / z), y: Math.round(o.y + dy / z) };
        return { ...ws, nodes };
      });
    } else if (g.kind === 'resize') {
      updateWs((ws) => {
        const n = ws.nodes[g.id];
        if (!n) return ws;
        const minW = n.kind === 'note' ? 180 : 300;
        const minH = n.kind === 'note' ? 100 : 160;
        const w = g.axis === 's' ? n.w : Math.max(minW, Math.round(g.w + dx / z));
        const h = g.axis === 'e' ? n.h : Math.max(minH, Math.round(g.h + dy / z));
        if (w === n.w && h === n.h && !n.collapsed && !n.expandedFrom) return ws;
        return { ...ws, nodes: { ...ws.nodes, [g.id]: { ...n, w, h, collapsed: false, expandedFrom: null } } };
      });
    } else if (g.kind === 'connect') {
      const w = toWorld(e);
      setLink({ from: g.from, x: w.x, y: w.y });
      const target = dropTargetAt(e.clientX, e.clientY, g.from);
      if (target?.el !== linkTarget.current?.el) {
        linkTarget.current?.el.classList.remove('is-link-target');
        target?.el.classList.add('is-link-target');
        linkTarget.current = target;
      }
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!gesture.current) return;
    lastMove.current = { clientX: e.clientX, clientY: e.clientY };
    if (!frame.current)
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        if (lastMove.current) applyMove(lastMove.current);
      });
  };

  /** Ends the gesture; with `commit` false (capture lost / cancelled) nothing is triggered. */
  const endGesture = (e: { clientX: number; clientY: number }, commit: boolean) => {
    const g = gesture.current;
    if (!g) return;
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    applyMove(e); // land exactly where the pointer was released
    gesture.current = null;
    lastMove.current = null;
    ref.current?.classList.remove('is-pan', 'is-drag', 'is-connect', 'is-resizing-e', 'is-resizing-s', 'is-resizing-se');
    if (g.kind === 'connect') {
      setLink(null);
      linkTarget.current?.el.classList.remove('is-link-target');
      linkTarget.current = null;
    }
    if (!commit) return;
    if (g.kind === 'pan' && !g.moved && !g.keepSelection) select([]); // a Ctrl-click that didn't move keeps the selection
    if (g.kind === 'drag' && !g.moved && g.clickId && getState().selection.nodes.length > 1) select([g.clickId]);
    if (g.kind === 'connect') {
      const target = dropTargetAt(e.clientX, e.clientY, g.from);
      if (target?.nodeId) addManualEdge(g.from, target.nodeId);
      else if (target?.groupId) addManualEdge(g.from, target.groupId, true);
    }
  };

  const toWorld = (e: { clientX: number; clientY: number }) => {
    const r = ref.current!.getBoundingClientRect();
    return screenToWorld(getState().ws.viewport, e.clientX - r.left, e.clientY - r.top);
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-node-id], [data-edge-id], [data-group], .edge-editor')) return;
    const w = toWorld(e);
    addNote({ x: w.x - 120, y: w.y - 60 });
  };

  const onContextMenu = (e: React.MouseEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest(INTERACTIVE) || t.closest('.md')) return; // keep native menu for text
    e.preventDefault();
    const r = ref.current!.getBoundingClientRect();
    const w = toWorld(e);
    const nodeId = (t.closest('[data-node-id]') as HTMLElement | null)?.dataset.nodeId;
    patchUi({ menu: { x: e.clientX - r.left, y: e.clientY - r.top, wx: w.x, wy: w.y, nodeId } });
    if (nodeId && !getState().selection.nodes.includes(nodeId)) select([nodeId]);
  };

  // ---------- culling: only mount nodes near the viewport ----------
  const visible = useMemo(() => {
    const margin = 300 / viewport.zoom;
    const tl = screenToWorld(viewport, 0, 0);
    const br = screenToWorld(viewport, size.w, size.h);
    const out: CanvasNode[] = [];
    const ws = getState().ws;
    for (const n of Object.values(nodesMap)) {
      if (n.hidden || foldedAway(n, ws)) continue;
      const r = nodeRect(n);
      if (r.x + r.w < tl.x - margin || r.x > br.x + margin || r.y + r.h < tl.y - margin || r.y > br.y + margin) continue;
      out.push(n);
    }
    // Stable order. Selected nodes are raised with z-index (see Frame): moving their element to
    // the end of the list on pointerdown made the browser drop the click, so buttons needed two clicks.
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }, [nodesMap, viewport, size]);

  const far = viewport.zoom < 0.42;
  const dot = 26 * viewport.zoom;

  return (
    <div
      ref={ref}
      className={`canvas ${far ? 'is-far' : ''} ${link ? 'is-linking' : ''}`}
      style={{ backgroundSize: `${dot}px ${dot}px`, backgroundPosition: `${viewport.x}px ${viewport.y}px` }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endGesture(e, true)}
      onPointerCancel={(e) => endGesture(lastMove.current ?? e, false)}
      onLostPointerCapture={(e) => endGesture(lastMove.current ?? e, false)}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
    >
      <div className="world" style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`, ['--z' as string]: viewport.zoom }}>
        <Groups />
        <Edges visibleIds={visible} link={link} />
        {visible.map((n) => (
          <NodeView key={n.id} node={n} selected={selection.nodes.includes(n.id)} far={far} />
        ))}
        <EdgeEditor />
      </div>
      {Object.values(nodesMap).every((n) => n.hidden) && <EmptyCanvas />}
    </div>
  );
}

/** Under the pointer: a card (highlight just it) or a conversation box's margin (highlight the box). */
function dropTargetAt(x: number, y: number, from: string): { el: HTMLElement; nodeId?: string; groupId?: string } | null {
  const under = document.elementFromPoint(x, y) as HTMLElement | null;
  const nodeEl = under?.closest('[data-node-id]') as HTMLElement | null;
  if (nodeEl) return nodeEl.dataset.nodeId === from ? null : { el: nodeEl, nodeId: nodeEl.dataset.nodeId };
  const groupEl = under?.closest('[data-group]') as HTMLElement | null;
  if (groupEl && !groupMemberIds(groupEl.dataset.group!).includes(from)) return { el: groupEl, groupId: groupEl.dataset.group };
  return null;
}

/**
 * A faint container behind each conversation that has cards, labelled with its title, so it is
 * clear which conversation a card belongs to. Drag the label to move the whole conversation.
 */
function Groups() {
  const nodes = useStore((s) => s.ws.nodes);
  const sessions = useStore((s) => s.sessions);
  const selected = useStore((s) => s.selection.nodes);
  const groups = useMemo(() => {
    const ws = getState().ws;
    const out: { id: string; title: string; color: string; count: number; folded: boolean; sel: boolean; locked: boolean; lockable: boolean; stack: { w: number; h: number } | null; x: number; y: number; w: number; h: number }[] = [];
    const sel = new Set(selected);
    for (const owner of Object.values(nodes)) {
      if (owner.kind !== 'session' && owner.kind !== 'draft') continue;
      const r = groupRect(owner.id, ws);
      if (!r) continue;
      const s = owner.sessionId ? sessions[owner.sessionId] : undefined;
      const members = groupMemberIds(owner.id, ws);
      const folded = !!owner.folded && !owner.hidden;
      const o = nodeRect(owner);
      out.push({
        id: owner.id,
        title: s?.title || 'New session',
        color: projectColor(s?.cwd || owner.draft?.cwd || null),
        count: cardsOf(owner.id, ws).length,
        folded,
        // The box counts as selected when every visible member is: that is what a box drag moves.
        sel: members.length > 1 && members.every((id) => sel.has(id)),
        locked: !!owner.groupLocked,
        lockable: owner.kind === 'session',
        stack: folded ? { w: o.w, h: o.h } : null,
        ...r,
      });
    }
    return out;
  }, [nodes, sessions, selected]);
  return (
    <>
      {groups.map((g) => (
        <div
          key={g.id}
          className={`group ${g.sel ? 'is-selected' : ''} ${g.folded ? 'is-folded' : ''} ${g.locked ? 'is-locked' : ''}`}
          data-group={g.id}
          style={{ transform: `translate(${g.x}px, ${g.y}px)`, width: g.w, height: g.h, ['--spine' as string]: g.color }}
          title={g.locked ? 'This conversation is locked: unlock it to move, tidy or remove its cards' : 'Drag the box to move this whole conversation'}
        >
          <div className="group-label">
            {g.sel && <span className="group-sel">Selected</span>}
            {g.locked && <span className="group-lock" aria-label="Locked">{I.lock}</span>}
            <span className="group-title">{g.title}</span>
            <span className="group-count">· {g.count} card{g.count === 1 ? '' : 's'}</span>
            {g.count > 1 && !g.folded && !g.locked && (
              <button className="group-btn" onClick={() => tidyGroup(g.id)} title="Line the cards up in order">Tidy</button>
            )}
            {g.lockable && (
              <button
                className={`group-btn ${g.locked ? 'is-on' : ''}`}
                onClick={() => toggleGroupLock(g.id)}
                aria-pressed={g.locked}
                title={g.locked ? 'Unlock: the cards can be moved and removed again' : 'Lock the whole conversation: its session card and cards can’t be moved, resized or removed'}
              >
                {g.locked ? 'Unlock' : 'Lock'}
              </button>
            )}
            <button className="group-btn" onClick={() => (g.folded ? unfoldGroup(g.id) : foldGroup(g.id))} title={g.folded ? 'Spread the cards back out' : 'Tuck the cards into a stack behind the session card'}>
              {g.folded ? 'Unfold' : 'Fold'}
            </button>
          </div>
          {g.stack && (
            <>
              {/* Sheets peeking out from behind the session card: one per folded layer. */}
              {[...Array(STACK.sheets).keys()].reverse().map((i) => (
                <div key={i} className="stack-sheet" style={{ left: GROUP_PAD + STACK.offset * (i + 1), top: GROUP_PAD + STACK.offset * (i + 1), width: g.stack!.w, height: g.stack!.h }} />
              ))}
              <button className="stack-bar" style={{ left: GROUP_PAD, bottom: GROUP_PAD - 6 }} onClick={() => unfoldGroup(g.id)}>
                {g.count} card{g.count === 1 ? '' : 's'} folded · Unfold
              </button>
            </>
          )}
        </div>
      ))}
    </>
  );
}

/** First run (and any time the canvas is cleared): nothing is placed until the user asks. */
function EmptyCanvas() {
  const [folders, setFolders] = useState<string[] | null>(null);
  useEffect(() => {
    let live = true;
    api.projects().then((p) => live && setFolders(p.cwds.slice(0, 5)), () => live && setFolders([]));
    return () => {
      live = false;
    };
  }, []);
  return (
    <div className="empty-canvas">
      <p className="empty-title">Ask Claude something</p>
      <p>Every question you ask becomes its own card, so the newest answer is always in front of you, not at the bottom of a long scroll.</p>
      {folders && folders.length > 0 && (
        <div className="empty-start">
          <p className="empty-label">Start a new conversation in</p>
          {folders.map((c) => (
            <button key={c} className="empty-folder" onClick={() => createNewSessionDraft(c)} title={c}>
              <span style={{ color: projectColor(c) }}>{projectName(c)}</span>
              <small>{c}</small>
            </button>
          ))}
        </div>
      )}
      <button className="btn btn--ghost" onClick={() => setState((s) => ({ ...s, ui: { ...s.ui, library: true } }))}>
        Or continue a past conversation
      </button>
    </div>
  );
}
