import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PROJECTS_DIR, LIMITS } from '../config.mjs';
import { isUuid, insideRoot } from '../security.mjs';
import { readBackward, readForward, readHead, readTurnAt } from './reader.mjs';
import { buildTurns, groupTurns, newTurn, appendToTurn, finishTurn } from './parser.mjs';

/**
 * In-memory index of Claude Code sessions found under ~/.claude/projects.
 * Strictly read-only toward those files. Emits:
 *   'session'  (summary)   — new or changed session
 *   'removed'  (id)
 */
const FOLLOW_MAX = 32 << 20;

export class SessionIndex extends EventEmitter {
  constructor() {
    super();
    /** @type {Map<string, any>} */
    this.sessions = new Map();
    this.bootAt = Date.now();
    this.pending = new Map(); // file -> timer (debounce)
    this.busy = new Map(); // file -> promise (serialize per-file work)
    this.createdByRun = new Map(); // sessionId -> runId (sessions this app started)
    this.watcher = null;
    this.rescanTimer = null;
  }

  async start() {
    await this.rescan();
    this.watch();
    // Safety net for missed fs events (network drives, sleep/resume, etc.)
    this.rescanTimer = setInterval(() => this.rescan().catch(() => {}), 30_000);
    this.rescanTimer.unref();
  }

  stop() {
    this.watcher?.close();
    clearInterval(this.rescanTimer);
  }

  watch() {
    try {
      this.watcher = fs.watch(PROJECTS_DIR, { recursive: true, persistent: false }, (_ev, filename) => {
        if (!filename || !String(filename).endsWith('.jsonl')) return;
        const parts = String(filename).split(/[\\/]/);
        if (parts.length !== 2) return; // only <project>/<session>.jsonl (skip subagent sidechains)
        const file = insideRoot(PROJECTS_DIR, path.join(parts[0], parts[1]));
        if (file) this.schedule(file);
      });
      this.watcher.on('error', () => {
        this.watcher = null; // periodic rescan keeps us correct
      });
    } catch {
      this.watcher = null;
    }
  }

  schedule(file) {
    clearTimeout(this.pending.get(file));
    this.pending.set(
      file,
      setTimeout(() => {
        this.pending.delete(file);
        this.serial(file, () => this.refreshFile(file)).catch(() => {});
      }, 250),
    );
  }

  /** Never process the same file concurrently. */
  serial(file, fn) {
    const prev = this.busy.get(file) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.busy.set(file, next.finally(() => this.busy.get(file) === next && this.busy.delete(file)));
    return next;
  }

