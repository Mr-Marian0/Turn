import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useStore } from '../store';
import { projectColor } from '../geometry';
import type { CanvasNode, RunSnapshot } from '../types';
import { SessionNode } from './SessionNode';
import { TurnNode } from './TurnNode';
import { DraftNode } from './DraftNode';
import { NoteNode } from './NoteNode';
import { enterNode, isActive, isFresh, lockedBy, toggleNodeLock } from '../actions';

export const NodeView = memo(function NodeView({ node, selected, far }: { node: CanvasNode; selected: boolean; far: boolean }) {
  switch (node.kind) {
    case 'session':
      return <SessionNode node={node} selected={selected} far={far} />;
    case 'turn':
      return <TurnNode node={node} selected={selected} far={far} />;
    case 'draft':
      return <DraftNode node={node} selected={selected} far={far} />;
    case 'note':
      return <NoteNode node={node} selected={selected} far={far} />;
  }
});

/** Shared shell: position, spine, resize handle, connection port. */
export function Frame(props: {
  node: CanvasNode;
  selected: boolean;
  className?: string;
  spine?: string;
  ticks?: number;
  liveTick?: boolean;
  status?: string;
  children: ReactNode;
  label: string;
}) {
  const { node, selected } = props;
  const lock = useLock(node.id);
  const el = useRef<HTMLElement>(null);
  // Decided once, on mount: a node created moments ago gets the full entrance; one that merely
  // scrolled into view (culling) or came back from hiding keeps the light fade.
  const [entering] = useState(() => isFresh(node));
  useLayoutEffect(() => {
    if (entering && el.current) enterNode(el.current, node);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <section
      ref={el}
      className={`node node--${node.kind} ${entering ? 'is-entering' : ''} ${props.className ?? ''} ${selected ? 'is-selected' : ''} ${node.collapsed ? 'is-collapsed' : ''} ${props.status ? `st-${props.status}` : ''} ${lock ? 'is-locked' : ''}`}
      style={{
        transform: `translate(${node.x}px, ${node.y}px)`,
        width: node.w,
        // While Claude waits for a decision the node grows rather than hiding the buttons.
        height: node.collapsed || props.status === 'awaiting_approval' ? undefined : node.h,
        minHeight: props.status === 'awaiting_approval' && !node.collapsed ? node.h : undefined,
        zIndex: selected ? 2 : undefined,
        ['--spine' as string]: props.spine ?? '#59616d',
      }}
      data-node-id={node.id}
      aria-label={props.label}
    >
      {props.spine !== undefined && (
        <div className="spine" aria-hidden>
          {ticks(Math.min(props.ticks ?? 0, 14)).map((i, _, all) => (
            <span key={i} className={`tick ${props.liveTick && i === all.length - 1 ? 'is-live' : ''}`} />
          ))}
        </div>
      )}
      {props.children}
      {lock && (
        <span className="lock-badge" title={lock === 'group' ? 'Locked with its conversation' : 'Locked'} aria-label={lock === 'group' ? 'Locked with its conversation' : 'Locked'}>
          {I.lock}
        </span>
      )}
      <div className="port" data-port title="Drag to another node to connect" />
      {!node.collapsed && !lock && (
        <>
          <div className="resize resize--e" data-resize="e" aria-hidden />
          <div className="resize resize--s" data-resize="s" aria-hidden />
          <div className="resize resize--se" data-resize="se" title="Drag to resize" aria-hidden />
        </>
      )}
    </section>
  );
}

const ticks = (n: number) => [...Array(n).keys()];

export function useActiveRunForSession(sessionId?: string, pendingRunId?: string): RunSnapshot | undefined {
  return useStore((s) => {
    if (pendingRunId && s.runs[pendingRunId]) return s.runs[pendingRunId];
    if (!sessionId) return undefined;
    for (const r of Object.values(s.runs)) if (r.sessionId === sessionId && isActive(r.status)) return r;
    return undefined;
  });
}

export function useSpine(sessionId?: string, cwdFallback?: string | null) {
  const cwd = useStore((s) => (sessionId ? s.sessions[sessionId]?.cwd : undefined));
  return projectColor(cwd || cwdFallback || null);
}

export const STATUS_LABEL: Record<string, string> = {
  starting: 'Starting',
  running: 'Working',
  awaiting_approval: 'Needs approval',
  done: 'Done',
  error: 'Error',
  stopped: 'Stopped',
  interrupted: 'Interrupted',
  imported: 'View only',
  idle: 'Idle',
  elsewhere: 'Active elsewhere',
  missing: 'Transcript missing',
  pending: 'Starting',
};

export function StatusPill({ status }: { status: string }) {
  return (
    <span className={`pill pill--${status}`}>
      <i aria-hidden />
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

export function IconBtn({ label, onClick, children, active, disabled }: { label: string; onClick: () => void; children: ReactNode; active?: boolean; disabled?: boolean }) {
  return (
    <button className={`icon-btn ${active ? 'on' : ''}`} aria-label={label} title={label} onClick={onClick} disabled={disabled} aria-pressed={active}>
      {children}
    </button>
  );
}

/** Why this node is locked ('group' | 'self') or null. A string, so the selector stays stable. */
export function useLock(nodeId: string) {
  return useStore((s) => lockedBy(s.ws.nodes[nodeId], s.ws));
}

/** Lock / unlock one card. Disabled while its whole conversation is locked. */
export function LockBtn({ nodeId }: { nodeId: string }) {
  const lock = useLock(nodeId);
  const label =
    lock === 'group'
      ? 'Locked with its conversation (unlock the conversation first)'
      : lock
        ? 'Unlock: it can be moved, resized and removed again'
        : 'Lock: it can’t be moved, resized or removed';
  return (
    <IconBtn label={label} onClick={() => toggleNodeLock(nodeId)} active={!!lock} disabled={lock === 'group'}>
      {lock ? I.lock : I.unlock}
    </IconBtn>
  );
}

// Minimal stroke icons (16px grid)
export const I = {
  expand: <svg viewBox="0 0 16 16"><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9" /></svg>,
  shrink: <svg viewBox="0 0 16 16"><path d="M13 7H9V3M3 9h4v4M9 7l4.5-4.5M7 9l-4.5 4.5" /></svg>,
  collapse: <svg viewBox="0 0 16 16"><path d="M3 6l5 5 5-5" /></svg>,
  uncollapse: <svg viewBox="0 0 16 16"><path d="M3 10l5-5 5 5" /></svg>,
  branch: <svg viewBox="0 0 16 16"><circle cx="4" cy="3.5" r="1.6" /><circle cx="4" cy="12.5" r="1.6" /><circle cx="12" cy="6" r="1.6" /><path d="M4 5.1v5.8M12 7.6c0 2.6-3 2.4-6.6 4.2" /></svg>,
  history: <svg viewBox="0 0 16 16"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v2.6h2.6M8 5v3.2l2 1.3" /></svg>,
  hide: <svg viewBox="0 0 16 16"><path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 9h6.6l.7-9" /></svg>,
  copy: <svg viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5V3.8c0-.7-.6-1.3-1.3-1.3H3.8c-.7 0-1.3.6-1.3 1.3v5.4c0 .7.6 1.3 1.3 1.3h1.7" /></svg>,
  stop: <svg viewBox="0 0 16 16"><rect x="4" y="4" width="8" height="8" rx="1.5" /></svg>,
  send: <svg viewBox="0 0 16 16"><path d="M3 8h9.5M8.5 3.5 13 8l-4.5 4.5" /></svg>,
  putBack: <svg viewBox="0 0 16 16"><path d="M6 3.5 2.5 7 6 10.5M2.5 7h7a4 4 0 0 1 0 8h-2" /></svg>,
  target: <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5" /><circle cx="8" cy="8" r="1.6" /></svg>,
  lock: <svg viewBox="0 0 16 16"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg>,
  unlock: <svg viewBox="0 0 16 16"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 4.9-.7" /></svg>,
};
