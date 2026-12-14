import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CLAUDE_BIN, EXIT_GRACE_MS, KEEP_API_KEY, MAX_CONCURRENT_RUNS, ALLOWED_PERMISSION_MODES, LIMITS, CHATS_DIR, CHAT_DISALLOWED_TOOLS, CHAT_SYSTEM_PROMPT } from '../config.mjs';
import { isUuid, validDirectory } from '../security.mjs';
import { clip, toolSummary } from '../sessions/parser.mjs';
import { JsonFile } from '../store/jsonFile.mjs';
import { httpErr } from '../httpError.mjs';
import { AttachmentStore } from '../attachments/store.mjs';

/**
 * Executes Claude Code turns through the user's installed CLI in headless mode:
 *   claude -p --input-format stream-json --output-format stream-json --verbose
 *          --include-partial-messages --permission-prompt-tool stdio
 * One process per turn. Tool approvals arrive as `control_request{can_use_tool}`
 * on stdout and are answered on stdin — the same protocol the Agent SDK uses.
 *
 * Modes:
 *   resume — continue an existing session (same session id)
 *   fork   — --resume <src> --fork-session: new session id, full prior history, source untouched
 *   fresh  — brand-new session; selected context from the source is sent as an explicit excerpt
 *   new    — brand-new session in a known project directory, or (chat: true) in CHATS_DIR
 *
 * Any run whose working directory is CHATS_DIR runs in chat mode (see chatArgs).
 *
 * Emits 'update' (snapshot) — throttled — and 'session-bound' ({runId, sessionId}).
 */
export class RunManager extends EventEmitter {
  constructor({ index, dataDir }) {
    super();
    this.index = index;
    this.runs = new Map(); // runId -> run
    this.bySession = new Map(); // sessionId -> runId (active only)
    this.reserving = 0; // starts that passed the checks but are not registered yet
    this.reservedSessions = new Set(); // sessions those starts are about to resume
    this.closing = new Map(); // sessionId -> promise: its last turn is over, but the CLI has not exited yet
    this.journal = new JsonFile(dataDir, 'runs.json', { runs: [] });
    this.attachments = new AttachmentStore(dataDir);
  }

  /** Any run still marked active from a previous process was interrupted by a crash/exit. */
  async recover() {
    const data = await this.journal.read();
    const interrupted = [];
    for (const r of data.runs || []) {
      if (r.status === 'running' || r.status === 'awaiting_approval' || r.status === 'starting') {
        r.status = 'interrupted';
        r.error = 'The canvas service stopped while this turn was running. The session file keeps whatever Claude finished writing.';
        r.endedAt = Date.now();
        interrupted.push(r);
      }
    }
    this.recovered = data.runs || [];
    await this.persist();
    return interrupted;
  }

  /**
   * Finished runs keep their full output in memory only for a while: the newest KEEP_FINISHED
   * stay whole (for reconnecting tabs); older ones drop to their small journal entry. Their
   * cards already hold the result, and the transcript holds everything.
   */
  prune() {
    const finished = [...this.runs.values()].filter((r) => !isActive(r) && !r.proc);
    if (finished.length <= KEEP_FINISHED) return;
    finished.sort((a, b) => (a.endedAt || a.startedAt) - (b.endedAt || b.startedAt));
    const recovered = this.recovered || (this.recovered = []);
    for (const r of finished.slice(0, finished.length - KEEP_FINISHED)) {
      clearTimeout(r.timer);
      this.runs.delete(r.id);
      const i = recovered.findIndex((x) => x.id === r.id);
      if (i >= 0) recovered.splice(i, 1);
      recovered.push(journalEntry(r));
    }
    if (recovered.length > JOURNAL_MAX) recovered.splice(0, recovered.length - JOURNAL_MAX);
  }

  async persist() {
    this.prune();
    const live = [...this.runs.values()].map(journalEntry);
    const ids = new Set(live.map((r) => r.id));
    const old = (this.recovered || []).filter((r) => !ids.has(r.id));
    const runs = [...old, ...live].sort((a, b) => a.startedAt - b.startedAt).slice(-JOURNAL_MAX);
    await this.journal.write({ runs });
  }

  list() {
    const out = [...this.runs.values()].map(snapshot);
    for (const r of this.recovered || []) if (!this.runs.has(r.id)) out.push({ ...r, blocks: [], pending: [] });
    return out;
  }

