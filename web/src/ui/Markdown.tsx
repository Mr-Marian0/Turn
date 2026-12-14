import { memo, type ReactNode } from 'react';

/**
 * Small, safe Markdown renderer: produces React elements only (no innerHTML),
 * so transcript content can never inject markup or script.
 * Supports: fenced code, headings, lists, quotes, tables, rules, inline code/bold/italic/links.
 */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return <div className={`md ${className ?? ''}`}>{renderBlocks(text)}</div>;
});

/** A code fence: indent, marker, info string. A backtick after the marker means inline code instead. */
const FENCE = /^(\s*)(`{3,}|~{3,})([^`]*)$/;
const closesFence = (line: string, marker: string) => {
  const t = line.trim();
  return t.length >= marker.length && t === marker[0].repeat(t.length);
};
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
/** A list item: indent, marker, gap, text. */
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/;
const isOrdered = (marker: string) => /\d/.test(marker);
const isTable = (lines: string[], i: number) => /^\s*\|.*\|\s*$/.test(lines[i]) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]);
/** Whether line `i` starts something other than a paragraph. */
const startsBlock = (lines: string[], i: number) => /^#{1,6}\s|^\s*>/.test(lines[i]) || FENCE.test(lines[i]) || ITEM.test(lines[i]) || isTable(lines, i);

/** Width of a line's leading whitespace, in columns (a tab goes to the next multiple of 4). */
function indentOf(line: string) {
  let col = 0;
  for (let i = 0; i < line.length && /\s/.test(line[i]); i++) col += line[i] === '\t' ? 4 - (col % 4) : 1;
  return col;
}

/** Remove up to `n` columns of leading whitespace. */
function dedent(line: string, n: number) {
  let col = 0;
  let i = 0;
  while (i < line.length && col < n && /\s/.test(line[i])) col += line[i++] === '\t' ? 4 - (col % 4) : 1;
  return ' '.repeat(Math.max(0, col - n)) + line.slice(i);
}

const nextText = (lines: string[], i: number) => {
  while (i < lines.length && !lines[i].trim()) i++;
  return i;
};

/** Quotes and lists nested deeper than this show as plain text, so no input can exhaust the stack. */
const MAX_DEPTH = 20;

function renderBlocks(src: string, depth = 0): ReactNode[] {
  if (depth > MAX_DEPTH) return [<p key={0}>{inline(src)}</p>];
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  let k = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE.exec(line);
    if (fence) {
      const indent = indentOf(line); // a fence inside a list is indented, and so is its code
      const body: string[] = [];
      i++;
      while (i < lines.length && !closesFence(lines[i], fence[2])) body.push(dedent(lines[i++], indent));
      i++;
      out.push(
        <pre key={k++} className="md-code" data-lang={/^\s*([\w+#.-]*)/.exec(fence[3])![1] || undefined}>
          <code>{body.join('\n')}</code>
        </pre>,
      );
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = Math.min(h[1].length + 2, 6);
      const Tag = `h${level}` as 'h3';
      out.push(<Tag key={k++}>{inline(h[2])}</Tag>);
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push(<hr key={k++} />);
      i++;
      continue;
    }
    if (isTable(lines, i)) {
      const rows: string[][] = [];
      // "\|" is a literal pipe inside a cell, not a border.
      const cells = (l: string) => l.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
      const head = cells(line);
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push(
        <div className="md-table" key={k++}>
          <table>
            <thead>
              <tr>{head.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>{r.map((c, j) => <td key={j}>{inline(c)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(<blockquote key={k++}>{renderBlocks(body.join('\n'), depth + 1)}</blockquote>);
      continue;
    }
    const first = ITEM.exec(line);
    if (first) {
      const ordered = isOrdered(first[2]);
      const base = indentOf(line);
      const sibling = (at: number) => {
        const m = at < lines.length && !RULE.test(lines[at]) ? ITEM.exec(lines[at]) : null;
        return m && isOrdered(m[2]) === ordered ? m : null;
      };
      const items: ReactNode[] = [];
      for (let m = sibling(i); m; m = sibling(i)) {
        const gap = m[3].length > 4 ? 1 : m[3].length;
        const contentAt = indentOf(lines[i]) + m[2].length + gap;
        i++;
        // The item owns every line indented under it, blank lines between them, and whole code blocks.
        const body: string[] = [];
        for (;;) {
          const at = nextText(lines, i);
          if (at >= lines.length || indentOf(lines[at]) < base + 2) break;
          let end = at + 1;
          const marker = FENCE.exec(lines[at])?.[2];
          if (marker) {
            const close = lines.findIndex((l, j) => j > at && closesFence(l, marker));
            if (close > 0) end = close + 1;
          }
          while (i < end) body.push(lines[i++]);
        }
        const strip = Math.min(contentAt, ...body.filter((l) => l.trim()).map(indentOf));
        const task = /^\[( |x|X)\]\s+(.*)$/.exec(m[4]);
        items.push(
          <li key={items.length} className={task ? 'md-task' : undefined}>
            {task ? <span className="md-check" aria-hidden>{task[1].trim() ? '✓' : ''}</span> : null}
            {renderItem([task ? task[2] : m[4], ...body.map((l) => dedent(l, strip))], depth + 1)}
          </li>,
        );
        const next = nextText(lines, i); // blank lines between items don't end the list
        if (sibling(next)) i = next;
      }
      const start = parseInt(first[2], 10);
      out.push(ordered ? <ol key={k++} start={start === 1 ? undefined : start}>{items}</ol> : <ul key={k++}>{items}</ul>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) para.push(lines[i++]);
    if (!para.length) {
      para.push(lines[i++]); // guarantee progress
    }
    out.push(<p key={k++}>{inline(para.join('\n'))}</p>);
  }
  return out;
}

/** A list item's content: its own text goes straight into the <li>, anything after that as blocks. */
function renderItem(lines: string[], depth: number): ReactNode {
  let n = 0;
  while (n < lines.length && lines[n].trim() && !startsBlock(lines, n)) n++;
  return (
    <>
      {inline(lines.slice(0, n).join('\n'))}
      {n < lines.length ? renderBlocks(lines.slice(n).join('\n'), depth) : null}
    </>
  );
}

// Code, **bold** (which may hold *italics*), __bold__ (but not names like __init__), *italics*, links, bare URLs.
const INLINE =
  /(`+)([\s\S]*?[^`])\1(?!`)|\*\*((?:[^*]|\*(?!\*)|\*(?=\*\*(?!\*)))+?)\*\*(?!\*)|(?<!\w)__(?![a-z0-9]+__)([^_]+)__(?!\w)|\*([^*\s][^*]*)\*|\[([^[\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s)>\]]+)/g;

function inline(s: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of s.matchAll(INLINE)) {
    if (m.index! > last) out.push(s.slice(last, m.index));
    if (m[1]) out.push(<code key={k++}>{m[2]}</code>);
    else if (m[3] || m[4]) out.push(<strong key={k++}>{inline(m[3] || m[4])}</strong>);
    else if (m[5]) out.push(<em key={k++}>{inline(m[5])}</em>);
    else if (m[6]) out.push(link(m[7], m[6], k++));
    else if (m[8]) out.push(link(m[8], m[8], k++));
    last = m.index! + m[0].length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

function link(href: string, label: string, key: number) {
  // Only web links are clickable; local paths and other schemes stay as text.
  if (!/^https?:\/\//i.test(href)) return <span key={key} className="md-path">{label}</span>;
  return (
    <a key={key} href={href} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );
}
