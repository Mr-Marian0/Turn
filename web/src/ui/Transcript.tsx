import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { patchUi, useStore } from '../store';
import { api } from '../api';
import { projectName } from '../geometry';
import { SliceLink, TurnPreview } from '../nodes/SessionNode';
import type { Turn } from '../types';

/**
 * Full conversation in reading order: oldest at the top, newest at the bottom (same as the
 * conversation card). It opens scrolled to the end; earlier turns load page by page above,
 * keeping the reader's place.
 */
export function Transcript() {
  const sessionId = useStore((s) => s.ui.transcript);
  const s = useStore((st) => (sessionId ? st.sessions[sessionId] : undefined));
  const [turns, setTurns] = useState<Turn[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // What to do with the scroll position after the next render: jump to the end, or keep the
  // reader's place when earlier turns are added above (distance from the bottom stays the same).
  const scrollPlan = useRef<{ kind: 'end' } | { kind: 'keep'; fromBottom: number } | null>(null);

  // The conversation the panel shows right now. A load that finishes after the panel switched to
  // another conversation is dropped; otherwise its turns appeared under the new conversation's title.
  const shownId = useRef(sessionId);
  shownId.current = sessionId;

  const load = async (before: number | null, reset: boolean) => {
    if (!sessionId) return;
    const forId = sessionId;
    setLoading(true);
    setErr(null);
    try {
      const p = await api.turns(forId, before, 8);
      if (shownId.current !== forId) return;
      const el = bodyRef.current;
      scrollPlan.current = reset || !el ? { kind: 'end' } : { kind: 'keep', fromBottom: el.scrollHeight - el.scrollTop };
      setTurns((prev) => (reset ? p.turns : [...p.turns, ...prev]));
      setCursor(p.nextBefore);
      setMore(p.hasMore);
    } catch (e: any) {
      if (shownId.current === forId) setErr(e.message);
    } finally {
      if (shownId.current === forId) setLoading(false);
    }
  };

  const [loadedAt, setLoadedAt] = useState(0);
  useEffect(() => {
    setTurns([]);
    setLoadedAt(Date.now());
    if (sessionId) void load(null, true);
  }, [sessionId]);
  const stale = !!s && s.lastActivity > loadedAt + 1000;

  useLayoutEffect(() => {
    const el = bodyRef.current, plan = scrollPlan.current;
    if (!el || !plan) return;
    scrollPlan.current = null;
    el.scrollTop = plan.kind === 'end' ? el.scrollHeight : el.scrollHeight - plan.fromBottom;
  }, [turns]);

  if (!sessionId) return null;
  return (
    <aside className="drawer drawer--right" aria-label="Full conversation">
      <div className="drawer-head">
        <div>
          <p className="eyebrow">{projectName(s?.cwd)} · oldest at the top</p>
          <h2>{s?.title ?? 'Conversation'}</h2>
        </div>
        <button className="icon-btn" aria-label="Close conversation" onClick={() => patchUi({ transcript: null })}>×</button>
      </div>
      <div className="drawer-body scroll" ref={bodyRef}>
        {!loading && more && cursor != null && (
          <button className="btn btn--ghost load-more" onClick={() => load(cursor, false)}>
            Load earlier turns
          </button>
        )}
        {!loading && !more && turns.length > 0 && <p className="empty-note">Start of the conversation.</p>}
        {loading && <p className="empty-note">Reading transcript…</p>}
        {turns.map((t) => (
          <TurnPreview
            key={t.id}
            t={t}
            actions={<SliceLink sessionId={sessionId} t={t} />}
          />
        ))}
        {err && <p className="empty-note">{err}</p>}
        {stale && (
          <button className="btn btn--sm refresh-banner" onClick={() => (setLoadedAt(Date.now()), load(null, true))}>
            New activity in this session · Refresh
          </button>
        )}
      </div>
    </aside>
  );
}
