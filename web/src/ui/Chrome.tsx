import { useEffect, useMemo, useRef, useState } from 'react';
import { APP_AUTHOR, APP_NAME, APP_VERSION, TurnMark } from './Logo';
import { getState, patchUi, toast, updateWs, useStore } from '../store';
import { addNote, cardsOf, foldGroup, isShown, lockedBy, select, toggleGroupLock, toggleNodeLock, unfoldGroup, createBranch, createNewChatDraft, createNewSessionDraft, deleteNodesForever, fitAll, focusNode, focusRun, hideNodes, isActive, reloadFromServer, restoreNodes, save, sessionIdOf, setViewport, zoomBy } from '../actions';
import { api } from '../api';
import { CanvasSwitcher } from './CanvasSwitcher';
import { toggleTheme, useTheme } from '../theme';
import { boundsOf, nodeRect, projectColor, projectName, timeAgo } from '../geometry';

// ---------------- top bar ----------------
export function TopBar() {
  const connected = useStore((s) => s.connected);
  const saveState = useStore((s) => s.saveState);
  const running = useStore((s) => Object.values(s.runs).filter((r) => isActive(r.status)).length);
  // Selectors must return stable values (primitives or store references).
  const approvalCount = useStore((s) => Object.values(s.runs).filter((r) => r.status === 'awaiting_approval').length);
  // Prefer an approval on the canvas on screen; otherwise open the canvas it is on.
  const approvalRun = useStore((s) => {
    const waiting = Object.values(s.runs).filter((r) => r.status === 'awaiting_approval');
    return waiting.find((r) => r.nodeId && s.ws.nodes[r.nodeId]) ?? waiting[0] ?? null;
  });
  const hiddenCount = useStore((s) => Object.values(s.ws.nodes).filter((n) => n.hidden).length);
  const ui = useStore((s) => s.ui);
  const selectedCount = useStore((s) => s.selection.nodes.length);

  return (
    <>
      <div className="topbar topbar--left">
        <Brand />
        <CanvasSwitcher />
        <button className={`chip-btn ${ui.library ? 'on' : ''}`} onClick={() => patchUi({ library: !ui.library })}>Sessions</button>
        <button className="chip-btn" onClick={() => patchUi({ palette: true })}>
          Search <kbd>Ctrl K</kbd>
        </button>
        <button className={`chip-btn ${ui.shelf ? 'on' : ''}`} onClick={() => patchUi({ shelf: !ui.shelf })}>
          Shelf{hiddenCount ? <span className="badge">{hiddenCount}</span> : null}
        </button>
      </div>
      <div className="topbar topbar--right">
        {selectedCount > 1 && (
          <button className="chip-btn chip-btn--sel" onClick={() => select([])} title="Dragging any selected card moves all of them. Click to clear (or press Esc).">
            {selectedCount} selected · clear
          </button>
        )}
        {approvalCount > 0 && (
          <button className="chip-btn chip-btn--alert" onClick={() => approvalRun && void focusRun(approvalRun)}>
            {approvalCount} approval{approvalCount > 1 ? 's' : ''} waiting
          </button>
        )}
        {running > 0 && <span className="chip chip--live"><i aria-hidden />{running} running</span>}
        <SaveIndicator state={saveState} />
        <span className={`chip ${connected ? '' : 'chip--warn'}`} title={connected ? 'Live sync with ~/.claude/projects' : 'Reconnecting to the local service…'}>
          <i aria-hidden className={connected ? 'dot-ok' : 'dot-warn'} />
          {connected ? 'Synced' : 'Offline'}
        </span>
        <ThemeToggle />
      </div>
    </>
  );
}

function Brand() {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', esc);
    return () => (window.removeEventListener('pointerdown', close), window.removeEventListener('keydown', esc));
  }, [open]);
  return (
    <div className="brand-wrap" ref={wrap}>
      <button className={`brand ${open ? 'on' : ''}`} onClick={() => setOpen((o) => !o)} aria-haspopup="dialog" aria-expanded={open} title={`About ${APP_NAME}`}>
        <TurnMark size={20} />
        <span>{APP_NAME}</span>
      </button>
      {open && (
        <div className="pop about-pop" role="dialog" aria-label={`About ${APP_NAME}`}>
          <div className="about-logo">
            <TurnMark size={40} />
            <span>{APP_NAME}</span>
          </div>
          <p className="about-tag">A local-first infinite canvas for your Claude Code sessions.</p>
          <dl className="about-meta">
            <dt>Version</dt>
            <dd>{APP_VERSION}</dd>
            <dt>Developer</dt>
            <dd>{APP_AUTHOR}</dd>
          </dl>
          <p className="about-foot">© {new Date().getFullYear()} {APP_AUTHOR}</p>
        </div>
      )}
    </div>
  );
}