  async rescan() {
    let projects;
    try {
      projects = await fsp.readdir(PROJECTS_DIR, { withFileTypes: true });
    } catch {
      return;
    }
    const seen = new Set();
    for (const p of projects) {
      if (!p.isDirectory()) continue;
      let files;
      try {
        files = await fsp.readdir(path.join(PROJECTS_DIR, p.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        const id = f.name.slice(0, -6);
        if (!isUuid(id)) continue;
        seen.add(id);
        const file = insideRoot(PROJECTS_DIR, path.join(p.name, f.name));
        if (file) await this.serial(file, () => this.refreshFile(file)).catch(() => {});
      }
    }
    // Not seen can also mean "created after its folder was listed" (the watcher added it meanwhile),
    // so look at the file itself before dropping a session.
    for (const [id, s] of [...this.sessions]) {
      if (seen.has(id)) continue;
      const gone = await fsp.lstat(s.file).then(() => false, (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR');
      if (gone) this.forget(id);
    }
  }

  /** A transcript is gone: drop everything kept about it. */
  forget(id) {
    this.createdByRun.delete(id);
    if (this.sessions.delete(id)) this.emit('removed', id);
  }

  async refreshFile(file) {
    const id = path.basename(file, '.jsonl');
    if (!isUuid(id)) return;
    let st;
    try {
      st = await fsp.lstat(file);
    } catch {
      this.forget(id);
      return;
    }
    if (!st.isFile()) return; // refuse symlinks / devices
    const s = this.sessions.get(id);
    if (s && !s.behind && s.size === st.size && s.mtimeMs === st.mtimeMs) return;

    if (!s || st.size < s.offset) {
      await this.loadSummary(id, file, st);
    } else {
      await this.follow(s, st);
    }
  }

  /** Build summary from the tail of the file (cheap even for huge files). */
  async loadSummary(id, file, st) {
    const back = await readBackward(file, st.size, { minPrompts: LIMITS.previewTurns, maxBytes: LIMITS.summaryScanBytes });
    const turnsRaw = rawTurns(back.entries);
    const title = pickTitle(back.entries);
    let cwd = [...back.entries].reverse().find((e) => e.cwd)?.cwd;
    const project = path.basename(path.dirname(file));
    let projectCwd = findProjectCwd(project, [cwd]);
    let firstPrompt;
    if (!title || !cwd || !projectCwd) {
      const head = await readHead(file).catch(() => ({}));
      cwd = cwd || head.cwd;
      projectCwd = projectCwd || findProjectCwd(project, head.cwds || []);
      firstPrompt = head.firstPrompt;
    }
    if (!turnsRaw.length && !firstPrompt && !title) {
      // Transcript with no conversation (e.g. aborted start). Track size so we notice when it grows.
    }
    const s = {
      id,
      file,
      project,
      cwd: cwd || null, // where Claude worked last
      projectCwd, // where the session has to be resumed from (see findProjectCwd)
      title: title?.title || null,
      titleSource: title?.source || null,
      firstPrompt: firstPrompt ? firstPrompt.slice(0, 300) : null,
      size: st.size,
      mtimeMs: st.mtimeMs,
      birthMs: st.birthtimeMs || st.ctimeMs,
      offset: st.size, // forward-follow starts here
      // Approximate: the forward-follow cursor is EOF minus any partial trailing line
      recent: turnsRaw.slice(-LIMITS.previewTurns),
      hasEarlier: !back.reachedStart || turnsRaw.length > LIMITS.previewTurns,
      malformed: back.stats.malformed,
    };
    // Align offset to the last complete line so a partially-written line is re-read.
    const probeFrom = Math.max(0, st.size - 65536);
    const probe = await readForward(file, probeFrom, st.size).catch(() => null);
    if (probe && probe.next <= st.size && (probe.next > probeFrom || probeFrom === 0)) s.offset = probe.next;
    this.sessions.set(id, s);
    this.emit('session', this.publicSummary(s));
  }

  /** Incrementally apply newly appended lines. */
  async follow(s, st) {
    // One read takes at most FOLLOW_MAX bytes. If more was appended, the rest is read on the next pass:
    // `behind` keeps refreshFile from treating the unchanged size/mtime as "nothing new".
    const behind = st.size - s.offset > FOLLOW_MAX;
    const { entries, next, stats } = await readForward(s.file, s.offset, st.size, FOLLOW_MAX);
    s.offset = next;
    s.size = st.size;
    s.mtimeMs = st.mtimeMs;
    s.behind = behind && next < st.size;
    if (s.behind) this.schedule(s.file);
    s.malformed += stats.malformed;
    let changed = false;
    for (const e of entries) {
      if (e.cwd && e.cwd !== s.cwd) {
        s.cwd = e.cwd;
        s.projectCwd = s.projectCwd || findProjectCwd(s.project, [e.cwd]);
        changed = true;
      }
      if (e.kind === 'title') {
        if (e.source === 'custom' || s.titleSource !== 'custom') {
          s.title = e.title;
          s.titleSource = e.source;
          changed = true;
        }
      } else if (e.kind === 'prompt') {
        // First seen before it had a prompt: this is the prompt its title falls back to.
        if (!s.title && !s.firstPrompt) s.firstPrompt = e.text.slice(0, 300);
        if (!s.recent.some((t) => t.id === e.uuid)) {
          s.recent.push(newTurn(e));
          if (s.recent.length > LIMITS.previewTurns) {
            s.recent.shift();
            s.hasEarlier = true;
          }
          changed = true;
        }
      } else if (s.recent.length && (e.kind === 'assistant' || e.kind === 'tool_result')) {
        changed = appendToTurn(s.recent[s.recent.length - 1], e) || changed;
      }
    }
    // mtime changed even if no displayable content: still report activity time
    this.emit('session', this.publicSummary(s));
    return changed;
  }

  publicSummary(s, { full = false } = {}) {
    const max = full ? 60_000 : LIMITS.previewChars;
    return {
      id: s.id,
      project: s.project,
      cwd: s.cwd,
      title: s.title || (s.firstPrompt ? s.firstPrompt.slice(0, 80) : null) || 'Untitled session',
      titleSource: s.titleSource || (s.firstPrompt ? 'first-prompt' : 'none'),
      lastActivity: s.mtimeMs,
      createdAt: s.birthMs,
      size: s.size,
      isNew: s.birthMs > this.bootAt - 5_000,
      createdByRun: this.createdByRun.get(s.id) || null,
      hasEarlier: s.hasEarlier,
      malformedLines: s.malformed,
      recent: s.recent.map((t) => finishTurn(t, max)),
    };
  }

  list() {
    return [...this.sessions.values()].map((s) => this.publicSummary(s)).sort((a, b) => b.lastActivity - a.lastActivity);
  }

  get(id) {
    return this.sessions.get(id) || null;
  }

  knownCwds() {
    const m = new Map();
    for (const s of this.sessions.values()) if (s.cwd) m.set(s.cwd, Math.max(m.get(s.cwd) || 0, s.mtimeMs));
    return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([cwd]) => cwd);
  }

  /** The whole turn whose prompt starts at byte `offset` (e.g. to slice it without the preview's cut). */
  async turnAt(id, offset) {
    const s = this.sessions.get(id);
    if (!s) return null;
    const st = await fsp.lstat(s.file);
    const entries = await readTurnAt(s.file, offset, st.size, { maxBytes: LIMITS.pageScanBytes });
    return entries ? buildTurns(entries)[0] || null : null;
  }

  /** Paginated history: turns that start before `before` (byte offset). */
  async page(id, before, limit) {
    const s = this.sessions.get(id);
    if (!s) return null;
    const st = await fsp.lstat(s.file);
    const end = before == null ? st.size : Math.min(before, st.size);
    const back = await readBackward(s.file, end, { minPrompts: limit, maxBytes: LIMITS.pageScanBytes });
    const turns = buildTurns(back.entries);
    const slice = turns.slice(-limit);
    const first = slice[0];
    return {
      turns: slice,
      nextBefore: first ? first.offset : null,
      // Only when an earlier prompt exists (or wasn't scanned yet); header lines before
      // the first prompt used to leave a "Load earlier turns" button that loaded nothing.
      hasMore: !!first && first.offset > 0 && (turns.length > slice.length || !back.reachedStart),
    };
  }
}

/**
 * The folder a session belongs to. Claude Code files a transcript under the folder it was started
 * in (every other character becomes "-") and `--resume` only finds it from that same folder, while
 * the cwd in the transcript follows Claude into other folders. Looks for a folder, or a parent of
 * one, whose name under ~/.claude/projects is `project`.
 */
export function findProjectCwd(project, cwds) {
  const want = project.toLowerCase();
  for (const cwd of cwds) {
    if (!cwd) continue;
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      const name = dir.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
      // Very long names are cut at 200 characters and get a hash appended.
      if (name === want || (name.length > 200 && want.startsWith(name.slice(0, 200)))) return dir;
      if (path.dirname(dir) === dir) break;
    }
  }
  return null;
}

/** Summary turns take only content (no meta/title entries), as `follow` does for live updates. */
const rawTurns = (entries) => groupTurns(entries, (e) => e.kind === 'assistant' || e.kind === 'tool_result');

function pickTitle(entries) {
  let best = null;
  for (const e of entries) {
    if (e.kind !== 'title') continue;
    if (!best || e.source === 'custom' || best.source !== 'custom') best = e;
  }
  return best;
}
