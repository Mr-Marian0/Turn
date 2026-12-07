import { memo, type ReactNode } from 'react';

/**
 * Small, safe Markdown renderer: produces React elements only (no innerHTML),
 * so transcript content can never inject markup or script.
 * Supports: fenced code, headings, lists, quotes, tables, rules, inline code/bold/italic/links.
 */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return <div className={`md ${className ?? ''}`}>{renderBlocks(text)}</div>;
});

function renderBlocks(src: string): ReactNode[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  let k = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(line);
    if (fence) {
      const close = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(close)) body.push(lines[i++]);
      i++;
      out.push(
        <pre key={k++} className="md-code" data-lang={fence[2] || undefined}>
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
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push(<hr key={k++} />);
      i++;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const rows: string[][] = [];
      const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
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
      out.push(<blockquote key={k++}>{renderBlocks(body.join('\n'))}</blockquote>);
      continue;
    }
    const li = /^(\s*)([-*+]|\d+[.)])\s+/.exec(line);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items: ReactNode[] = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (!m) {
          if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) {
            i++; // continuation line: fold into the previous item
            continue;
          }
          break;
        }
        const indent = m[1].length;
        const task = /^\[( |x|X)\]\s+(.*)$/.exec(m[3]);
        items.push(
          <li key={items.length} style={indent ? { marginLeft: Math.min(indent, 8) * 6 } : undefined} className={task ? 'md-task' : undefined}>
            {task ? <span className="md-check" aria-hidden>{task[1].trim() ? '✓' : ''}</span> : null}
            {inline(task ? task[2] : m[3])}
          </li>,
        );
        i++;
      }
      out.push(ordered ? <ol key={k++}>{items}</ol> : <ul key={k++}>{items}</ul>);
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6})\s|^\s*(```|~~~)|^\s*>|^(\s*)([-*+]|\d+[.)])\s+/.test(lines[i]) &&
      !(/^\s*\|.*\|\s*$/.test(lines[i]) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]))
    ) {
      para.push(lines[i++]);
    }
    if (!para.length) {
      para.push(lines[i++]); // guarantee progress
    }
    out.push(<p key={k++}>{inline(para.join('\n'))}</p>);
  }
  return out;
}

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s)>\]]+)/g;

function inline(s: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of s.matchAll(INLINE)) {
    if (m.index! > last) out.push(s.slice(last, m.index));
    if (m[1]) out.push(<code key={k++}>{m[2]}</code>);
    else if (m[3] || m[4]) out.push(<strong key={k++}>{m[3] || m[4]}</strong>);
    else if (m[5]) out.push(<em key={k++}>{m[5]}</em>);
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