function ThemeToggle() {
  const theme = useTheme();
  const next = theme === 'dark' ? 'day' : 'night';
  return (
    <button className="chip-btn theme-toggle" onClick={toggleTheme} aria-label={`Switch to ${next} mode`} title={`Switch to ${next} mode`}>
      {theme === 'dark' ? (
        // moon: currently night
        <svg viewBox="0 0 24 24" aria-hidden><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" /></svg>
      ) : (
        // sun: currently day
        <svg viewBox="0 0 24 24" aria-hidden><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" /></svg>
      )}
    </button>
  );
}

function SaveIndicator({ state }: { state: string }) {
  if (state === 'conflict')
    return (
      <span className="chip chip--warn conflict">
        Changed in another tab
        <button className="linkish" onClick={() => reloadFromServer()}>Load theirs</button>
        <button className="linkish" onClick={() => save(true)}>Keep mine</button>
      </span>
    );
  // 'error' covers both a temporary failure (retried automatically) and one retrying can't fix
  // (too large, service restarted: a message says what to do), so the chip promises no retry.
  const label = { saved: 'Saved', pending: 'Unsaved', saving: 'Saving…', error: 'Save failed' }[state] ?? state;
  const title = state === 'error' ? 'Your changes are kept in this browser. Temporary problems are retried automatically; otherwise the message shown says what to do.' : undefined;
  return <span className={`chip ${state === 'error' ? 'chip--warn' : 'chip--quiet'}`} title={title}>{label}</span>;
}

