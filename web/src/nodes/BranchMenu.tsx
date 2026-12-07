import { useEffect, useRef } from 'react';

/** Two honest ways to branch. Both create a NEW session; the source is never modified. */
export function BranchMenu({ onPick, onClose }: { onPick: (m: 'fork' | 'fresh') => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const off = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener('pointerdown', off, true);
    return () => window.removeEventListener('pointerdown', off, true);
  }, [onClose]);
  return (
    <div className="pop branch-menu" ref={ref} data-nodrag role="menu">
      <button role="menuitem" onClick={() => onPick('fork')}>
        <strong>Fork with full history</strong>
        <span>New session that starts from a copy of this conversation's current state. Uses Claude Code's <code>--fork-session</code>.</span>
      </button>
      <button role="menuitem" onClick={() => onPick('fresh')}>
        <strong>New session with recent context</strong>
        <span>Clean session. The latest turns are passed in as a labelled excerpt; tool state is not carried over.</span>
      </button>
    </div>
  );
}