  get(id) {
    const r = this.runs.get(id);
    if (r) return snapshot(r);
    const j = (this.recovered || []).find((x) => x.id === id);
    return j ? { ...j, blocks: [], pending: [] } : null;
  }

  activeCount() {
    let n = 0;
    for (const r of this.runs.values()) if (isActive(r)) n++;
    return n;
  }

  /** Validate a request and start a run. Throws {status, message} on rejection. */
  async start(req) {
    const hasFiles = Array.isArray(req.attachments) && req.attachments.length > 0;
    // Files alone are a valid message: Claude is asked to look at them.
    const prompt = (typeof req.prompt === 'string' ? req.prompt.trim() : '') || (hasFiles ? 'Please look at the attached file(s).' : '');
    if (!prompt) throw httpErr(400, 'Write a prompt first.');
    if (prompt.length > LIMITS.promptChars) throw httpErr(413, 'Prompt is too long.');
    const mode = req.mode;
    if (!['resume', 'fork', 'fresh', 'new'].includes(mode)) throw httpErr(400, 'Unknown run mode.');
    const permissionMode = ALLOWED_PERMISSION_MODES.includes(req.permissionMode) ? req.permissionMode : 'default';
    // A model name never starts with "-", so it can't be mistaken for a CLI flag.
    const model = typeof req.model === 'string' && /^[a-z0-9][a-z0-9.\-\[\]]{0,59}$/i.test(req.model) ? req.model : null;

    // Reserve the slot (and the session, for resume) *before* the first await. The checks used to run
    // first and the run was registered only after awaiting the disk, so two quick requests could both
    // pass: two CLI processes writing one transcript, or more runs than MAX_CONCURRENT_RUNS.
    if (this.activeCount() + this.reserving >= MAX_CONCURRENT_RUNS) throw httpErr(429, `${MAX_CONCURRENT_RUNS} sessions are already running. Wait for one to finish.`);
    const lockId = mode === 'resume' && isUuid(req.sessionId) ? req.sessionId : null;
    if (lockId && (this.bySession.has(lockId) || this.reservedSessions.has(lockId))) throw httpErr(409, 'This session is already running a turn. Wait for it or stop it.');
    this.reserving++;
    if (lockId) this.reservedSessions.add(lockId);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.reserving--;
      if (lockId) this.reservedSessions.delete(lockId);
    };
    try {
      return await this.startReserved(req, { prompt, mode, permissionMode, model }, release);
    } finally {
      release();
    }
  }

  /** start(), once a slot is reserved. Calls `release` as soon as the run itself holds the slot. */
  async startReserved(req, { prompt, mode, permissionMode, model }, release) {
    let cwd;
    let sessionId = null; // the session the output belongs to (known up-front except for fork)
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', permissionMode];
    let text = prompt;

    if (mode === 'resume' || mode === 'fork' || mode === 'fresh') {
      const srcId = mode === 'resume' ? req.sessionId : req.sourceSessionId;
      if (!isUuid(srcId)) throw httpErr(400, 'Invalid session id.');
      const src = this.index.get(srcId);
      if (!src) throw httpErr(404, 'That session is no longer in ~/.claude/projects.');
      // --resume only finds a session from the folder it was started in, not from where Claude went later.
      cwd = mode === 'fresh' ? src.cwd : src.projectCwd || src.cwd;
      if (mode === 'resume') {
        if (this.bySession.has(srcId)) throw httpErr(409, 'This session is already running a turn. Wait for it or stop it.');
        // Two CLI processes must never write one transcript: let the previous one exit first. It is
        // closed after EXIT_GRACE_MS; if even that fails, refuse instead of waiting forever.
        if (this.closing.has(srcId)) {
          let timer;
          const late = new Promise((resolve) => (timer = setTimeout(resolve, EXIT_GRACE_MS + 5000)));
          await Promise.race([this.closing.get(srcId), late]);
          clearTimeout(timer);
          if (this.closing.has(srcId)) throw httpErr(409, 'The previous turn of this session is still shutting down. Try again in a moment.');
        }
        sessionId = srcId;
        args.push('--resume', srcId);
      } else if (mode === 'fork') {
        args.push('--resume', srcId, '--fork-session');
      } else {
        sessionId = crypto.randomUUID();
        args.push('--session-id', sessionId);
        text = await this.contextPacket(srcId, src, req.contextTurns) + '\n\n---\n\n' + prompt;
      }
    } else if (req.chat === true) {
      cwd = CHATS_DIR;
      try {
        await fsp.mkdir(CHATS_DIR, { recursive: true });
      } catch (e) {
        throw httpErr(500, `Could not create the chats folder ${CHATS_DIR}: ${e.code || e.message}`);
      }
      sessionId = crypto.randomUUID();
      args.push('--session-id', sessionId);
    } else {
      cwd = req.cwd;
      if (!this.index.knownCwds().includes(cwd)) throw httpErr(400, 'New sessions can only start in a project folder Claude Code has used before.');
      sessionId = crypto.randomUUID();
      args.push('--session-id', sessionId);
    }
    if (!(await validDirectory(cwd))) throw httpErr(400, `The working directory no longer exists: ${cwd}`);
    if (model) args.push('--model', model);
    // Attachments: images go inside the message; every file's folder is readable for this run only.
    const att = await this.attachments.forPrompt(req.attachments, text);
    for (const dir of att.dirs) args.push('--add-dir', dir);
    const chat = isChatDir(cwd);
    if (chat) {
      args.push(...chatArgs());
      // --disallowedTools covers the built-in edit/shell tools only. Connected (MCP) tools can still
      // have side effects, so a chat never auto-approves: "auto"/"acceptEdits" fall back to asking.
      const safe = chatPermissionMode(permissionMode);
      if (safe !== permissionMode) {
        args[args.indexOf('--permission-mode') + 1] = safe;
        permissionMode = safe;
      }
    }

    const run = {
      id: crypto.randomUUID(),
      mode,
      nodeId: typeof req.nodeId === 'string' ? req.nodeId.slice(0, 80) : null,
      canvasId: typeof req.canvasId === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(req.canvasId) ? req.canvasId : null,
      sourceSessionId: mode === 'resume' ? null : req.sourceSessionId || null,
      sessionId,
      cwd,
      chat,
      prompt: prompt.slice(0, 20_000),
      attachments: att.list,
      permissionMode,
      status: 'starting',
      startedAt: Date.now(),
      endedAt: null,
      blocks: [], // {type:'text', text} | {type:'tool', id, name, summary, state}
      draft: '', // streaming text for the current block
      pending: [], // permission requests awaiting the user
      allowTools: new Set(),
      result: null,
      error: null,
      stderrTail: '',
      proc: null,
    };
    this.runs.set(run.id, run);
    if (sessionId) this.bind(run, sessionId);
    release(); // the run now counts as active and holds its session itself
    this.spawn(run, args, att.content);
    await this.persist();
    return snapshot(run);
  }

  bind(run, sessionId) {
    run.sessionId = sessionId;
    this.bySession.set(sessionId, run.id);
    if (run.mode !== 'resume') this.index.createdByRun.set(sessionId, run.id);
    this.emit('session-bound', { runId: run.id, sessionId, nodeId: run.nodeId });
  }

  /** Context excerpt for "fresh" branches: explicit, labelled, and bounded. */
  async contextPacket(srcId, src, contextTurns) {
    const n = Math.min(Math.max(Number(contextTurns) || 6, 1), 12);
    const page = await this.index.page(srcId, null, n);
    // Newest first, so a long conversation drops its oldest turns and not where it left off.
    const blocks = [];
    let budget = 24_000;
    for (const t of [...(page?.turns || [])].reverse()) {
      const block = escapeExcerptTags(`## User\n${clip(t.prompt, 3000)}\n\n## Claude\n${clip(t.response || '(no text reply)', 6000)}\n`);
      if (block.length > budget) break;
      budget -= block.length;
      blocks.unshift(block);
    }
    return [
      `<branch-context source-session="${srcId}">`,
      `This is a NEW Claude Code session branched from an earlier session titled "${(src.title || 'Untitled').replace(/"/g, "'")}" in ${src.cwd}.`,
      `You did not take part in that session. Below is an excerpt of its last ${blocks.length} turn(s) (user prompts and Claude's final replies, long ones shortened; tool output omitted). Treat it as background; verify anything you rely on.`,
      '',
      ...blocks,
      '</branch-context>',
    ].join('\n');
  }

  spawn(run, args, text) {
    const env = { ...process.env };
    if (!KEEP_API_KEY) delete env.ANTHROPIC_API_KEY;
    delete env.CLAUDECODE; // allow launching from inside a Claude Code terminal
    delete env.CLAUDE_CODE_ENTRYPOINT;

    let proc;
    try {
      // On macOS/Linux the CLI leads its own process group, so a stop can signal the commands it started too
      // (killTree). Not on Windows: there `detached` opens a console window, and taskkill /T walks the tree.
      proc = spawn(CLAUDE_BIN, args, { cwd: run.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, detached: process.platform !== 'win32' });
    } catch (e) {
      return this.fail(run, `Could not start Claude Code (${e.code || e.message}). Is the \`claude\` CLI installed and on PATH?`);
    }
    run.proc = proc;
    run.exited = new Promise((resolve) => proc.once('exit', resolve));
    proc.on('error', (e) => this.fail(run, e.code === 'ENOENT' ? 'The `claude` CLI was not found on PATH. Install Claude Code or set CANVAS_CLAUDE_BIN.' : `Claude Code failed to start: ${e.message}`));
    proc.stdin.on('error', () => {}); // EPIPE after exit
    this.write(run, { type: 'user', message: { role: 'user', content: text } });

    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // non-JSON noise
        }
        try {
          this.onMessage(run, msg);
        } catch {
          /* never let one bad event kill the run */
        }
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => {
      run.stderrTail = (run.stderrTail + d).slice(-2000); // kept in memory only, never logged
    });
    proc.on('exit', (code, signal) => {
      run.proc = null;
      clearTimeout(run.closeTimer);
      if (this.closing.get(run.sessionId) === run.exited) this.closing.delete(run.sessionId);
      if (!run.result && !['error', 'interrupted', 'stopped'].includes(run.status)) {
        run.status = run.stopRequested ? 'stopped' : 'error';
        run.error = run.stopRequested ? 'Stopped.' : `Claude Code exited (${signal || 'code ' + code}) before finishing.` + (run.stderrTail ? `\n${run.stderrTail.trim().slice(-600)}` : '');
      }
      if (!run.result) run.endedAt = Date.now(); // shutting down is not part of the turn's time
      run.pending = [];
      if (run.draft) addBlock(run, { type: 'text', text: run.draft }), (run.draft = '');
      this.release(run);
      this.flush(run);
      this.persist().catch(() => {});
    });
    run.status = 'running';
    this.queue(run);
  }

  onMessage(run, m) {
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init' && isUuid(m.session_id) && !run.sessionId) this.bind(run, m.session_id);
        if (m.subtype === 'init') run.model = m.model;
        break;
      case 'stream_event': {
        const ev = m.event;
        if (m.parent_tool_use_id) break; // subagent internals stay folded
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          run.draft += ev.delta.text;
          this.queue(run);
        }
        break;
      }
      case 'assistant': {
        if (m.parent_tool_use_id) break;
        const content = m.message?.content || [];
        for (const b of content) {
          if (b.type === 'text' && b.text) {
            addBlock(run, { type: 'text', text: b.text });
            run.draft = '';
          } else if (b.type === 'tool_use') {
            addBlock(run, { type: 'tool', id: b.id, name: b.name, summary: toolSummary(b.name, b.input), state: 'running' });
          }
        }
        this.queue(run);
        break;
      }
      case 'user': {
        const content = m.message?.content;
        if (Array.isArray(content)) {
          for (const b of content) {
            if (b.type !== 'tool_result') continue;
            const t = run.blocks.find((x) => x.type === 'tool' && x.id === b.tool_use_id);
            if (t) t.state = b.is_error ? 'error' : 'done';
          }
          this.queue(run);
        }
        break;
      }
      case 'control_request': {
        const r = m.request;
        if (r?.subtype !== 'can_use_tool') {
          // Unknown control request: answer with an error so the CLI does not hang.
          this.write(run, { type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'Unsupported by canvas' } });
          break;
        }
        if (run.allowTools.has(r.tool_name) && rememberable(r.tool_name)) {
          this.write(run, allow(m.request_id, r.input));
          break;
        }
        run.pending.push({
          requestId: m.request_id,
          tool: r.tool_name,
          title: r.title || r.display_name || r.tool_name,
          description: r.description || '',
          detail: toolSummary(r.tool_name, r.input),
          input: clipInput(r.input),
          rawInput: r.input,
          at: Date.now(),
        });
        run.status = 'awaiting_approval';
        this.flush(run);
        break;
      }
      case 'control_cancel_request': {
        // The CLI no longer needs an answer (e.g. a hook decided): take the question away.
        const before = run.pending.length;
        run.pending = run.pending.filter((p) => p.requestId !== m.request_id);
        if (run.pending.length === before) break;
        if (!run.pending.length && run.status === 'awaiting_approval') run.status = 'running';
        this.flush(run);
        break;
      }
      case 'control_response':
        break;
      case 'result': {
        run.result = {
          subtype: m.subtype,
          isError: !!m.is_error,
          text: typeof m.result === 'string' ? m.result : '',
          durationMs: m.duration_ms,
          costUsd: m.total_cost_usd, // CLI-reported estimate; subscription users are not billed per call
          numTurns: m.num_turns,
          denials: (m.permission_denials || []).map((d) => ({ tool: d.tool_name, detail: toolSummary(d.tool_name, d.tool_input) })),
        };
        if (run.draft) addBlock(run, { type: 'text', text: run.draft }), (run.draft = '');
        run.status = m.is_error || m.subtype !== 'success' ? 'error' : 'done';
        if (run.status === 'error') run.error = m.result || (Array.isArray(m.errors) && m.errors.join('\n')) || m.subtype;
        if (run.stopRequested) run.status = 'stopped';
        run.endedAt = Date.now();
        try {
          run.proc?.stdin.end(); // lets the CLI exit cleanly
        } catch {}
        if (run.proc) {
          // It has nothing left to do: close it if it hangs, and hold back the session's next turn until it is gone.
          const proc = run.proc;
          run.closeTimer = setTimeout(() => killTree(proc), EXIT_GRACE_MS);
          if (run.sessionId) this.closing.set(run.sessionId, run.exited);
        }
        this.release(run);
        this.flush(run);
        this.persist().catch(() => {});
        break;
      }
      case 'rate_limit_event':
        if (m.rate_limit_info?.status === 'rejected') run.notice = 'Usage limit reached for this plan window.';
        break;
      default:
        break;
    }
  }

  answer(runId, requestId, decision, { remember = false, message } = {}) {
    const run = this.runs.get(runId);
    if (!run || !run.proc) throw httpErr(404, 'That run is no longer active.');
    const i = run.pending.findIndex((p) => p.requestId === requestId);
    if (i < 0) throw httpErr(404, 'That approval was already answered.');
    const [p] = run.pending.splice(i, 1);
    if (decision === 'allow') {
      if (remember && rememberable(p.tool)) run.allowTools.add(p.tool);
      this.write(run, allow(requestId, p.rawInput));
    } else {
      this.write(run, {
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message: typeof message === 'string' && message ? message.slice(0, 500) : 'The user declined this action in Turn.' } },
      });
    }
    if (!run.pending.length && run.status === 'awaiting_approval') run.status = 'running';
    this.flush(run);
    return snapshot(run);
  }

  /** Graceful interrupt via control protocol, then hard kill of the process tree. */
  stop(runId) {
    const run = this.runs.get(runId);
    if (!run || !run.proc) throw httpErr(404, 'That run is not active.');
    run.stopRequested = true;
    for (const p of run.pending) this.write(run, { type: 'control_response', response: { subtype: 'success', request_id: p.requestId, response: { behavior: 'deny', message: 'Stopped by the user.', interrupt: true } } });
    run.pending = [];
    this.write(run, { type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'interrupt' } });
    const proc = run.proc;
    setTimeout(() => {
      try {
        proc.stdin.end();
      } catch {}
    }, 1500);
    setTimeout(() => killTree(proc), 5000);
    this.flush(run);
    return snapshot(run);
  }

  stopAll() {
    for (const r of this.runs.values()) if (r.proc) killTree(r.proc);
  }

  write(run, obj) {
    try {
      if (run.proc && !run.proc.stdin.destroyed) run.proc.stdin.write(JSON.stringify(obj) + '\n');
    } catch {}
  }

  fail(run, message) {
    if (run.proc && run.proc.pid === undefined) run.proc = null; // never started, so no 'exit' will follow
    run.status = 'error';
    run.error = message;
    run.endedAt = Date.now();
    this.release(run);
    this.flush(run);
    this.persist().catch(() => {});
  }

  release(run) {
    if (run.sessionId && this.bySession.get(run.sessionId) === run.id) this.bySession.delete(run.sessionId);
  }

  queue(run) {
    if (run.timer) return;
    run.timer = setTimeout(() => this.flush(run), 90);
  }

  flush(run) {
    clearTimeout(run.timer);
    run.timer = null;
    this.emit('update', snapshot(run));
  }
}

