import { useEffect, useState } from 'react';
import { patchNode, patchUi, useStore } from '../store';
import { createBranch, focusNode, hideNodes, isActive, sendPrompt, sliceFor, sliceRecent, sliceTurn, stopRun, toggleExpand } from '../actions';
import { api } from '../api';
import { projectName, timeAgo } from '../geometry';
import { Markdown } from '../ui/Markdown';
import { Activity, UserBubble } from './TurnNode';
import { Composer } from './Composer';
import { Frame, I, IconBtn, LockBtn, StatusPill, useActiveRunForSession, useLock, useSpine } from './NodeView';
import { BranchMenu } from './BranchMenu';
import type { CanvasNode, Turn } from '../types';

export function SessionNode({ node, selected, far }: { node: CanvasNode; selected: boolean; far: boolean }) {
  const s = useStore((st) => (node.sessionId ? st.sessions[node.sessionId] : undefined));
  const branch = useStore((st) => (node.sessionId ? st.ws.branches[node.sessionId] : undefined));
  const sourceTitle = useStore((st) => (branch ? st.sessions[branch.source]?.title : undefined));
  const turnNodes = useStore((st) => Object.values(st.ws.nodes).filter((n) => n.kind === 'turn' && n.turn?.ownerId === node.id && !n.hidden).length);
  const run = useActiveRunForSession(node.sessionId, node.pendingRunId);
  const spine = useSpine(node.sessionId, run?.cwd);
  const locked = !!useLock(node.id);
  const [menu, setMenu] = useState(false);

  // Last time one of *our* runs touched this session, so our own writes don't look like another client.
  const ownLast = useStore((st) => {
    let t = 0;
    for (const r of Object.values(st.runs)) if (r.sessionId === node.sessionId) t = Math.max(t, r.endedAt || r.startedAt);
    return t;
  });
  const active = run && isActive(run.status);
  const recentlyTouched = !!s && !active && Date.now() - s.lastActivity < 90_000 && s.lastActivity - ownLast > 8_000;
  const status = !node.sessionId && node.pendingRunId ? 'pending' : active ? run!.status : !s ? 'missing' : recentlyTouched ? 'elsewhere' : 'idle';
  const title = s?.title || (branch ? `Branch of ${sourceTitle ?? 'a session'}` : node.pendingRunId ? 'New session' : 'Session');
  const cwd = s?.cwd || run?.cwd || null;

  return (
    <Frame node={node} selected={selected} spine={spine} ticks={turnNodes} liveTick={!!active} status={status} label={`Session: ${title}`}>
      <header className="node-head" data-drag>
        <div className="node-titles">
          <div className="eyebrow">
            <span className="proj" style={{ color: spine }}>{projectName(cwd)}</span>
            {branch && <span className="branch-tag" title={`Branched (${branch.mode === 'fork' ? 'full history' : 'context excerpt'}) from “${sourceTitle ?? branch.source}”`}>{I.branch} {branch.mode === 'fork' ? 'fork' : 'branch'}</span>}
          </div>
          <h2 className="node-title" title={title}>{title}</h2>
        </div>
        {!far && (
          <div className="node-tools">
            <IconBtn label="Branch into a new session" onClick={() => setMenu((m) => !m)} active={menu}>{I.branch}</IconBtn>
            <IconBtn label="Full conversation" onClick={() => node.sessionId && patchUi({ transcript: node.sessionId })}>{I.history}</IconBtn>
            <IconBtn label={node.expandedFrom ? 'Restore size' : 'Expand'} onClick={() => toggleExpand(node.id)}>{node.expandedFrom ? I.shrink : I.expand}</IconBtn>
            <IconBtn label={node.collapsed ? 'Show contents' : 'Collapse'} onClick={() => patchNode(node.id, { collapsed: !node.collapsed })}>{node.collapsed ? I.uncollapse : I.collapse}</IconBtn>
            <LockBtn nodeId={node.id} />
            {!locked && <IconBtn label="Remove from canvas (keeps the transcript)" onClick={() => hideNodes([node.id])}>{I.hide}</IconBtn>}
          </div>
        )}
        {menu && node.sessionId && <BranchMenu onPick={(m) => (setMenu(false), createBranch(node.id, m))} onClose={() => setMenu(false)} />}
      </header>
      <div className="meta-row">
        <StatusPill status={status} />
        <span className="meta">{s ? timeAgo(s.lastActivity) : ''}</span>
        {s && s.size > 20e6 && <span className="meta" title="Large transcript: only recent turns are read">{Math.round(s.size / 1e6)} MB</span>}
      </div>
      {!node.collapsed && !far && (
        <>
          <div className="node-body scroll">
            {!s && !node.pendingRunId && <p className="empty-note">This session's transcript is no longer in ~/.claude/projects. The canvas keeps its position and connections.</p>}
            {s && (node.expandedFrom ? <ExpandedHistory sessionId={s.id} lastActivity={s.lastActivity} /> : <RecentTurns turns={s.recent} hasEarlier={s.hasEarlier} sessionId={s.id} />)}
            {!s && node.pendingRunId && <p className="empty-note">Waiting for Claude Code to create the session…</p>}
          </div>
          <Composer
            nodeId={node.id}
            placeholder="Continue this session…"
            sendLabel="Send"
            busy={!!active}
            disabled={!node.sessionId ? 'Waiting for the session to start…' : !s ? 'Transcript missing' : null}
            warning={recentlyTouched ? 'This session changed in the last minute. It may be open in another Claude Code window.' : null}
            onSend={(t, m, a) => sendPrompt(node.id, t, m, a)}
            onStop={run ? () => stopRun(run.id) : undefined}
          />
        </>
      )}
    </Frame>
  );
}

function RecentTurns({ turns, hasEarlier, sessionId }: { turns: Turn[]; hasEarlier: boolean; sessionId: string }) {
  if (!turns.length) return <p className="empty-note">No messages yet.</p>;
  // Only the latest exchange: older turns are one click away in the full conversation.
  const shown = turns.slice(-1);
  return (
    <div className="turns">
      <div className="turns-actions">
        {(hasEarlier || turns.length > shown.length) && (
          <button className="earlier" onClick={() => patchUi({ transcript: sessionId })}>
            Earlier turns
          </button>
        )}
        <button className="earlier" onClick={() => sliceRecent(sessionId)} title="Detach the latest questions and answers into numbered, view-only cards">
          Slice recent turns into cards
        </button>
      </div>
      {shown.map((t) => (
        <TurnPreview key={t.id} t={t} actions={<SliceLink sessionId={sessionId} t={t} />} />
      ))}
    </div>
  );
}

export function TurnPreview({ t, actions }: { t: Turn; actions?: React.ReactNode }) {
  return (
    <article className="turn-preview">
      <UserBubble text={t.prompt} />
      {t.response ? (
        <Markdown text={t.response} className="a" />
      ) : (
        <p className="thinking-line">{t.working ? <><span className="dotpulse" aria-hidden /> Claude is still working on this…</> : <span className="empty-note">No text reply yet.</span>}</p>
      )}
      {t.steps && t.steps.length > 0 ? (
        <Activity
          live={false}
          blocks={t.steps.map((b, i) => (b.type === 'text' ? b : { type: 'tool' as const, id: String(i), name: b.name, summary: b.summary, state: 'done' as const }))}
        />
      ) : t.toolCount > 0 ? (
        <p className="tool-line">
          {t.toolCount} step{t.toolCount > 1 ? 's' : ''} behind this answer
          {t.toolErrors ? ` · ${t.toolErrors} failed` : ''}
        </p>
      ) : null}
      {t.truncated && <p className="empty-note">Reply shortened for preview.</p>}
      {actions}
    </article>
  );
}

/** "Slice out" for a past turn, or a link to its card when it already has one. */
export function SliceLink({ sessionId, t }: { sessionId: string; t: Turn }) {
  const card = useStore(() => sliceFor(t.id));
  const onCanvas = card && !card.hidden;
  return (
    <button
      className="linkish pin"
      onClick={() => (onCanvas ? focusNode(card.id) : sliceTurn(sessionId, t))}
      title={onCanvas ? 'This turn already has its own card' : 'Detach this question and answer into its own view-only card'}
    >
      {onCanvas ? 'Sliced · show card' : 'Slice out'}
    </button>
  );
}

/** Expanded node: lazily load more turns than the summary carries. */
function ExpandedHistory({ sessionId, lastActivity }: { sessionId: string; lastActivity: number }) {
  const [turns, setTurns] = useState<Turn[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.turns(sessionId, null, 6).then(
      (p) => live && setTurns(p.turns),
      (e) => live && setErr(e.message),
    );
    return () => {
      live = false;
    };
  }, [sessionId, lastActivity]);
  if (err) return <p className="empty-note">{err}</p>;
  if (!turns) return <p className="empty-note">Loading recent turns…</p>;
  return (
    <div className="turns">
      <div className="turns-actions">
        <button className="earlier" onClick={() => patchUi({ transcript: sessionId })}>
          Open full conversation
        </button>
        <button className="earlier" onClick={() => sliceRecent(sessionId)}>Slice recent turns into cards</button>
      </div>
      {turns.map((t) => (
        <TurnPreview key={t.id} t={t} actions={<SliceLink sessionId={sessionId} t={t} />} />
      ))}
    </div>
  );
}
