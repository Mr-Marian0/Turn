import { useEffect, useMemo, useState } from 'react';
import { patchUi, useStore } from '../store';
import { addSessionNode, createNewSessionDraft, refreshCanvases } from '../actions';
import { api } from '../api';
import { projectColor, projectName, timeAgo } from '../geometry';

/** Every discovered session, grouped by project folder. Click to place or jump to it. */
export function Library() {
  const open = useStore((s) => s.ui.library);
  const sessions = useStore((s) => s.sessions);
  const nodes = useStore((s) => s.ws.nodes);
  const canvases = useStore((s) => s.canvases);
  useEffect(() => {
    if (open) void refreshCanvases(); // "also on" hints come from each canvas's last save
  }, [open]);
  const canvasId = useStore((s) => s.canvasId);
  /** sessionId -> names of the *other* canvases it sits on (as of their last save). */
  const elsewhere = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const c of canvases) {
      if (c.id === canvasId) continue;
      for (const id of c.sessionIds) m.set(id, [...(m.get(id) || []), c.name]);
    }
    return m;
  }, [canvases, canvasId]);
  const [q, setQ] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const onCanvas = useMemo(() => {
    const m = new Map<string, boolean>();
    for (const n of Object.values(nodes)) if (n.kind === 'session' && n.sessionId) m.set(n.sessionId, !n.hidden);
    return m;
  }, [nodes]);

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = Object.values(sessions)
      .filter((s) => !needle || s.title.toLowerCase().includes(needle) || (s.cwd || '').toLowerCase().includes(needle))
      .sort((a, b) => b.lastActivity - a.lastActivity);
    const g = new Map<string, typeof list>();
    for (const s of list) {
      const k = s.cwd || s.project;
      g.set(k, [...(g.get(k) || []), s]);
    }
    return [...g.entries()];
  }, [sessions, q]);

  if (!open) return null;
  return (
    <aside className="drawer drawer--left" aria-label="Session library">
      <div className="drawer-head">
        <h2>Sessions</h2>
        <span className="count">{Object.keys(sessions).length}</span>
        <button
          className="btn btn--sm btn--ghost"
          disabled={refreshing}
          onClick={async () => {
            setRefreshing(true);
            await api.rescan().catch(() => {});
            setRefreshing(false);
          }}
          title="Sessions sync automatically; this forces a full rescan"
        >
          {refreshing ? 'Scanning…' : 'Rescan'}
        </button>
        <button className="icon-btn" aria-label="Close library" onClick={() => patchUi({ library: false })}>×</button>
      </div>
      <input className="search" placeholder="Filter by title or folder" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.stopPropagation()} autoFocus />
      <div className="drawer-body scroll">
        {groups.length === 0 && <p className="empty-note">{q ? 'No sessions match.' : 'No Claude Code sessions found in ~/.claude/projects yet.'}</p>}
        {groups.map(([cwd, list]) => (
          <section key={cwd} className="lib-group">
            <header className="lib-group-head" style={{ ['--spine' as string]: projectColor(cwd) }}>
              <span className="lib-proj" title={cwd}>{projectName(cwd)}</span>
              <button className="linkish" onClick={() => createNewSessionDraft(cwd)} title={`Start a new session in ${cwd}`}>+ New session</button>
            </header>
            {list.map((s) => {
              const state = onCanvas.get(s.id);
              return (
                <button key={s.id} className="lib-row" onClick={() => addSessionNode(s.id)}>
                  <span className="lib-title">{s.title}</span>
                  <span className="lib-meta">
                    {timeAgo(s.lastActivity)}
                    {state === true ? ' · on this canvas' : state === false ? ' · on shelf' : ''}
                    {elsewhere.get(s.id) && <span className="lib-also"> · also on {elsewhere.get(s.id)!.join(', ')}</span>}
                  </span>
                </button>
              );
            })}
          </section>
        ))}
      </div>
    </aside>
  );
}