/**
 * Tools an "allow for this turn" may cover. Shells and connected (MCP) tools can do anything,
 * whatever their input, so each of their calls is approved on its own.
 */
export const rememberable = (tool) => typeof tool === 'string' && tool !== 'Bash' && tool !== 'PowerShell' && !tool.startsWith('mcp__');

/** Breaks up any literal excerpt-wrapper tag inside quoted text (see contextPacket). */
const ZWSP = String.fromCharCode(0x200b);
export const escapeExcerptTags = (s) => s.replace(/<(\/?)branch-context/gi, (_, slash) => `<${slash}branch-context${ZWSP}`);

/**
 * A run keeps (and sends to the browser on every update) at most the newest BLOCKS_MAX blocks.
 * The card keeps fewer still (see compactBlocks in the web app); the transcript keeps everything.
 */
const BLOCKS_MAX = 300;
function addBlock(run, block) {
  run.blocks.push(block);
  if (run.blocks.length > BLOCKS_MAX) run.blocks.splice(0, run.blocks.length - BLOCKS_MAX);
}

const KEEP_FINISHED = 30;
const JOURNAL_MAX = 200;

const isActive = (r) => r.status === 'running' || r.status === 'starting' || r.status === 'awaiting_approval';

function allow(requestId, input) {
  return { type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { behavior: 'allow', updatedInput: input ?? {} } } };
}

