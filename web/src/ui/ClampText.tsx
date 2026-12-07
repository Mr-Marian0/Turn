import { useLayoutEffect, useRef, useState } from 'react';

/**
 * Text clamped to a few lines, with a "more… / less" toggle that appears only
 * when the text actually overflows.
 */
export function ClampText({ text, lines, as = 'p', className = '' }: { text: string; lines: number; as?: 'p' | 'h2'; className?: string }) {
  const ref = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, open, lines]);

  const Tag = as as any;
  return (
    <>
      <Tag
        ref={ref}
        className={`clamp ${open ? 'is-open scroll' : ''} ${className}`}
        style={open ? undefined : { WebkitLineClamp: lines }}
      >
        {text}
      </Tag>
      {(overflows || open) && (
        <button className="linkish clamp-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? 'less' : 'more…'}
        </button>
      )}
    </>
  );
}
