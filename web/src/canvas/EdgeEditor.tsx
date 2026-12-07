import { useStore } from '../store';
import { patchEdge, removeEdge } from '../actions';
import { anchorPath } from './Edges';
import { nodeRect } from '../geometry';
import type { ManualPurpose } from '../types';

const PURPOSES: { id: ManualPurpose; label: string; hint: string }[] = [
  { id: 'related', label: 'Related', hint: 'Loosely related discussions' },
  { id: 'depends', label: 'Depends on', hint: 'One builds on the other (arrow)' },
  { id: 'reference', label: 'Reference', hint: 'Points to supporting material' },
];

/** Floating editor for the selected manual connection. Automatic connections are not editable. */
export function EdgeEditor() {
  const id = useStore((s) => s.selection.edge);
  const edge = useStore((s) => (id ? s.ws.edges[id] : undefined));
  const a = useStore((s) => (edge ? s.ws.nodes[edge.from] : undefined));
  const b = useStore((s) => (edge ? s.ws.nodes[edge.to] : undefined));
  const zoom = useStore((s) => s.ws.viewport.zoom);
  if (!edge || edge.kind !== 'manual' || !a || !b) return null;
  const p = anchorPath(nodeRect(a), nodeRect(b));
  return (
    <div className="edge-editor" style={{ transform: `translate(${p.mx}px, ${p.my}px) scale(${1 / zoom}) translate(-50%, 14px)` }} onPointerDown={(e) => e.stopPropagation()}>
      <div className="seg" role="radiogroup" aria-label="Connection type">
        {PURPOSES.map((x) => (
          <button key={x.id} role="radio" aria-checked={edge.purpose === x.id} title={x.hint} className={edge.purpose === x.id ? 'on' : ''} onClick={() => patchEdge(edge.id, { purpose: x.id })}>
            {x.label}
          </button>
        ))}
      </div>
      <input
        className="edge-input"
        placeholder="Label"
        maxLength={60}
        defaultValue={edge.label ?? ''}
        key={edge.id}
        onChange={(e) => patchEdge(edge.id, { label: e.target.value || undefined })}
        onKeyDown={(e) => e.stopPropagation()}
      />
      <button className="btn btn--danger btn--sm" onClick={() => removeEdge(edge.id)}>
        Remove
      </button>
    </div>
  );
}
