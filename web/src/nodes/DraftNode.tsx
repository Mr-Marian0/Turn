import { patchNode, useStore } from '../store';
import { removeForever, sendPrompt } from '../actions';
import { projectName } from '../geometry';
import { Composer } from './Composer';
import { Frame, I, IconBtn, LockBtn, useLock, useSpine } from './NodeView';
import type { CanvasNode } from '../types';

/** An unsent branch or new session. Nothing runs and no session exists until the first prompt. */
export function DraftNode({ node, selected, far }: { node: CanvasNode; selected: boolean; far: boolean }) {
  const d = node.draft!;
  const source = useStore((s) => (d.sourceSessionId ? s.sessions[d.sourceSessionId] : undefined));
  const cwd = source?.cwd || d.cwd || null;
  const spine = useSpine(d.sourceSessionId, cwd);
  const heading = d.chat ? 'New chat' : d.mode === 'new' ? 'New session' : 'New branch';
  const locked = !!useLock(node.id);

  return (
    <Frame node={node} selected={selected} spine={spine} status="draft" label={heading} className="node--draft-shell">
      <header className="node-head" data-drag>
        <div className="node-titles">
          <div className="eyebrow">
            <span className="proj" style={{ color: spine }}>{projectName(cwd)}</span>
            <span className="branch-tag">{I.branch} not started</span>
          </div>
          <h2 className="node-title">{heading}{source ? <span className="of"> from “{source.title}”</span> : null}</h2>
        </div>
        <div className="node-tools">
          <LockBtn nodeId={node.id} />
          {!locked && <IconBtn label="Discard this draft" onClick={() => removeForever([node.id])}>{I.hide}</IconBtn>}
        </div>
      </header>
      {!far && (
        <>
          <div className="node-body scroll draft-body">
            {d.mode !== 'new' && (
              <div className="seg seg--wide" role="radiogroup" aria-label="How the branch gets context" data-nodrag>
                <button role="radio" aria-checked={d.mode === 'fork'} className={d.mode === 'fork' ? 'on' : ''} onClick={() => patchNode(node.id, { draft: { ...d, mode: 'fork' } })}>
                  Full history
                </button>
                <button role="radio" aria-checked={d.mode === 'fresh'} className={d.mode === 'fresh' ? 'on' : ''} onClick={() => patchNode(node.id, { draft: { ...d, mode: 'fresh', contextTurns: d.contextTurns ?? 6 } })}>
                  Recent context
                </button>
              </div>
            )}
            <p className="draft-explain">
              {d.mode === 'fork' && 'Claude Code copies this conversation into a new session (--fork-session). The original session is not changed.'}
              {d.mode === 'fresh' && (
                <>
                  A clean session. Up to the last{' '}
                  <select
                    data-nodrag
                    className="inline-select"
                    value={d.contextTurns ?? 6}
                    onChange={(e) => patchNode(node.id, { draft: { ...d, contextTurns: Number(e.target.value) } })}
                  >
                    {[3, 6, 12].map((n) => (
                      <option key={n} value={n}>{n}</option>
                    ))}
                  </select>{' '}
                  turns (prompts and replies, no tool output) are included as a labelled excerpt; very long ones are shortened or left out, oldest first. Claude is told it did not take part in them.
                </>
              )}
              {d.mode === 'new' && !d.chat && <>Starts an empty session in <code>{d.cwd}</code>.</>}
              {d.chat && (
                <>
                  A blank conversation for questions, research or study. Claude can search the web and read files in{' '}
                  <code>{d.cwd}</code>, but can't edit files or run commands.
                </>
              )}
            </p>
          </div>
          <Composer nodeId={node.id} placeholder={d.chat ? 'Ask anything…' : 'First prompt for the new session…'} sendLabel="Start" onSend={(t, m, a) => sendPrompt(node.id, t, m, a)} />
        </>
      )}
    </Frame>
  );
}
