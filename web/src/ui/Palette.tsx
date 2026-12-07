import { useEffect, useMemo, useState } from 'react';
import { patchUi, useStore } from '../store';
import { addSessionNode, focusNode } from '../actions';
import { projectName, timeAgo } from '../geometry';

interface Item {
  key: string;
  label: string;
  sub: string;
  run: () => void;
}

/** Ctrl/⌘+K: jump to anything — sessions (placed or not), result nodes, notes. */
export function Palette() {
  const open = useStore((s) => s.ui.palette);
  const sessions = useStore((s) => s.sessions);
  const nodes = useStore((s) => s.ws.nodes);
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);

  useEffect(() => {
    if (open) {
      setQ('');
      setI(0);
    }
  }, [open]);

  const items = useMemo<Item[]>(() => {
    const needle = q.trim().toLowerCase();
    const out: Item[] = [];
    for (const s of Object.values(sessions).sort((a, b) => b.lastActivity - a.lastActivity)) {
      if (needle && !`${s.title} ${s.cwd}`.toLowerCase().includes(needle)) continue;
      out.push({ key: s.id, label: s.title, sub: `${projectName(s.cwd)} · ${timeAgo(s.lastActivity)}`, run: () => addSessionNode(s.id) });
    }
    for (const n of Object.values(nodes)) {
      if (n.kind === 'turn' && n.turn && (!needle || n.turn.prompt.toLowerCase().includes(needle))) {
        out.push({ key: n.id, label: n.turn.prompt.slice(0, 90), sub: `Result node${n.hidden ? ' · on shelf' : ''}`, run: () => focusNode(n.id) });
      } else if (n.kind === 'note' && n.note?.text && (!needle || n.note.text.toLowerCase().includes(needle))) {
        out.push({ key: n.id, label: n.note.text.slice(0, 90), sub: `Note${n.hidden ? ' · on shelf' : ''}`, run: () => focusNode(n.id) });
      }
    }
    return out.slice(0, 60);
  }, [q, sessions, nodes]);

  if (!open) return null;
  const close = () => patchUi({ palette: false });
  const choose = (it?: Item) => {
    if (!it) return;
    close();
    it.run();
  };
  return (
    <div className="scrim" onPointerDown={close}>
      <div className="palette" role="dialog" aria-label="Search" onPointerDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          className="palette-input"
          placeholder="Search sessions, results and notes"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setI(0);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape') close();
            if (e.key === 'ArrowDown') (e.preventDefault(), setI((x) => Math.min(x + 1, items.length - 1)));
            if (e.key === 'ArrowUp') (e.preventDefault(), setI((x) => Math.max(x - 1, 0)));
            if (e.key === 'Enter') choose(items[i]);
          }}
        />
        <ul className="palette-list scroll" role="listbox">
          {items.map((it, idx) => (
            <li key={it.key} role="option" aria-selected={idx === i} className={idx === i ? 'on' : ''} onPointerEnter={() => setI(idx)} onClick={() => choose(it)}>
              <span className="pl-label">{it.label}</span>
              <span className="pl-sub">{it.sub}</span>
            </li>
          ))}
          {!items.length && <li className="pl-empty">Nothing matches “{q}”.</li>}
        </ul>
      </div>
    </div>
  );
}
