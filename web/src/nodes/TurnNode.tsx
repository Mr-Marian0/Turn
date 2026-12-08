import { useState } from 'react';
import { patchNode, toast, useStore } from '../store';
import { answerApproval, cardsOf, createBranch, focusNode, hideNodes, isActive, isSlice, putBack, sendPrompt, stopRun, toggleExpand } from '../actions';
import { projectName, timeAgo } from '../geometry';
import { Markdown } from '../ui/Markdown';
import { ClampText } from '../ui/ClampText';
import { Composer } from './Composer';
import { AttachmentList } from '../ui/Attachments';
import { BranchMenu } from './BranchMenu';
import { Frame, I, IconBtn, LockBtn, StatusPill, useLock, useSpine } from './NodeView';
import type { CanvasNode, PendingApproval, RunBlock } from '../types';

/**
 * One prompt + its result, as its own node. The newest answer is always on screen:
 * intermediate narration and tool calls fold into an "activity" strip, the final
 * reply gets the space.
 */
export function TurnNode({ node, selected, far }: { node: CanvasNode; selected: boolean; far: boolean }) {
  const turn = node.turn!;
  const run = useStore((s) => (turn.runId ? s.runs[turn.runId] : undefined));
  const owner = useStore((s) => s.ws.nodes[turn.ownerId]);
  const sessionId = turn.sessionId || owner?.sessionId;
  const ownerTitle = useStore((s) => (sessionId ? s.sessions[sessionId]?.title : undefined));
  const cwd = useStore((s) => (sessionId ? s.sessions[sessionId]?.cwd : undefined)) || run?.cwd;
  const slice = isSlice(node);
  // Position in the conversation's sequence of cards, e.g. "3/5". Returned as a string so the selector stays stable.
  const seq = useStore((s) => {
    const cards = cardsOf(turn.ownerId, s.ws);
    const i = cards.findIndex((n) => n.id === node.id);
    return i < 0 ? '' : `${i + 1}/${cards.length}`;
  });
  const isTail = !slice && seq !== '' && seq.split('/')[0] === seq.split('/')[1];
  const sessionBusy = useStore((s) => Object.values(s.runs).some((r) => r.sessionId === sessionId && isActive(r.status)));
  const spine = useSpine(sessionId, cwd);
  const locked = !!useLock(node.id);
  const [menu, setMenu] = useState(false);

  const live = run && isActive(run.status);
  const status = run ? run.status : turn.status;
  const blocks: RunBlock[] = live ? run!.blocks : turn.blocks;
  const draft = live ? run!.draft : '';
  const pending = live ? run!.pending : [];
  const error = run?.error ?? turn.error;
  const denials = run?.result?.denials ?? turn.denials;

  // The answer is Claude's last message, and only once the turn is over and nothing came after
  // it. Text written before a tool call ("Let me check…") is narration: it stays in the steps.
  const lastIsText = !live && blocks.length > 0 && blocks[blocks.length - 1].type === 'text';
  const finalText = lastIsText ? (blocks[blocks.length - 1] as { text: string }).text : '';
  const activity = lastIsText ? blocks.slice(0, -1) : blocks;
  const tools = activity.filter((b) => b.type === 'tool');
  const runningTool = live ? [...tools].reverse().find((b) => b.type === 'tool' && b.state === 'running') : undefined;
  const elapsed = (run?.endedAt ?? turn.endedAt ?? 0) - (run?.startedAt ?? turn.startedAt);

  return (
    <Frame node={node} selected={selected} spine={spine} status={status} label={`Turn: ${turn.prompt.slice(0, 60)}`} className="node--turnish">
      <header className="node-head" data-drag>
        <div className="node-titles">
          <div className="eyebrow">
            {seq && (
              <span className="seq" style={{ borderColor: spine, color: spine }} title={`Card ${seq.replace('/', ' of ')} in this conversation, in the order the questions were asked`}>
                #{seq.split('/')[0]}
              </span>
            )}
            {slice && <span className="slice-tag" title="Detached from the conversation for reading. Ask follow-ups from the session card or the latest card.">view only</span>}
            <button className="proj linkish" style={{ color: spine }} onClick={() => focusNode(turn.ownerId)} title="Go to the session node">
              {projectName(cwd)} · {ownerTitle ?? 'session'}
            </button>
          </div>
          {far && <h2 className="node-title node-title--prompt" title={turn.prompt}>{turn.prompt}</h2>}
        </div>
        {!far && (
          <div className="node-tools">
            <IconBtn label="Copy reply" onClick={() => copy(finalText)}>{I.copy}</IconBtn>
            {!slice && <IconBtn label="Branch into a new session" onClick={() => setMenu((m) => !m)} active={menu}>{I.branch}</IconBtn>}
            <IconBtn label={node.expandedFrom ? 'Restore size' : 'Expand'} onClick={() => toggleExpand(node.id)}>{node.expandedFrom ? I.shrink : I.expand}</IconBtn>
            <IconBtn label={node.collapsed ? 'Show contents' : 'Collapse'} onClick={() => patchNode(node.id, { collapsed: !node.collapsed })}>{node.collapsed ? I.uncollapse : I.collapse}</IconBtn>
            <LockBtn nodeId={node.id} />
            {locked ? null : slice ? (
              <IconBtn label="Put back into the conversation (removes this card)" onClick={() => putBack([node.id])}>{I.putBack}</IconBtn>
            ) : (
              <IconBtn label="Remove from canvas (restore from the shelf)" onClick={() => hideNodes([node.id])}>{I.hide}</IconBtn>
            )}
          </div>
        )}
        {menu && sessionId && <BranchMenu onPick={(m) => (setMenu(false), createBranch(node.id, m))} onClose={() => setMenu(false)} />}
      </header>
      <div className="meta-row">
        <StatusPill status={status} />
        <span className="meta">
          {live ? plainStep(runningTool, !!draft, activity.length) : turn.endedAt || run?.endedAt ? `${timeAgo(run?.endedAt ?? turn.endedAt)}${elapsed > 0 ? ` · took ${fmtDur(elapsed)}` : ''}` : ''}
        </span>
        {live && (
          <button className="btn btn--sm btn--stop meta-stop" onClick={() => stopRun(run!.id)}>
            {I.stop} Stop
          </button>
        )}
      </div>
      {!node.collapsed && !far && (
        <>
          {pending.length > 0 && (
            // Pinned above the scrolling body so the decision buttons are always visible.
            <div className="approvals-dock">
              <Approval key={pending[0].requestId} runId={run!.id} p={pending[0]} more={pending.length - 1} />
            </div>
          )}
          <div className="node-body scroll">
            <UserBubble text={turn.prompt} />
            <AttachmentList items={turn.attachments ?? run?.attachments} />
            {live ? (
              // While Claude works: one plain status line, no narration. The answer appears when it's done.
              <div className="working">
                <p className="thinking-line">
                  <span className="dotpulse" aria-hidden /> {status === 'awaiting_approval' ? 'Waiting for your decision' : plainStep(runningTool, !!draft, activity.length)}
                </p>
              </div>
            ) : finalText ? (
              <Markdown text={finalText} className="a" />
            ) : status === 'done' ? (
              <p className="empty-note">Claude finished without a text reply.</p>
            ) : status === 'stopped' || status === 'interrupted' ? (
              <p className="empty-note">Ended before Claude wrote an answer. What it did is in the steps below.</p>
            ) : null}
            {activity.length > 0 && <Activity blocks={activity} live={!!live} />}
            {run?.notice && <p className="notice">{run.notice}</p>}
            {error && !live && (
              <div className="callout callout--error">
                <strong>{status === 'interrupted' ? 'This turn was interrupted.' : status === 'stopped' ? 'Stopped.' : 'Claude Code reported an error.'}</strong>
                <pre>{error}</pre>
              </div>
            )}
            {!!denials?.length && (
              <div className="callout">
                <strong>Declined during this turn</strong>
                <ul>
                  {denials.map((d, i) => (
                    <li key={i}>
                      <code>{d.tool}</code> {d.detail}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          {isTail && owner?.kind === 'session' && (
            <Composer
              nodeId={node.id}
              placeholder="Ask a follow-up — it opens as a new node"
              sendLabel="Ask"
              busy={sessionBusy}
              disabled={!sessionId ? 'Waiting for the session to start…' : null}
              onSend={(t, m, a) => sendPrompt(node.id, t, m, a)}
            />
          )}
        </>
      )}
    </Frame>
  );
}

/** The user's own question: right-aligned and tinted so it never blends into the reply. */
export function UserBubble({ text, lines = 4 }: { text: string; lines?: number }) {
  return (
    <div className="ask">
      <div className="ask-bubble">
        <ClampText text={text} lines={lines} />
      </div>
    </div>
  );
}

export function Activity({ blocks, live }: { blocks: RunBlock[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const tools = blocks.filter((b) => b.type === 'tool').length;
  const notes = blocks.length - tools;
  const failed = blocks.filter((b) => b.type === 'tool' && b.state === 'error').length;
  return (
    <div className={`activity ${open ? 'is-open' : ''}`}>
      <button className="activity-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="activity-bars" aria-hidden>
          {blocks.slice(-24).map((b, i) => (
            <i key={i} className={b.type === 'tool' ? `t-${b.state}` : 't-note'} />
          ))}
        </span>
        {open ? 'Hide steps' : 'Show the steps behind this answer'}
        <span className="activity-count">
          {tools + notes} step{tools + notes === 1 ? '' : 's'}
          {failed ? ` · ${failed} failed` : ''}
          {live && !open ? ' · live' : ''}
        </span>
      </button>
      {open && (
        <ol className="activity-list">
          {blocks.map((b, i) =>
            b.type === 'tool' ? (
              <li key={i} className={`act-tool t-${b.state}`}>
                <code>{b.name}</code> <span>{b.summary}</span>
              </li>
            ) : (
              <li key={i} className="act-note">
                {b.text.length > 600 ? b.text.slice(0, 600) + '…' : b.text}
              </li>
            ),
          )}
        </ol>
      )}
    </div>
  );
}

function Approval({ runId, p, more }: { runId: string; p: PendingApproval; more: number }) {
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false);
  const act = async (d: 'allow' | 'deny', remember = false) => {
    setBusy(true);
    await answerApproval(runId, p.requestId, d, remember);
    setBusy(false);
  };
  // Same rule as the service's `rememberable`: shells and connected (mcp__) tools are approved call by call.
  const shellLike = p.tool === 'Bash' || p.tool === 'PowerShell' || p.tool.startsWith('mcp__');
  return (
    <div className="approval" role="group" aria-label={`Approval needed for ${p.tool}`}>
      <div className="approval-head">
        <span className="approval-kicker">Claude wants to use</span>
        <code className="approval-tool">{p.tool}</code>
        {more > 0 && <span className="approval-more">+{more} more waiting</span>}
      </div>
      {p.description && p.description !== p.detail && <p className="approval-desc">{p.description}</p>}
      <pre className="approval-detail">{p.detail || '(no arguments)'}</pre>
      <button className="linkish" onClick={() => setShow((s) => !s)}>{show ? 'Hide full input' : 'Show full input'}</button>
      {show && <pre className="approval-input">{p.input}</pre>}
      <div className="approval-actions">
        <button className="btn btn--allow" disabled={busy} onClick={() => act('allow')}>Allow once</button>
        {!shellLike && (
          <button className="btn" disabled={busy} onClick={() => act('allow', true)} title={`Allow ${p.tool} for the rest of this turn`}>
            Allow {p.tool} this turn
          </button>
        )}
        <button className="btn btn--deny" disabled={busy} onClick={() => act('deny')}>Deny</button>
      </div>
    </div>
  );
}

const TOOL_WORDS: [RegExp, string][] = [
  [/^(Bash|PowerShell|Shell)/i, 'Running a command'],
  [/^(Read|NotebookRead)/i, 'Reading a file'],
  [/^(Edit|MultiEdit|Write|NotebookEdit)/i, 'Editing a file'],
  [/^(Grep|Glob|LS|Search)/i, 'Searching the project'],
  [/^Web/i, 'Looking things up online'],
  [/^(Task|Agent)/i, 'Handing part of the work to a helper'],
  [/^TodoWrite/i, 'Planning the next steps'],
  [/^mcp__/i, 'Using a connected tool'],
];

/** One plain-language line for what Claude is doing right now. */
export function plainStep(tool: RunBlock | undefined, writing: boolean, steps: number) {
  const n = steps > 1 ? ` · step ${steps}` : '';
  if (tool && tool.type === 'tool') return (TOOL_WORDS.find(([re]) => re.test(tool.name))?.[1] ?? 'Working') + '…' + n;
  return (writing ? 'Writing…' : 'Thinking…') + n;
}

function fmtDur(ms: number) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function copy(text: string) {
  if (!text) return;
  navigator.clipboard.writeText(text).then(
    () => toast('Reply copied.'),
    () => toast('Copy failed: the browser blocked clipboard access.', { tone: 'error' }),
  );
}