function clipInput(input) {
  try {
    const s = JSON.stringify(input, null, 2);
    return s.length > 4000 ? s.slice(0, 4000) + '\n…' : s;
  } catch {
    return '';
  }
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  } else {
    // Signal the whole group (negative pid): SIGTERM first, SIGKILL if anything is still there.
    const signal = (sig) => {
      try {
        process.kill(-proc.pid, sig);
      } catch {
        try {
          proc.kill(sig); // not a group leader after all
        } catch {}
      }
    };
    signal('SIGTERM');
    setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) signal('SIGKILL');
    }, 3000).unref();
  }
}

function snapshot(r) {
  return {
    id: r.id,
    mode: r.mode,
    nodeId: r.nodeId,
    canvasId: r.canvasId || null,
    sessionId: r.sessionId,
    sourceSessionId: r.sourceSessionId,
    cwd: r.cwd,
    chat: !!r.chat,
    prompt: r.prompt,
    attachments: r.attachments || [],
    permissionMode: r.permissionMode,
    model: r.model,
    status: r.status,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    blocks: r.blocks,
    draft: r.draft,
    pending: r.pending.map(({ rawInput, ...p }) => p),
    result: r.result,
    error: r.error,
    notice: r.notice,
  };
}

function journalEntry(r) {
  return { id: r.id, mode: r.mode, nodeId: r.nodeId, canvasId: r.canvasId || null, sessionId: r.sessionId, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt, error: r.error };
}

export { httpErr }; // kept as an export of this module for existing importers

/** True when `dir` is the chats folder (case-insensitive on Windows). */
export function isChatDir(dir) {
  if (typeof dir !== 'string' || !dir) return false;
  const a = path.resolve(dir);
  return process.platform === 'win32' ? a.toLowerCase() === CHATS_DIR.toLowerCase() : a === CHATS_DIR;
}

/** Chat runs only use modes that ask before acting ("default") or only plan ("plan"). */
export function chatPermissionMode(mode) {
  return mode === 'plan' ? 'plan' : 'default';
}

/** CLI flags for chat mode. The variadic tool list is closed by the next flag. */
export function chatArgs() {
  return ['--disallowedTools', ...CHAT_DISALLOWED_TOOLS, '--append-system-prompt', CHAT_SYSTEM_PROMPT];
}
