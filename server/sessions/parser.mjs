/**
 * Turns raw Claude Code JSONL records into a small, normalized vocabulary:
 *   prompt     — a real human prompt (starts a turn)
 *   assistant  — assistant text / tool use belonging to the current turn
 *   tool_result— a result for a tool call (only status is kept)
 *   title      — ai-title / custom-title / summary
 *   meta       — carries cwd / git branch / version
 * The transcript format is internal to Claude Code and may change; everything
 * here is defensive and unknown records are ignored rather than failing.
 */

// Records that are large and never needed for display. Checked on raw bytes so we skip JSON.parse.
const SKIP_PREFIXES = [
  '{"type":"api-request',
  '{"type":"data-flow',
  '{"type":"file-history',
  '{"type":"queue-operation',
  '{"type":"atis',
  '{"type":"session-owner',
  '{"type":"tools-used',
  '{"type":"last-prompt',
].map((s) => Buffer.from(s));

export function shouldSkip(buf, start) {
  outer: for (const p of SKIP_PREFIXES) {
    if (start + p.length > buf.length) continue;
    for (let i = 0; i < p.length; i++) if (buf[start + i] !== p[i]) continue outer;
    return true;
  }
  return false;
}

const STRIP_RE =
  /<(system-reminder|ide_opened_file|ide_selection|ide_diagnostics|local-command-caveat|local-command-stdout|local-command-stderr|command-message|user-prompt-submit-hook)>[\s\S]*?<\/\1>/g;

function cleanUserText(t) {
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(t);
  if (name) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t);
    return `${name[1].trim()}${args && args[1].trim() ? ' ' + args[1].trim() : ''}`;
  }
  return t.replace(STRIP_RE, '').replace(/<\/?pasted_content[^>]*>/g, '').trim();
}

/** The first `n` characters, without leaving half an emoji (a lone surrogate) at the cut. */
export const clip = (s, n) => (s.length > n ? s.slice(0, n).replace(/[\ud800-\udbff]$/, '') : s);

function trunc(s, n) {
  if (typeof s !== 'string') return '';
  return s.length > n ? clip(s, n) + '…' : s;
}

export function toolSummary(name, input) {
  if (!input || typeof input !== 'object') return '';
  const v =
    input.command ?? input.description ?? input.file_path ?? input.path ?? input.pattern ?? input.url ??
    input.query ?? input.prompt ?? input.skill ?? '';
  return trunc(String(v).replace(/\s+/g, ' '), 160);
}

/** @returns {null | object} normalized entry */
export function classify(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const base = { cwd: typeof rec.cwd === 'string' ? rec.cwd : undefined, ts: rec.timestamp };

  switch (rec.type) {
    case 'ai-title':
      return rec.aiTitle ? { kind: 'title', source: 'ai', title: String(rec.aiTitle) } : null;
    case 'custom-title':
      return rec.customTitle ? { kind: 'title', source: 'custom', title: String(rec.customTitle) } : null;
    case 'summary':
      return rec.summary ? { kind: 'title', source: 'summary', title: String(rec.summary) } : null;
    case 'user': {
      if (rec.isSidechain || rec.isMeta || rec.isCompactSummary || rec.isVisibleInTranscriptOnly) return { kind: 'meta', ...base };
      if (rec.origin && rec.origin.kind && rec.origin.kind !== 'human') return { kind: 'meta', ...base };
      const c = rec.message?.content;
      if (typeof c === 'string') {
        const text = cleanUserText(c);
        return text ? { kind: 'prompt', uuid: rec.uuid, text, ...base } : { kind: 'meta', ...base };
      }
      if (Array.isArray(c)) {
        const results = c.filter((b) => b?.type === 'tool_result');
        if (results.length) {
          return { kind: 'tool_result', uuid: rec.uuid, results: results.map((r) => ({ id: r.tool_use_id, isError: !!r.is_error })), ...base };
        }
        const text = cleanUserText(
          c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n'),
        );
        const images = c.filter((b) => b?.type === 'image').length;
        if (!text && !images) return { kind: 'meta', ...base };
        return { kind: 'prompt', uuid: rec.uuid, text: text || `[${images} image${images > 1 ? 's' : ''}]`, ...base };
      }
      return { kind: 'meta', ...base };
    }
    case 'assistant': {
      if (rec.isSidechain) return null;
      const c = rec.message?.content;
      if (!Array.isArray(c)) return null;
      const text = c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n');
      const tools = c
        .filter((b) => b?.type === 'tool_use')
        .map((b) => ({ id: b.id, name: String(b.name || 'tool'), summary: toolSummary(b.name, b.input) }));
      if (!text && !tools.length) return null;
      return { kind: 'assistant', uuid: rec.uuid, msgId: rec.message?.id, text, tools, model: rec.message?.model, isError: !!rec.isApiErrorMessage, ...base };
    }
    default:
      return base.cwd ? { kind: 'meta', ...base } : null;
  }
}