// ---------------- dock ----------------
export function Dock() {
  const zoom = useStore((s) => s.ws.viewport.zoom);
  const [projects, setProjects] = useState<string[] | null>(null);
  const [legend, setLegend] = useState(false);
  const someHidden = useStore((s) => Object.values(s.ws.settings.hiddenLines ?? {}).some(Boolean));
  return (
    <div className="dock" role="toolbar" aria-label="Canvas tools">
      <button className="dock-btn" onClick={() => addNote()} title="Add a note (or double-click the canvas)">Note</button>
      <button className="dock-btn" onClick={() => createNewChatDraft()} title="A blank conversation for questions, research or study. Not tied to any project.">New chat</button>
      <div className="dock-pop-wrap">
        <button
          className="dock-btn"
          onClick={async () => {
            if (projects) return setProjects(null);
            try {
              setProjects((await api.projects()).cwds);
            } catch (e: any) {
              toast(e?.message || 'Could not reach the local service.', { tone: 'error' });
            }
          }}
        >
          New session
        </button>
        {projects && (
          <div className="pop dock-pop" role="menu">
            <p className="pop-title">Start in a project Claude Code has used</p>
            {projects.slice(0, 14).map((c) => (
              <button key={c} role="menuitem" onClick={() => (setProjects(null), createNewSessionDraft(c))}>
                <span style={{ color: projectColor(c) }}>{projectName(c)}</span>
                <small>{c}</small>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="dock-pop-wrap">
        <button className={`dock-btn ${legend ? 'on' : ''}`} onClick={() => setLegend((v) => !v)} title="What the lines mean, and which to show">
          Lines{someHidden ? <span className="dock-dot" aria-label="some hidden" /> : null}
        </button>
        {legend && <Legend />}
      </div>
      <span className="dock-sep" />
      <button className="dock-btn" onClick={fitAll} title="Fit everything (F)">Fit</button>
      <button className="dock-btn dock-btn--sq" onClick={() => zoomBy(1 / 1.25)} aria-label="Zoom out">−</button>
      <button className="dock-zoom" onClick={() => zoomBy(1 / zoom)} title="Reset to 100%">{Math.round(zoom * 100)}%</button>
      <button className="dock-btn dock-btn--sq" onClick={() => zoomBy(1.25)} aria-label="Zoom in">+</button>
    </div>
  );
}

function Legend() {
  const hidden = useStore((s) => s.ws.settings.hiddenLines ?? {});
  const toggle = (k: 'turn' | 'branch' | 'manual') =>
    updateWs((ws) => ({ ...ws, settings: { ...ws.settings, hiddenLines: { ...ws.settings.hiddenLines, [k]: !ws.settings.hiddenLines?.[k] } } }));
  const kinds = ['turn', 'branch', 'manual'] as const;
  let i = 0;
  const row = (line: React.ReactNode, title: string, sub: string) => {
    const k = kinds[i++];
    return (
      <label className={`legend-row ${hidden[k] ? 'is-off' : ''}`}>
        <svg viewBox="0 0 64 14">{line}</svg>
        <span>{title}<small>{sub}</small></span>
        <input type="checkbox" className="switch" checked={!hidden[k]} onChange={() => toggle(k)} aria-label={`Show ${title.toLowerCase()} lines`} />
      </label>
    );
  };
  const allOff = kinds.every((k) => hidden[k]);
  return (
    <div className="pop legend" role="note">
      <p className="pop-title">What the lines mean</p>
      {row(<><path d="M2 7H56" style={{ stroke: 'var(--ink)' }} strokeWidth="6" strokeLinecap="round" /><path d="M2 7H55" stroke="#7fb7a4" strokeWidth="2.4" strokeLinecap="round" /><path d="M50 1.5 62 7l-12 5.5 2.5-5.5z" fill="#7fb7a4" style={{ stroke: 'var(--ink)' }} strokeWidth="1.2" strokeLinejoin="round" /></>, 'Order of questions', 'Inside one conversation box: #1 → #2 → #3')}
      {row(<><path d="M6 7H52" stroke="#8fa6e8" strokeWidth="3" /><circle cx="6" cy="7" r="4.5" fill="#8fa6e8" style={{ stroke: 'var(--ink)' }} strokeWidth="2" /><path d="M50 1.5 62 7l-12 5.5 2.5-5.5z" fill="#8fa6e8" style={{ stroke: 'var(--ink)' }} strokeWidth="1.2" strokeLinejoin="round" /></>, 'Branch', 'A new conversation started from this one')}
      {row(<><path d="M2 7H62" style={{ stroke: 'var(--paper)' }} strokeWidth="2" strokeDasharray="9 7" opacity=".8" /><circle cx="32" cy="7" r="4.5" style={{ fill: 'var(--ink)', stroke: 'var(--paper)' }} strokeWidth="2" /></>, 'Your connection', 'Dashed: related · solid with arrow: depends on · dash-dot: reference')}
      <button className="btn btn--sm legend-all" onClick={() => updateWs((ws) => ({ ...ws, settings: { ...ws.settings, hiddenLines: allOff ? {} : { turn: true, branch: true, manual: true } } }))}>
        {allOff ? 'Show all lines' : 'Hide all lines'}
      </button>
      <p className="pop-title" style={{ marginTop: 8 }}>Select a card to fade every line that isn't connected to it.</p>
    </div>
  );
}

// ---------------- shelf (hidden nodes) ----------------
export function Shelf() {
  const open = useStore((s) => s.ui.shelf);
  const nodes = useStore((s) => s.ws.nodes);
  const sessions = useStore((s) => s.sessions);
  const hidden = useMemo(() => Object.values(nodes).filter((n) => n.hidden).sort((a, b) => (b.hiddenAt ?? 0) - (a.hiddenAt ?? 0)), [nodes]);
  if (!open) return null;
  const label = (n: (typeof hidden)[number]) =>
    n.kind === 'session' ? sessions[n.sessionId ?? '']?.title ?? 'Session' : n.kind === 'turn' ? n.turn?.prompt ?? 'Result' : n.kind === 'note' ? n.note?.text || 'Empty note' : 'Draft';
  return (
    <aside className="drawer drawer--right drawer--shelf" aria-label="Shelf">
      <div className="drawer-head">
        <div>
          <h2>Shelf</h2>
          <p className="eyebrow">Removed from the canvas. Transcripts are never deleted.</p>
        </div>
        <button className="icon-btn" aria-label="Close shelf" onClick={() => patchUi({ shelf: false })}>×</button>
      </div>
      <div className="drawer-body scroll">
        {!hidden.length && <p className="empty-note">Nothing here. Nodes you remove from the canvas wait here until you restore them.</p>}
        {hidden.map((n) => (
          <div key={n.id} className="shelf-row">
            <span className="shelf-kind">{n.kind === 'turn' ? 'result' : n.kind}</span>
            <span className="shelf-label">{label(n).slice(0, 120)}</span>
            <span className="shelf-time">{timeAgo(n.hiddenAt)}</span>
            <div className="shelf-actions">
              <button className="btn btn--sm" onClick={() => (restoreNodes([n.id]), focusNode(n.id))}>Restore</button>
              <button className="btn btn--sm btn--ghost" onClick={() => deleteNodesForever([n.id])} title="Remove from the workspace for good (the Claude Code transcript stays)">Delete</button>
            </div>
          </div>
        ))}
      </div>
    </aside>
  );
}

// ---------------- minimap ----------------
export function Minimap() {
  const nodes = useStore((s) => s.ws.nodes);
  const vp = useStore((s) => s.ws.viewport);
  const sessions = useStore((s) => s.sessions);
  const W = 180, H = 120;
  const list = Object.values(nodes).filter((n) => isShown(n));
  const screenRect = { x: -vp.x / vp.zoom, y: -vp.y / vp.zoom, w: window.innerWidth / vp.zoom, h: window.innerHeight / vp.zoom };
  const b = boundsOf([...list.map(nodeRect), screenRect]);
  if (!b || list.length === 0) return null;
  const k = Math.min(W / b.w, H / b.h);
  const ox = (W - b.w * k) / 2, oy = (H - b.h * k) / 2;
  const tx = (x: number) => ox + (x - b.x) * k;
  const ty = (y: number) => oy + (y - b.y) * k;
  const jump = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const wx = (e.clientX - r.left - ox) / k + b.x;
    const wy = (e.clientY - r.top - oy) / k + b.y;
    setViewport({ ...vp, x: window.innerWidth / 2 - wx * vp.zoom, y: window.innerHeight / 2 - wy * vp.zoom });
  };
  return (
    <svg className="minimap" width={W} height={H} onPointerDown={jump} role="img" aria-label="Minimap: click to move the view">
      {list.map((n) => {
        const r = nodeRect(n);
        const sid = n.kind === 'session' ? n.sessionId : n.kind === 'turn' ? n.turn?.sessionId : undefined;
        return <rect key={n.id} x={tx(r.x)} y={ty(r.y)} width={Math.max(2, r.w * k)} height={Math.max(2, r.h * k)} rx={1.5} fill={n.kind === 'note' ? '#5b5446' : projectColor(sid ? sessions[sid]?.cwd : null)} opacity={n.kind === 'turn' ? 0.45 : 0.8} />;
      })}
      <rect className="minimap-view" x={tx(screenRect.x)} y={ty(screenRect.y)} width={screenRect.w * k} height={screenRect.h * k} />
    </svg>
  );
}

// ---------------- context menu ----------------
export function ContextMenu() {
  const menu = useStore((s) => s.ui.menu);
  if (!menu) return null;
  const node = menu.nodeId ? getState().ws.nodes[menu.nodeId] : undefined;
  const close = () => patchUi({ menu: null });
  const item = (label: string, fn: () => void, danger = false) => (
    <button role="menuitem" className={danger ? 'danger' : ''} onClick={() => (close(), fn())}>
      {label}
    </button>
  );
  const sid = sessionIdOf(node);
  return (
    <div className="pop ctx" style={{ left: menu.x, top: menu.y }} role="menu" onPointerDown={(e) => e.stopPropagation()}>
      {node ? (
        <>
          {sid && node.kind !== 'note' && item('Fork with full history', () => createBranch(node.id, 'fork'))}
          {sid && node.kind !== 'note' && item('New session with recent context', () => createBranch(node.id, 'fresh'))}
          {sid && item('Open full conversation', () => patchUi({ transcript: sid }))}
          {node.kind === 'session' && cardsOf(node.id).length > 0 && item(node.folded ? 'Unfold its cards' : 'Fold its cards into a stack', () => (node.folded ? unfoldGroup(node.id) : foldGroup(node.id)))}
          {item(node.collapsed ? 'Show contents' : 'Collapse', () => updateWs((ws) => ({ ...ws, nodes: { ...ws.nodes, [node.id]: { ...node, collapsed: !node.collapsed } } })))}
          {/* While its conversation is locked a card can't be locked or unlocked on its own. */}
          {lockedBy(node) !== 'group' && item(node.locked ? 'Unlock' : 'Lock', () => toggleNodeLock(node.id))}
          {node.kind === 'session' && (node.groupLocked || cardsOf(node.id).length > 0) && item(node.groupLocked ? 'Unlock the conversation' : 'Lock the whole conversation', () => toggleGroupLock(node.id))}
          {!lockedBy(node) && item('Remove from canvas', () => hideNodes(getState().selection.nodes.length ? getState().selection.nodes : [node.id]), true)}
        </>
      ) : (
        <>
          {item('Add note here', () => addNote({ x: menu.wx, y: menu.wy }))}
          {item('Place a session here…', () => patchUi({ library: true }))}
          {item('Fit everything', fitAll)}
          {Object.values(getState().ws.nodes).some((n) => !n.hidden) &&
            item('Clear canvas (move everything to the shelf)', () => hideNodes(Object.values(getState().ws.nodes).filter((n) => !n.hidden).map((n) => n.id)), true)}
        </>
      )}
    </div>
  );
}

// ---------------- toast ----------------
export function ToastView() {
  const t = useStore((s) => s.ui.toast);
  if (!t) return null;
  return (
    <div className={`toast ${t.tone === 'error' ? 'toast--error' : ''}`} role="status" aria-live="polite">
      <span>{t.text}</span>
      {t.action && (
        <button className="linkish" onClick={() => (patchUi({ toast: null }), t.action!.run())}>
          {t.action.label}
        </button>
      )}
    </div>
  );
}
