import { useEffect, useRef, useState } from 'react';
import { useStore } from '../store';
import { createCanvas, deleteCanvas, isActive, moveCanvas, renameCanvas, switchCanvas } from '../actions';

/**
 * Top-bar menu for several canvases. A canvas is only a layout: deleting one never
 * deletes a conversation, and the same session can sit on more than one canvas.
 */
export function CanvasSwitcher() {
  const canvases = useStore((s) => s.canvases);
  const current = useStore((s) => s.canvasId);
  const runs = useStore((s) => s.runs);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null); // canvas id being renamed, or 'new'
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [open]);
  useEffect(() => {
    if (!open) (setEditing(null), setConfirmDelete(null));
  }, [open]);

  // Running / waiting replies per canvas, so work on a canvas you're not looking at stays visible.
  const live = new Map<string, { running: number; waiting: number }>();
  for (const r of Object.values(runs)) {
    if (!r.canvasId || !isActive(r.status)) continue;
    const v = live.get(r.canvasId) || { running: 0, waiting: 0 };
    if (r.status === 'awaiting_approval') v.waiting++;
    else v.running++;
    live.set(r.canvasId, v);
  }
  const elsewhereWaiting = [...live.entries()].some(([id, v]) => id !== current && v.waiting > 0);
  const name = canvases.find((c) => c.id === current)?.name ?? 'Canvas';

  return (
    <div className="canvas-switch" ref={wrap}>
      <button className={`chip-btn canvas-switch-btn ${open ? 'on' : ''}`} onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} title="Switch canvas">
        <span className="canvas-switch-name">{name}</span>
        {elsewhereWaiting && <i className="canvas-dot canvas-dot--wait" aria-label="Approval waiting on another canvas" />}
        <span aria-hidden className="caret">▾</span>
      </button>
      {open && (
        <div className="pop canvas-pop" role="menu">
          <p className="pop-title">Canvases</p>
          {canvases.map((c, i) => {
            const l = live.get(c.id);
            if (editing === c.id)
              return (
                <NameInput
                  key={c.id}
                  initial={c.name}
                  onDone={(v) => {
                    setEditing(null);
                    if (v && v !== c.name) void renameCanvas(c.id, v);
                  }}
                />
              );
            if (confirmDelete === c.id)
              return (
                <div key={c.id} className="canvas-row canvas-row--confirm">
                  <span>Delete “{c.name}”? Its conversations stay in Sessions.</span>
                  <button className="btn btn--sm btn--deny" onClick={() => (setConfirmDelete(null), void deleteCanvas(c.id))}>Delete</button>
                  <button className="btn btn--sm" onClick={() => setConfirmDelete(null)}>Cancel</button>
                </div>
              );
            return (
              <div key={c.id} className={`canvas-row ${c.id === current ? 'is-current' : ''}`}>
                <button
                  className="canvas-row-main"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false);
                    void switchCanvas(c.id);
                  }}
                >
                  <span className="canvas-row-name">{c.name}</span>
                  <small>
                    {c.id === current ? 'open · ' : ''}
                    {c.nodeCount} box{c.nodeCount === 1 ? '' : 'es'}
                    {l?.waiting ? ` · ${l.waiting} waiting for you` : ''}
                    {l?.running ? ` · ${l.running} running` : ''}
                  </small>
                </button>
                {l?.waiting ? <i className="canvas-dot canvas-dot--wait" aria-hidden /> : l?.running ? <i className="canvas-dot" aria-hidden /> : null}
                <span className="canvas-row-tools">
                  <button title="Move up" aria-label={`Move ${c.name} up`} disabled={i === 0} onClick={() => moveCanvas(c.id, -1)}>↑</button>
                  <button title="Move down" aria-label={`Move ${c.name} down`} disabled={i === canvases.length - 1} onClick={() => moveCanvas(c.id, 1)}>↓</button>
                  <button title="Rename" aria-label={`Rename ${c.name}`} onClick={() => setEditing(c.id)}>✎</button>
                  <button
                    title={canvases.length <= 1 ? 'You need at least one canvas' : 'Delete canvas (conversations are kept)'}
                    aria-label={`Delete ${c.name}`}
                    disabled={canvases.length <= 1}
                    onClick={() => setConfirmDelete(c.id)}
                  >
                    ×
                  </button>
                </span>
              </div>
            );
          })}
          {editing === 'new' ? (
            <NameInput
              initial=""
              placeholder="Name, e.g. Study"
              onDone={(v) => {
                setEditing(null);
                if (v !== null) {
                  setOpen(false);
                  void createCanvas(v || undefined);
                }
              }}
            />
          ) : (
            <button className="canvas-new" onClick={() => setEditing('new')}>+ New empty canvas</button>
          )}
        </div>
      )}
    </div>
  );
}

/** Inline name field: Enter saves, Escape cancels (onDone(null)). */
function NameInput({ initial, placeholder, onDone }: { initial: string; placeholder?: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(initial);
  const done = useRef(false);
  const finish = (val: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(val === null ? null : val.trim());
  };
  return (
    <div className="canvas-row canvas-row--edit">
      <input
        autoFocus
        maxLength={60}
        value={v}
        placeholder={placeholder}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') finish(v);
          if (e.key === 'Escape') finish(null);
        }}
      />
      <button className="btn btn--sm" onMouseDown={(e) => e.preventDefault()} onClick={() => finish(v)}>{initial ? 'Save' : 'Create'}</button>
      <button className="btn btn--sm btn--ghost" onMouseDown={(e) => e.preventDefault()} onClick={() => finish(null)}>Cancel</button>
    </div>
  );
}