/**
 * Group ordered entries into raw (unfinished) turns. Entries before the first prompt are dropped.
 * `include` picks which entries join a turn: summaries only need content (see SessionIndex).
 */
export function groupTurns(entries, include = () => true) {
  const turns = [];
  let cur = null;
  for (const e of entries) {
    if (e.kind === 'prompt') {
      cur = newTurn(e);
      turns.push(cur);
    } else if (cur && include(e)) {
      appendToTurn(cur, e);
    }
  }
  return turns;
}

/** Turns, finished for display. */
export function buildTurns(entries) {
  return groupTurns(entries).map((t) => finishTurn(t)); // (not .map(finishTurn): the index would become maxChars)
}

// A turn keeps only what finishTurn shows, as rolling windows of its *latest* activity: a long
// agentic turn (kept open in a live session summary) never grows without bound, and the newest
// steps are the ones shown.
const LOG_MAX = 400;
const TOOLS_MAX = 200;
const SEEN_MAX = 5_000;

export function newTurn(e) {
  return { id: e.uuid, offset: e.offset, prompt: e.text, startedAt: e.ts, lastAt: e.ts, lastText: '', tools: [], toolTotal: 0, log: [], lastKind: null, seen: new Set([e.uuid]), toolErrors: 0, model: undefined };
}

const pushCapped = (arr, item, max) => {
  arr.push(item);
  if (arr.length > max) arr.shift();
};

export function appendToTurn(t, e) {
  if (e.uuid && t.seen.has(e.uuid)) return false; // de-duplicate
  if (e.uuid) {
    t.seen.add(e.uuid);
    if (t.seen.size > SEEN_MAX) t.seen.delete(t.seen.values().next().value); // oldest first
  }
  if (e.ts) t.lastAt = e.ts;
  if (e.kind === 'assistant') {
    if (e.text) {
      t.lastText = e.text;
      pushCapped(t.log, { type: 'text', text: e.text }, LOG_MAX);
    }
    // What Claude did last decides whether its latest text is the answer or just narration
    // before a tool call ("Let me check…").
    if (e.tools.length) t.lastKind = 'tool';
    else if (e.text) t.lastKind = 'text';
    for (const tool of e.tools) {
      t.toolTotal++;
      pushCapped(t.tools, tool, TOOLS_MAX);
      pushCapped(t.log, { type: 'tool', name: tool.name, summary: tool.summary }, LOG_MAX);
    }
    if (e.model) t.model = e.model;
  } else if (e.kind === 'tool_result') {
    for (const r of e.results) if (r.isError) t.toolErrors++;
  }
  return true;
}

/** Serializable view of a turn. */
export function finishTurn(t, maxChars = 60_000) {
  // The reply is Claude's last text message, but only when nothing came after it. Text
  // followed by a tool call ("Let me check…") is narration: it goes into the working steps,
  // and a turn that is still mid-task has no reply yet (working: true).
  const endsWithText = t.lastKind === 'text' && !!t.lastText;
  const response = endsWithText ? t.lastText : '';
  // The log is a window of the latest entries, so when the turn ends with text, that text is its last entry.
  const lastText = endsWithText && t.log.length && t.log[t.log.length - 1].type === 'text' ? t.log.length - 1 : -1;
  const steps = t.log
    .filter((_, i) => i !== lastText)
    .slice(-60)
    .map((b) => (b.type === 'text' ? { type: 'text', text: trunc(b.text, 1500) } : b));
  return {
    id: t.id,
    offset: t.offset,
    prompt: trunc(t.prompt, 20_000),
    response: trunc(response, maxChars),
    working: t.lastKind === 'tool',
    truncated: response.length > maxChars,
    steps,
    tools: t.tools.slice(-40).map((x) => ({ name: x.name, summary: x.summary })),
    toolCount: t.toolTotal, // every tool call, not just the ones kept in the window
    toolErrors: t.toolErrors,
    startedAt: t.startedAt,
    lastAt: t.lastAt,
    model: t.model,
  };
}
