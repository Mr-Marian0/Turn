import fs from 'node:fs/promises';
import { shouldSkip, classify } from './parser.mjs';

/**
 * Read-only JSONL access. Files are always opened with flag 'r'; nothing here writes.
 * Large transcripts (100MB+) are never parsed whole: previews read backward from the
 * end, and live sync reads forward from the last known byte offset.
 */

const NL = 10;

/** Parse complete lines inside buf[from, to) whose absolute file offset is base+from. */
function parseLines(buf, from, to, base, out, stats) {
  let s = from;
  while (s < to) {
    let e = buf.indexOf(NL, s);
    if (e === -1 || e > to) e = to;
    if (e > s && !shouldSkip(buf, s)) {
      let rec;
      try {
        rec = JSON.parse(buf.toString('utf8', s, e));
      } catch {
        stats.malformed++;
        rec = null;
      }
      const entry = rec && classify(rec);
      if (entry) {
        entry.offset = base + s;
        out.push(entry);
      }
    }
    s = e + 1;
  }
}

/**
 * Walk backward from `before` until at least `minPrompts` prompts are collected,
 * the start of the file is reached, or `maxBytes` were scanned.
 * Returns entries in file order.
 */
export async function readBackward(file, before, { minPrompts = 3, maxBytes = 24 << 20, chunk = 256 << 10 } = {}) {
  const fh = await fs.open(file, 'r');
  const stats = { malformed: 0, scanned: 0 };
  try {
    let pos = before;
    let tail = Buffer.alloc(0); // bytes [pos, ...) whose first line is incomplete
    const groups = [];
    let prompts = 0;
    let size = chunk;
    while (pos > 0 && prompts < minPrompts && stats.scanned < maxBytes) {
      const n = Math.min(size, pos);
      pos -= n;
      const head = Buffer.alloc(n);
      await fh.read(head, 0, n, pos);
      stats.scanned += n;
      const buf = tail.length ? Buffer.concat([head, tail]) : head;
      let cut = 0;
      if (pos > 0) {
        const nl = buf.indexOf(NL);
        if (nl === -1) {
          tail = buf; // one giant line; keep reading
          size = Math.min(size * 2, 8 << 20);
          continue;
        }
        cut = nl + 1;
      }
      const out = [];
      parseLines(buf, cut, buf.length, pos, out, stats);
      groups.push(out);
      for (const e of out) if (e.kind === 'prompt') prompts++;
      tail = buf.subarray(0, cut);
      if (size < 2 << 20) size *= 2;
    }
    const entries = groups.reverse().flat();
    const firstPromptIdx = entries.findIndex((e) => e.kind === 'prompt');
    return {
      entries,
      firstPromptOffset: firstPromptIdx >= 0 ? entries[firstPromptIdx].offset : null,
      reachedStart: pos === 0,
      stats,
    };
  } finally {
    await fh.close();
  }
}

/**
 * Read complete new lines in [from, size). Returns the offset just after the last
 * complete line, so a half-written trailing line is re-read next time (never lost,
 * never duplicated).
 */
export async function readForward(file, from, size, maxBytes = 32 << 20) {
  const stats = { malformed: 0 };
  if (size <= from) return { entries: [], next: from, stats };
  const end = Math.min(size, from + maxBytes);
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(end - from);
    const { bytesRead } = await fh.read(buf, 0, buf.length, from);
    const lastNl = buf.lastIndexOf(NL, bytesRead - 1);
    if (lastNl === -1) {
      // A single huge or partial line. If we hit the read cap, skip past it rather than loop forever.
      return { entries: [], next: end - from >= maxBytes ? end : from, stats };
    }
    const entries = [];
    parseLines(buf, 0, lastNl, from, entries, stats);
    return { entries, next: from + lastNl + 1, stats };
  } finally {
    await fh.close();
  }
}

/**
 * Entries of the one turn whose prompt line starts exactly at `offset`: read forward in
 * growing chunks until the next prompt (or EOF, or `maxBytes`). Returns null when no prompt
 * starts there, e.g. an offset from an older copy of a rewritten file.
 */
export async function readTurnAt(file, offset, size, { chunk = 256 << 10, maxBytes = 64 << 20 } = {}) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size) return null;
  let span = chunk;
  for (;;) {
    const end = Math.min(size, offset + span);
    const { entries } = await readForward(file, offset, end, span);
    const first = entries[0];
    // A whole line starts at `offset` only if it parses there; otherwise the first entry starts later.
    if (entries.length && (first.kind !== 'prompt' || first.offset !== offset)) return null;
    const nextPrompt = entries.findIndex((e, i) => i > 0 && e.kind === 'prompt');
    if (nextPrompt > 0) return entries.slice(0, nextPrompt);
    if (end >= size || span >= maxBytes) return entries.length ? entries : null;
    span = Math.min(span * 4, maxBytes);
  }
}

/** First prompt (title fallback) and the working folders from the head of a file. */
export async function readHead(file, maxBytes = 512 << 10) {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    const out = [];
    const lastNl = buf.lastIndexOf(NL, bytesRead - 1);
    if (lastNl > 0) parseLines(buf, 0, lastNl, 0, out, { malformed: 0 });
    return {
      firstPrompt: out.find((e) => e.kind === 'prompt')?.text,
      cwd: out.find((e) => e.cwd)?.cwd,
      cwds: [...new Set(out.map((e) => e.cwd).filter(Boolean))],
      startedAt: out.find((e) => e.ts)?.ts,
    };
  } finally {
    await fh.close();
  }
}
