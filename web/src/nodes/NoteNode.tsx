import { useEffect, useRef } from 'react';
import { patchNode, patchUi, useStore } from '../store';
import { hideNodes } from '../actions';
import { Frame, I, IconBtn, LockBtn, useLock } from './NodeView';
import type { CanvasNode } from '../types';

const TINTS = ['#e8e2d4', '#c7b56b', '#7fb7a4', '#d98a9b', '#8fa6e8'];

export function NoteNode({ node, selected, far }: { node: CanvasNode; selected: boolean; far: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const focusReq = useStore((s) => s.ui.focusComposer === node.id);
  useEffect(() => {
    if (focusReq) {
      ref.current?.focus({ preventScroll: true });
      patchUi({ focusComposer: null });
    }
  }, [focusReq]);
  const tint = node.note?.tint ?? TINTS[0];
  const locked = !!useLock(node.id);
  return (
    <Frame node={node} selected={selected} label="Note" className="node--notecard">
      <header className="node-head note-head" data-drag style={{ ['--tint' as string]: tint }}>
        <span className="note-kicker">Note</span>
        {!far && (
          <div className="node-tools">
            {TINTS.map((t) => (
              <button key={t} className={`swatch ${t === tint ? 'on' : ''}`} style={{ background: t }} aria-label="Note colour" onClick={() => patchNode(node.id, { note: { text: node.note?.text ?? '', tint: t } })} />
            ))}
            <LockBtn nodeId={node.id} />
            {!locked && <IconBtn label="Remove note" onClick={() => hideNodes([node.id])}>{I.hide}</IconBtn>}
          </div>
        )}
      </header>
      <textarea
        ref={ref}
        className="note-text scroll"
        style={{ ['--tint' as string]: tint }}
        value={node.note?.text ?? ''}
        placeholder="Write a note…"
        onChange={(e) => patchNode(node.id, { note: { ...node.note, text: e.target.value } })}
        onKeyDown={(e) => e.stopPropagation()}
        data-nodrag
      />
    </Frame>
  );
}
