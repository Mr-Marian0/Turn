import { api, ApiError, connectEvents, whenAuthLost } from './api';
import { emptyWorkspace, getState, onWorkspaceChange, patchNode, patchUi, putEdge, putNode, setState, toast, uid, updateWs } from './store';
import { clearDraft, restoreDraft } from './drafts';
import { findTurn, needsAnswer, turnBlocks } from './backfill';
import { SIZES, boundsOf, findFreeSpot, nodeRect, overlaps, screenToWorld, viewportFor, clampZoom } from './geometry';
import type { Attachment, CanvasEdge, CanvasMeta, CanvasNode, DraftData, PermissionMode, RunSnapshot, SessionSummary, Turn, TurnData, Viewport, Workspace } from './types';

/** Unsaved edits are journaled per canvas, so a crash on one canvas never leaks into another. */
const journalKey = (canvasId: string) => `claude-canvas:journal:v2:${canvasId}`;
const OLD_JOURNAL_KEY = 'claude-canvas:journal:v1';
const ACTIVE = new Set(['starting', 'running', 'awaiting_approval']);
export const isActive = (s?: string) => !!s && ACTIVE.has(s);

/** Canvas element size, kept up to date by <Canvas>. */
export const screen = { w: window.innerWidth, h: window.innerHeight };

// =====================================================================
// Boot & recovery
// =====================================================================
export async function boot() {
  whenAuthLost(() => {
    writeJournal(); // unsaved edits come back after the reload (same server revision)
    setState((s) => ({ ...s, connected: false }));
    toast('The canvas service restarted. Reload the page to reconnect; unsaved changes are kept.', {
      tone: 'error',
      sticky: true,
      action: { label: 'Reload', run: () => location.reload() },
    });
  });
  try {
    const [list, sesRes, runRes] = await Promise.all([api.canvases(), api.sessions(), api.runs()]);
    const canvasId = list.active;
    const wsRes = await api.workspace(canvasId);
    // Unsaved edits journaled before canvases existed belong to "Main" (the old workspace, same revision).
    const old = localStorage.getItem(OLD_JOURNAL_KEY);
    if (old) {
      if (!localStorage.getItem(journalKey('main'))) localStorage.setItem(journalKey('main'), old);
      localStorage.removeItem(OLD_JOURNAL_KEY);
    }
    let { ws, recovered } = withJournal(canvasId, wsRes);
    const revision = wsRes.revision;

    const sessions = byId(sesRes.sessions);
    const runs = byId(runRes.runs);

    ws = reconcileRuns(ws, runs);
    // First visit starts on an empty canvas: nothing is placed until the user asks for it.
    if (!ws.importedOnce) ws = { ...ws, importedOnce: true };

    setState((s) => ({ ...s, loaded: true, canvasId, canvases: list.canvases, ws, revision, sessions, runs, saveState: recovered ? 'pending' : 'saved' }));
    startPersistence();
    if (recovered) {
      scheduleSave(0);
      toast('Recovered unsaved canvas changes from your last visit.');
    }
    void backfillAnswers();
    helloSeen = document.hidden; // a tab loaded in the background connects only when shown, so it has to catch up then
    connectEvents(
      {
        hello: onHello,
        session: onSession,
        'session-removed': ({ id }) => setState((s) => ({ ...s, sessions: omit(s.sessions, id) })),
        run: onRun,
        'run-session': ({ runId, sessionId }) => bindRunSession(runId, sessionId),
      },
      (connected) => setState((s) => ({ ...s, connected })),
    );
  } catch (e: any) {
    setState((s) => ({ ...s, loadError: e?.message || 'Could not reach the local service.' }));
  }
}

/** Server copy of a canvas, plus unsaved local edits from a crash / closed tab if they were based on that revision. */
function withJournal(canvasId: string, res: { revision: number; savedAt: number; workspace: Workspace | null }) {
  let ws = normalize(res.workspace);
  let recovered = false;
  try {
    const j = JSON.parse(localStorage.getItem(journalKey(canvasId)) || 'null');
    if (j && j.baseRevision === res.revision && j.at > (res.savedAt || 0) && j.workspace) {
      ws = normalize(j.workspace);
      recovered = true;
    }
  } catch {
    /* ignore corrupt journal */
  }
  return { ws, recovered };
}

/** Accept only well-formed nodes/edges so a damaged workspace file can't break the canvas. */
function normalize(w: Workspace | null): Workspace {
  const base = emptyWorkspace();
  if (!w || typeof w !== 'object') return base;
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  const nodes: Workspace['nodes'] = {};
  for (const [id, n] of Object.entries(w.nodes || {})) {
    if (!n || typeof n !== 'object' || n.id !== id || !['session', 'turn', 'draft', 'note'].includes(n.kind)) continue;
    if (![n.x, n.y, n.w, n.h].every(num)) continue;
    if (n.kind === 'turn' && !n.turn?.ownerId) continue;
    if (n.kind === 'draft' && !n.draft) continue;
    // Cards saved before blocks were capped shrink on the next save.
    nodes[id] = n.kind === 'turn' && Array.isArray(n.turn!.blocks) ? { ...n, turn: { ...n.turn!, blocks: compactBlocks(n.turn!.blocks) } } : n;
  }
  const edges: Workspace['edges'] = {};
  for (const [id, e] of Object.entries(w.edges || {})) {
    if (e && typeof e === 'object' && e.id === id && nodes[e.from] && nodes[e.to]) edges[id] = e;
  }
  const vp = w.viewport && [w.viewport.x, w.viewport.y, w.viewport.zoom].every(num) ? w.viewport : base.viewport;
  return { ...base, ...w, viewport: vp, settings: { ...base.settings, ...(w.settings || {}) }, nodes, edges, branches: w.branches || {} };
}

/** Turn nodes that think they are running but the service has no live run → interrupted. */
function reconcileRuns(ws: Workspace, runs: Record<string, RunSnapshot>): Workspace {
  let nodes = ws.nodes;
  let branches = ws.branches;
  for (const n of Object.values(ws.nodes)) {
    if (n.kind === 'turn' && n.turn && isActive(n.turn.status)) {
      const r = n.turn.runId ? runs[n.turn.runId] : undefined;
      const turn: TurnData = r
        ? { ...n.turn, status: r.status, blocks: r.blocks.length ? compactBlocks(r.blocks) : n.turn.blocks, error: r.error, endedAt: r.endedAt, denials: r.result?.denials, sessionId: r.sessionId || n.turn.sessionId }
        : { ...n.turn, status: 'interrupted', error: 'The turn was cut off (the canvas service restarted). Whatever Claude finished is in the session transcript.' };
      nodes = { ...nodes, [n.id]: { ...n, turn } };
    }
    if (n.kind === 'session' && n.pendingRunId && !n.sessionId) {
      const r = runs[n.pendingRunId] || Object.values(runs).find((x) => x.nodeId && ws.nodes[x.nodeId]?.turn?.ownerId === n.id);
      if (r?.sessionId) {
        nodes = { ...nodes, [n.id]: { ...nodes[n.id], sessionId: r.sessionId, pendingRunId: undefined } };
        // A branch that got its session id while this canvas was closed still gets its branch line.
        if (r.mode !== 'new' && r.mode !== 'resume' && r.sourceSessionId && !branches[r.sessionId]) {
          branches = { ...branches, [r.sessionId]: { source: r.sourceSessionId, mode: r.mode, createdAt: Date.now() } };
        }
      }
    }
  }
  return nodes === ws.nodes && branches === ws.branches ? ws : { ...ws, nodes, branches };
}

/** A list from the service, keyed by id. */
function byId<T extends { id: string }>(list: T[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const x of list) out[x.id] = x;
  return out;
}

let helloSeen = false;
async function onHello(_: { bootAt: number }) {
  // Any reconnect (not just a service restart) may have missed events: the tab slept, the network
  // dropped, or the service cut a stream that fell behind. Refetch what lives in the service's memory.
  if (helloSeen) {
    try {
      const [ses, runs] = await Promise.all([api.sessions(), api.runs()]);
      const runMap = byId(runs.runs);
      // reconcileRuns updates the cards that were still running (they may have finished meanwhile).
      setState((s) => ({ ...s, sessions: byId(ses.sessions), runs: runMap, ws: reconcileRuns(s.ws, runMap) }));
      void backfillAnswers();
    } catch {
      /* next reconnect tries again; a lost token is reported by the API layer */
    }
  }
  helloSeen = true;
}

/** Fill finished cards that have no content from the transcript (see backfill.ts). */
async function backfillAnswers() {
  const bySession = new Map<string, CanvasNode[]>();
  for (const n of Object.values(getState().ws.nodes)) {
    const id = needsAnswer(n.turn) ? sessionIdOf(n) : undefined;
    if (id && getState().sessions[id]) bySession.set(id, [...(bySession.get(id) || []), n]);
  }
  for (const [id, cards] of bySession) {
    try {
      const oldest = Math.min(...cards.map((n) => n.turn!.startedAt));
      let turns: Turn[] = [];
      let before: number | null = null;
      for (let page = 0; page < 10; page++) {
        const p: Awaited<ReturnType<typeof api.turns>> = await api.turns(id, before, 30);
        turns = [...p.turns, ...turns];
        before = p.nextBefore;
        if (!p.hasMore || Date.parse(turns[0]?.startedAt || '') < oldest) break;
      }
      for (const { id: nodeId } of cards) {
        patchNode(nodeId, (n) => {
          if (!needsAnswer(n.turn)) return {}; // filled meanwhile
          const t = findTurn(turns, n.turn);
          return { turn: { ...n.turn, blocks: t ? compactBlocks(turnBlocks(t)) : [], transcriptChecked: true } };
        });
      }
    } catch {
      /* transcript unreadable right now: the next load or reconnect tries again */
    }
  }
}

function onSession(s: SessionSummary) {
  const prev = getState().sessions[s.id];
  setState((st) => ({ ...st, sessions: { ...st.sessions, [s.id]: s } }));
  const ws = getState().ws;
  if (!prev && s.isNew && !s.createdByRun && !sessionNodeFor(s.id)) {
    // Started outside the canvas (e.g. in a terminal). Offer it; never drop a box on the canvas unasked.
    if (ws.settings.autoPlaceNew) {
      const id = addSessionNode(s.id, { focus: false });
      toast(`Placed a conversation started outside the canvas: ${s.title}`, { action: { label: 'Show', run: () => focusNode(id) } });
    } else {
      toast(`A conversation was started outside the canvas: ${s.title}`, { action: { label: 'Place it', run: () => addSessionNode(s.id) } });
    }
  }
}

function onRun(r: RunSnapshot) {
  const prev = getState().runs[r.id];
  setState((s) => ({ ...s, runs: { ...s.runs, [r.id]: r } }));
  if (r.nodeId && (!prev || prev.status !== r.status || !isActive(r.status))) applyRunToNode(r);
  if (r.sessionId) bindRunSession(r.id, r.sessionId);
  if (prev && prev.status !== 'awaiting_approval' && r.status === 'awaiting_approval') {
    const t = r.pending[0];
    const elsewhere = r.nodeId && !getState().ws.nodes[r.nodeId] ? canvasName(r.canvasId) : undefined;
    toast(`Claude wants to use ${t?.tool ?? 'a tool'}${elsewhere ? ` (on canvas “${elsewhere}”)` : ''}`, { action: r.nodeId ? { label: 'Review', run: () => void focusRun(r) } : undefined });
  }
}

/**
 * What a turn card keeps in the canvas file. The full output lives in the session transcript;
 * the card only needs the answer and a readable trail of steps. Without a cap every long run
 * grew the canvas file (and its localStorage journal) for good.
 */
const KEEP_STEPS = 80;
const STEP_TEXT_MAX = 2_000;
const ANSWER_MAX = 60_000;
export function compactBlocks(blocks: TurnData['blocks']): TurnData['blocks'] {
  if (!blocks.length) return blocks;
  const last = blocks[blocks.length - 1];
  const steps = blocks.slice(0, -1).slice(-KEEP_STEPS);
  const clip = (t: string, n: number) => (t.length > n ? t.slice(0, n) + '…' : t);
  const out = steps.map((b) => (b.type === 'text' && b.text.length > STEP_TEXT_MAX ? { ...b, text: clip(b.text, STEP_TEXT_MAX) } : b));
  out.push(last.type === 'text' && last.text.length > ANSWER_MAX ? { ...last, text: clip(last.text, ANSWER_MAX) } : last);
  return out;
}

function applyRunToNode(r: RunSnapshot) {
  const n = getState().ws.nodes[r.nodeId!];
  if (!n || n.kind !== 'turn' || !n.turn || n.turn.runId !== r.id) return;
  patchNode(n.id, {
    turn: {
      ...n.turn,
      status: r.status,
      // An empty block list from the service (e.g. a run it no longer keeps in memory) never wipes what the card has.
      blocks: r.blocks.length ? compactBlocks(r.blocks) : n.turn.blocks,
      error: r.error,
      endedAt: r.endedAt,
      denials: r.result?.denials,
      sessionId: r.sessionId || n.turn.sessionId,
    },
  });
}

function bindRunSession(runId: string, sessionId: string) {
  const { ws, runs } = getState();
  const run = runs[runId];
  const turnNode = run?.nodeId ? ws.nodes[run.nodeId] : undefined;
  const owner = turnNode?.turn ? ws.nodes[turnNode.turn.ownerId] : undefined;
  if (owner && !owner.sessionId && (owner.pendingRunId === runId || owner.pendingRunId === STARTING)) {
    updateWs((w) => ({
      ...w,
      nodes: { ...w.nodes, [owner.id]: { ...w.nodes[owner.id], sessionId, pendingRunId: undefined } },
      branches: run.mode !== 'new' && run.sourceSessionId ? { ...w.branches, [sessionId]: { source: run.sourceSessionId, mode: run.mode, createdAt: Date.now() } } : w.branches,
    }));
  }
  if (turnNode?.turn && !turnNode.turn.sessionId) patchNode(turnNode.id, { turn: { ...turnNode.turn, sessionId } });
}

// =====================================================================
// Persistence: localStorage journal (instant) + atomic server save (debounced)
// =====================================================================
let saveTimer: number | undefined;
let journalTimer: number | undefined;
let saving = false;
let again = false;
let switching = false; // a canvas switch replaces `ws`; that is a load, not an edit

/** Pan/zoom is saved too, but lazily: each save rewrites the whole canvas file (and its backup). */
const SAVE_DELAY = 900;
const VIEWPORT_SAVE_DELAY = 5_000;
let contentPending = false; // an edit other than pan/zoom is waiting to be saved

function startPersistence() {
  let prev = getState().ws;
  onWorkspaceChange((ws) => {
    const viewportOnly = ws.nodes === prev.nodes && ws.edges === prev.edges && ws.branches === prev.branches && ws.settings === prev.settings && ws.viewport !== prev.viewport;
    prev = ws;
    if (switching) return;
    setState((s) => (s.saveState === 'conflict' || s.saveState === 'pending' ? s : { ...s, saveState: 'pending' }));
    clearTimeout(journalTimer);
    journalTimer = window.setTimeout(writeJournal, 250);
    if (!viewportOnly) contentPending = true;
    // Never push an edit's save back behind a later pan.
    scheduleSave(contentPending ? SAVE_DELAY : VIEWPORT_SAVE_DELAY);
  });
  window.addEventListener('beforeunload', writeJournal);
}

function writeJournal() {
  const { ws, revision, saveState, canvasId } = getState();
  if (saveState === 'saved' || !canvasId) return;
  try {
    localStorage.setItem(journalKey(canvasId), JSON.stringify({ baseRevision: revision, at: Date.now(), workspace: ws }));
  } catch {
    /* quota: server save still runs */
  }
}

function scheduleSave(ms: number) {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void save(), ms);
}

export async function save(force = false) {
  if (getState().saveState === 'conflict' && !force) return;
  if (saving) {
    again = true;
    return;
  }
  saving = true;
  const { ws, canvasId } = getState();
  contentPending = false; // this save carries every edit made so far
  setState((s) => ({ ...s, saveState: 'saving' }));
  try {
    const r = await api.saveWorkspace(canvasId, ws, getState().revision, force);
    if (getState().canvasId !== canvasId) return; // switched away meanwhile (switchCanvas waits, so this is only a guard)
    const clean = getState().ws === ws;
    setState((s) => ({ ...s, revision: r.revision, saveState: clean ? 'saved' : 'pending' }));
    if (clean) localStorage.removeItem(journalKey(canvasId));
  } catch (e) {
    if (getState().canvasId !== canvasId) return;
    if (e instanceof ApiError && e.status === 404) {
      setState((s) => ({ ...s, saveState: 'error' }));
      toast('This canvas was deleted in another tab. Reload to continue.', { tone: 'error', action: { label: 'Reload', run: () => location.reload() } });
    } else if (e instanceof ApiError && e.status === 409) {
      setState((s) => ({ ...s, saveState: 'conflict' }));
    } else if (e instanceof ApiError && e.status === 401) {
      // The service restarted with a new session token: every retry would fail the same way.
      setState((s) => ({ ...s, saveState: 'error' }));
      writeJournal();
    } else if (e instanceof ApiError && (e.status === 400 || e.status === 413)) {
      // The service refused this canvas as it is (too large or malformed). Retrying sends the same data,
      // so stop and say so. Edits stay in the local journal; the next edit tries again.
      setState((s) => ({ ...s, saveState: 'error' }));
      toast(
        e.status === 413
          ? 'This canvas is too large to save. Delete some cards (or empty the shelf), then make any change to retry.'
          : `The canvas could not be saved: ${e.message}`,
        { tone: 'error' },
      );
    } else {
      setState((s) => ({ ...s, saveState: 'error' }));
      scheduleSave(4000); // keep retrying; journal keeps the data meanwhile
    }
  } finally {
    saving = false;
    if (again) {
      again = false;
      scheduleSave(200);
    }
  }
}

export async function reloadFromServer() {
  localStorage.removeItem(journalKey(getState().canvasId));
  location.reload();
}

// =====================================================================
// Canvases: several saved layouts. Switching saves the current one first.
// =====================================================================
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Save pending edits of the canvas on screen. Resolves true when everything is on disk. */
async function flushSave(): Promise<boolean> {
  clearTimeout(saveTimer);
  for (let i = 0; i < 3; i++) {
    while (saving) await sleep(40);
    const st = getState().saveState;
    if (st === 'saved') return true;
    if (st === 'conflict') return false;
    await save();
  }
  while (saving) await sleep(40);
  return getState().saveState === 'saved';
}

export async function refreshCanvases() {
  try {
    const list = await api.canvases();
    setState((s) => ({ ...s, canvases: list.canvases }));
  } catch {
    /* the switcher keeps the last list */
  }
}

export async function switchCanvas(id: string) {
  const cur = getState();
  if (id === cur.canvasId || switching) return;
  if (!(await flushSave())) {
    toast(
      getState().saveState === 'conflict'
        ? 'This canvas changed in another tab. Resolve that first (Reload or Keep mine), then switch.'
        : 'Could not save this canvas, so it was not switched. Your changes are kept locally; try again in a moment.',
      { tone: 'error' },
    );
    return;
  }
  let res;
  try {
    res = await api.openCanvas(id);
  } catch (e: any) {
    toast(e.message || 'Could not open that canvas.', { tone: 'error' });
    void refreshCanvases();
    return;
  }
  const { ws: loaded, recovered } = withJournal(id, res);
  const ws = reconcileRuns(loaded, getState().runs);
  switching = true;
  try {
    setState((s) => ({
      ...s,
      canvasId: id,
      ws,
      revision: res.revision,
      saveState: recovered || ws !== loaded ? 'pending' : 'saved',
      selection: { nodes: [], edge: null },
      ui: { ...s.ui, transcript: null, menu: null, focusComposer: null, shelf: false },
    }));
  } finally {
    switching = false;
  }
  if (recovered || ws !== loaded) scheduleSave(0);
  if (recovered) toast('Recovered unsaved changes on this canvas from your last visit.');
  void backfillAnswers();
  void refreshCanvases();
}

export async function createCanvas(name?: string) {
  try {
    const r = await api.createCanvas(name);
    setState((s) => ({ ...s, canvases: r.canvases }));
    await switchCanvas(r.canvas.id);
    return r.canvas;
  } catch (e: any) {
    toast(e.message || 'Could not create a canvas.', { tone: 'error' });
    return null;
  }
}

export async function renameCanvas(id: string, name: string) {
  try {
    const r = await api.renameCanvas(id, name);
    setState((s) => ({ ...s, canvases: r.canvases }));
  } catch (e: any) {
    toast(e.message || 'Could not rename the canvas.', { tone: 'error' });
  }
}

/** Deletes the layout only; every conversation stays in Sessions. */
export async function deleteCanvas(id: string) {
  const { canvases, canvasId } = getState();
  if (canvases.length <= 1) return toast('You need at least one canvas.', { tone: 'error' });
  if (id === canvasId) {
    const next = canvases.find((c) => c.id !== id)!;
    await switchCanvas(next.id);
    if (getState().canvasId === id) return; // switch refused (unsaved changes); nothing deleted
  }
  try {
    const r = await api.deleteCanvas(id);
    localStorage.removeItem(journalKey(id));
    setState((s) => ({ ...s, canvases: r.canvases }));
    toast('Canvas deleted. Its conversations are still in Sessions.');
  } catch (e: any) {
    toast(e.message || 'Could not delete the canvas.', { tone: 'error' });
  }
}

export async function moveCanvas(id: string, dir: -1 | 1) {
  const ids = getState().canvases.map((c) => c.id);
  const i = ids.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  setState((s) => ({ ...s, canvases: ids.map((x) => s.canvases.find((c) => c.id === x)!) }));
  try {
    const r = await api.reorderCanvases(ids);
    setState((s) => ({ ...s, canvases: r.canvases }));
  } catch (e: any) {
    toast(e.message || 'Could not reorder.', { tone: 'error' });
    void refreshCanvases();
  }
}

export function canvasName(id: string | null | undefined): string | undefined {
  return id ? getState().canvases.find((c: CanvasMeta) => c.id === id)?.name : undefined;
}

/** Show a run's result box, opening the canvas it lives on if that is not the one on screen. */
export async function focusRun(r: RunSnapshot) {
  if (!r.nodeId) return;
  if (!getState().ws.nodes[r.nodeId] && r.canvasId && r.canvasId !== getState().canvasId && canvasName(r.canvasId)) {
    await switchCanvas(r.canvasId);
  }
  if (getState().ws.nodes[r.nodeId]) focusNode(r.nodeId);
}

// =====================================================================
// Nodes
// =====================================================================
export function sessionNodeFor(sessionId: string) {
  return Object.values(getState().ws.nodes).find((n) => n.kind === 'session' && n.sessionId === sessionId);
}

export function viewportCenter() {
  return screenToWorld(getState().ws.viewport, screen.w / 2, screen.h / 2);
}

export function addSessionNode(sessionId: string, opts: { at?: { x: number; y: number }; focus?: boolean } = {}) {
  const existing = sessionNodeFor(sessionId);
  if (existing) {
    if (existing.hidden) patchNode(existing.id, { hidden: false });
    if (opts.focus !== false) focusNode(existing.id);
    return existing.id;
  }
  const c = opts.at || viewportCenter();
  const nodes = Object.values(getState().ws.nodes);
  const spot = opts.at ? c : findFreeSpot(nodes, c.x - SIZES.session.w / 2, c.y - SIZES.session.h / 2, SIZES.session.w, SIZES.session.h);
  const id = uid();
  putNode({ id, kind: 'session', sessionId, x: spot.x, y: spot.y, ...SIZES.session, createdAt: Date.now() });
  if (opts.focus !== false) focusNode(id);
  return id;
}

export function addNote(at?: { x: number; y: number }) {
  const c = at || viewportCenter();
  const id = uid();
  putNode({ id, kind: 'note', x: c.x, y: c.y, ...SIZES.note, note: { text: '' }, createdAt: Date.now() });
  select([id]);
  patchUi({ focusComposer: id });
  return id;
}

/** The session node a node belongs to (itself for session/draft nodes). */
export function ownerOf(n: CanvasNode | undefined): CanvasNode | undefined {
  if (!n) return undefined;
  if (n.kind === 'turn' && n.turn) return getState().ws.nodes[n.turn.ownerId];
  return n;
}

export function sessionIdOf(n: CanvasNode | undefined): string | undefined {
  if (!n) return undefined;
  if (n.kind === 'turn') return n.turn?.sessionId || ownerOf(n)?.sessionId;
  return n.sessionId;
}

/** A card tucked into its conversation's folded stack (not drawn, but not on the shelf either). */
export function foldedAway(n: CanvasNode | undefined, ws: Workspace = getState().ws) {
  if (!n || n.kind !== 'turn' || !n.turn) return false;
  const owner = ws.nodes[n.turn.ownerId];
  return !!owner?.folded && !owner.hidden;
}

/** Drawn on the canvas right now. */
export const isShown = (n: CanvasNode | undefined, ws: Workspace = getState().ws) => !!n && !n.hidden && !foldedAway(n, ws);

/** A card that is only for reading (sliced out of the transcript, or pinned before slices existed). */
export const isSlice = (n: CanvasNode | undefined) => !!n?.turn && (!!n.turn.slice || n.turn.status === 'imported');

/**
 * A conversation's visible cards in conversation order (by when the question was asked).
 * Numbering, the connecting line and placement all follow this order, so a card sliced
 * out later still lands in its right place in the sequence.
 */
export function cardsOf(ownerId: string, ws: Workspace = getState().ws): CanvasNode[] {
  return Object.values(ws.nodes)
    .filter((n) => n.kind === 'turn' && n.turn?.ownerId === ownerId && !n.hidden)
    .sort((a, b) => a.turn!.startedAt - b.turn!.startedAt || a.createdAt - b.createdAt);
}

/** Latest visible node in a session's sequence of cards (the session node itself if none). */
function chainTail(ownerId: string): CanvasNode {
  const cards = cardsOf(ownerId);
  return cards[cards.length - 1] || getState().ws.nodes[ownerId];
}

function newTurnNode(owner: CanvasNode, prompt: string, extra: Partial<TurnData> = {}): CanvasNode {
  if (owner.folded) unfoldGroup(owner.id, false); // a new card in a folded conversation opens it
  const startedAt = extra.startedAt ?? Date.now();
  // Sit to the right of the card that comes just before this one in the conversation.
  const before = cardsOf(owner.id).filter((n) => n.turn!.startedAt <= startedAt);
  const prev = before[before.length - 1] || owner;
  const r = nodeRect(prev);
  const nodes = Object.values(getState().ws.nodes);
  const spot = findFreeSpot(nodes, r.x + r.w + 90, r.y, SIZES.turn.w, SIZES.turn.h);
  const node: CanvasNode = {
    id: uid(),
    kind: 'turn',
    x: spot.x,
    y: spot.y,
    ...SIZES.turn,
    createdAt: Date.now(),
    turn: { ownerId: owner.id, sessionId: owner.sessionId, prompt, status: 'starting', blocks: [], ...extra, startedAt },
  };
  // No stored edge: the line between a conversation's cards is drawn from their order (see Edges).
  putNode(node);
  return node;
}

/** Continue a session (from its session node or any of its turn nodes). Each prompt gets its own result node. */
export async function sendPrompt(fromNodeId: string, prompt: string, permissionMode: PermissionMode, attachments: Attachment[] = []) {
  const from = getState().ws.nodes[fromNodeId];
  const owner = ownerOf(from);
  if (!owner) return;
  if (owner.kind === 'draft') return sendDraft(owner.id, prompt, permissionMode, attachments);
  const sessionId = owner.sessionId;
  if (!sessionId) {
    toast('This branch is still starting. Try again once its first reply begins.', { tone: 'error' });
    return;
  }
  const node = newTurnNode(owner, prompt, attachments.length ? { attachments } : {});
  focusNode(node.id);
  try {
    const run = await api.startRun({ mode: 'resume', sessionId, prompt, attachments: attachmentIds(attachments), nodeId: node.id, canvasId: getState().canvasId, permissionMode });
    adoptRun(node.id, run);
  } catch (e: any) {
    patchNode(node.id, (n) => ({ turn: { ...n.turn!, status: 'error', error: e.message, endedAt: Date.now() } }));
  }
}

/** Create an unsent branch next to `fromNodeId`. Nothing runs until the first prompt. */
export function createBranch(fromNodeId: string, mode: 'fork' | 'fresh') {
  const from = getState().ws.nodes[fromNodeId];
  const sourceSessionId = sessionIdOf(from);
  if (!from || !sourceSessionId) return;
  const r = nodeRect(from);
  const nodes = Object.values(getState().ws.nodes);
  const spot = findFreeSpot(nodes, r.x + 40, r.y + r.h + 90, SIZES.draft.w, SIZES.draft.h);
  const id = uid();
  const draft: DraftData = { mode, sourceSessionId, contextTurns: mode === 'fresh' ? 6 : undefined };
  putNode({ id, kind: 'draft', x: spot.x, y: spot.y, ...SIZES.draft, draft, createdAt: Date.now() });
  putEdge({ id: uid(), from: fromNodeId, to: id, kind: 'branch', createdAt: Date.now() });
  focusNode(id);
  patchUi({ focusComposer: id });
}

export function createNewSessionDraft(cwd: string, at?: { x: number; y: number }) {
  const c = at || viewportCenter();
  const id = uid();
  putNode({ id, kind: 'draft', x: c.x, y: c.y, ...SIZES.draft, draft: { mode: 'new', cwd }, createdAt: Date.now() });
  focusNode(id);
  patchUi({ focusComposer: id });
}

/** A blank general-purpose chat. The server owns the folder; `cwd` here is only for display. */
export async function createNewChatDraft(at?: { x: number; y: number }) {
  let chatsDir: string;
  try {
    chatsDir = (await api.projects()).chatsDir;
  } catch (e: any) {
    toast(e.message || 'Could not reach the service.', { tone: 'error' });
    return;
  }
  const c = at || viewportCenter();
  const id = uid();
  putNode({ id, kind: 'draft', x: c.x, y: c.y, ...SIZES.draft, draft: { mode: 'new', chat: true, cwd: chatsDir }, createdAt: Date.now() });
  focusNode(id);
  patchUi({ focusComposer: id });
}

/**
 * First prompt of a branch / new session. The draft becomes a session node and its first
 * result node is created *before* the run starts so every server event has a node to land on.
 * If the service refuses, everything is put back as it was.
 */
async function sendDraft(draftId: string, prompt: string, permissionMode: PermissionMode, attachments: Attachment[] = []) {
  const n = getState().ws.nodes[draftId];
  if (!n?.draft) return;
  const d = n.draft;
  // The first box collapses to its title: the answer shows in the result card next to it, so the
  // same exchange is never shown twice. "Show contents" on the box opens it again.
  patchNode(draftId, { kind: 'session', w: Math.max(n.w, SIZES.session.w), h: Math.max(n.h, SIZES.session.h), pendingRunId: STARTING, collapsed: true });
  const turnNode = newTurnNode(getState().ws.nodes[draftId], prompt, attachments.length ? { attachments } : {});
  focusNode(turnNode.id);
  try {
    const run = await api.startRun({ mode: d.mode, prompt, attachments: attachmentIds(attachments), sourceSessionId: d.sourceSessionId, cwd: d.chat ? undefined : d.cwd, chat: d.chat || undefined, contextTurns: d.contextTurns, nodeId: turnNode.id, canvasId: getState().canvasId, permissionMode });
    adoptRun(turnNode.id, run);
    const owner = getState().ws.nodes[draftId];
    if (owner?.pendingRunId === STARTING) patchNode(draftId, { pendingRunId: run.id });
    if (run.sessionId) bindRunSession(run.id, run.sessionId);
  } catch (e: any) {
    deleteNodesForever([turnNode.id]);
    restoreDraft(draftId, prompt, attachments);
    patchNode(draftId, { kind: 'draft', w: n.w, h: n.h, pendingRunId: undefined, collapsed: n.collapsed });
    toast(e.message || 'Could not start the session.', { tone: 'error' });
  }
}

const STARTING = 'starting';

const attachmentIds = (a: Attachment[]) => (a.length ? a.map((x) => x.id) : undefined);

/** Attach a freshly started run to its node, preferring any newer snapshot already received over SSE. */
function adoptRun(nodeId: string, run: RunSnapshot) {
  const latest = getState().runs[run.id] || run;
  setState((s) => ({ ...s, runs: { ...s.runs, [run.id]: latest } }));
  patchNode(nodeId, (nd) => ({ turn: { ...nd.turn!, runId: run.id } }));
  applyRunToNode(latest);
}

export async function answerApproval(runId: string, requestId: string, decision: 'allow' | 'deny', remember = false) {
  try {
    const r = await api.answer(runId, requestId, decision, remember);
    setState((s) => ({ ...s, runs: { ...s.runs, [r.id]: r } }));
  } catch (e: any) {
    toast(e.message, { tone: 'error' });
  }
}

export async function stopRun(runId: string) {
  try {
    await api.stop(runId);
  } catch (e: any) {
    toast(e.message, { tone: 'error' });
  }
}

/** The card already sliced from transcript turn `turnId`, if any (shelved ones included). */
export function sliceFor(turnId: string) {
  return Object.values(getState().ws.nodes).find((n) => n.kind === 'turn' && n.turn?.sourceTurnId === turnId);
}

/** Make the view-only card for one past turn (no focus, no network). Returns its id. */
function placeSlice(sessionId: string, t: Turn): string {
  const existing = sliceFor(t.id);
  if (existing) {
    if (existing.hidden) restoreNodes([existing.id]);
    return existing.id;
  }
  const ownerId = addSessionNode(sessionId, { focus: false });
  const owner = getState().ws.nodes[ownerId];
  const blocks = turnBlocks({ ...t, response: t.response || '(Claude replied with tool calls only.)' });
  const startedAt = Date.parse(t.startedAt || '') || Date.now();
  return newTurnNode(owner, t.prompt, { status: 'imported', slice: true, sourceTurnId: t.id, blocks, startedAt, endedAt: Date.parse(t.lastAt || '') || null }).id;
}

/** Previews carry shortened replies; fetch the full turn before slicing it. */
async function fullTurn(sessionId: string, t: Turn): Promise<Turn> {
  if (!t.truncated) return t;
  try {
    // (Paging with before = offset + 1 cut the turn off after its first byte and returned the previous one.)
    const { turn } = await api.turnAt(sessionId, t.offset);
    return turn.id === t.id ? turn : t;
  } catch {
    return t;
  }
}

/** Slice one past question + answer out of the conversation into its own view-only card. */
export async function sliceTurn(sessionId: string, t: Turn) {
  const existing = sliceFor(t.id);
  if (existing && !existing.hidden) return focusNode(existing.id);
  const id = placeSlice(sessionId, await fullTurn(sessionId, t));
  focusNode(id);
}

/** Slice the last `count` turns of a conversation into cards, in order. */
export async function sliceRecent(sessionId: string, count = 6) {
  try {
    const p = await api.turns(sessionId, null, count);
    if (!p.turns.length) return toast('This conversation has no turns to slice yet.');
    const had = new Set(p.turns.map((t) => sliceFor(t.id)).filter((n) => n && !n.hidden).map((n) => n!.id));
    const ids = p.turns.map((t) => placeSlice(sessionId, t));
    const fresh = ids.filter((id) => !had.has(id));
    const owner = sessionNodeFor(sessionId);
    const b = boundsOf([...(owner ? [owner] : []), ...ids.map((id) => getState().ws.nodes[id])].filter(Boolean).map(nodeRect));
    if (b) animateViewport(viewportFor(b, screen.w, screen.h, 0.9));
    select(ids);
    toast(`Sliced ${ids.length} turn${ids.length === 1 ? '' : 's'} into cards.`, { action: fresh.length ? { label: 'Undo', run: () => putBack(fresh) } : undefined });
  } catch (e: any) {
    toast(e.message || 'Could not read the conversation.', { tone: 'error' });
  }
}

const leaving = new Set<string>();

/**
 * Merge slices back: each card swells a little, then flies into its conversation card and
 * fades, which pulses as it receives it. The turn never left the conversation. Undoable.
 */
export function putBack(requested: string[]) {
  const { free: ids } = withoutLocked(requested, 'put back');
  const nodes = ids.map((id) => getState().ws.nodes[id]).filter((n) => n && !leaving.has(n.id));
  if (!nodes.length) return;
  nodes.forEach((n) => leaving.add(n.id));
  select([]);
  const done = () => {
    nodes.forEach((n) => leaving.delete(n.id));
    deleteNodesForever(nodes.map((n) => n.id));
    toast(nodes.length === 1 ? 'Put back into the conversation.' : `Put ${nodes.length} cards back.`, { action: { label: 'Undo', run: () => nodes.forEach(putNode) } });
  };
  if (reducedMotion()) return done();
  Promise.all(nodes.map((n, i) => flyHome(n, i * 60))).then(() => {
    done();
    const owners = new Set(nodes.map((n) => n.turn?.ownerId));
    owners.forEach((id) => id && pulse(id));
  });
}

/** Where a card shrinks to / grows from: its conversation card's header (or its own centre). */
function homeOf(n: CanvasNode) {
  const r = nodeRect(n);
  const owner = n.turn ? getState().ws.nodes[n.turn.ownerId] : undefined;
  const o = owner && !owner.hidden ? nodeRect(owner) : { x: r.x + r.w / 2, y: r.y + r.h / 2, w: 0, h: 0 };
  return { r, tx: o.x + o.w / 2 - r.w / 2, ty: o.y + Math.min(o.h, 90) / 2 - r.h / 2 };
}

export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Created moments ago (not just scrolled into view): such a node, and the line into it, animates in. */
export const ENTER_WINDOW = 1500;
export const isFresh = (n: CanvasNode | undefined) => !!n && Date.now() - n.createdAt < ENTER_WINDOW;

/**
 * Entrance for a card that was just added: it grows out from where it comes from (the previous
 * card, to its left, for an answer; above, for a branch or note) while the camera glides to it.
 * Done with the Web Animations API on `transform` because that property also holds the card's position.
 */
export function enterNode(el: HTMLElement, n: CanvasNode) {
  if (reducedMotion()) return;
  const fromLeft = n.kind === 'turn';
  const dx = fromLeft ? -48 : 0;
  const dy = fromLeft ? 0 : -24;
  const at = (x: number, y: number, s: number) => `translate(${n.x + x}px, ${n.y + y}px) scale(${s})`;
  el.animate(
    [
      { transform: at(dx, dy, 0.9), opacity: 0, filter: 'blur(2px)' },
      { transform: at(dx * 0.1, dy * 0.1, 1.012), opacity: 1, filter: 'blur(0)', offset: 0.7 },
      { transform: at(0, 0, 1), opacity: 1, filter: 'blur(0)' },
    ],
    { duration: 640, delay: 110, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' },
  );
}

/** Draws a just-created connecting line from its start to the new card. */
export function drawInPath(paths: SVGPathElement[], group: SVGGElement | null) {
  if (reducedMotion()) return;
  for (const p of paths) {
    const len = p.getTotalLength();
    if (!len) continue;
    p.animate(
      [
        { strokeDasharray: `${len} ${len}`, strokeDashoffset: len },
        { strokeDasharray: `${len} ${len}`, strokeDashoffset: 0 },
      ],
      { duration: 520, delay: 60, easing: 'cubic-bezier(0.65, 0, 0.35, 1)', fill: 'backwards' },
    );
  }
  group?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, delay: 60, fill: 'backwards' });
}

/** Swell slightly, then fly into the conversation card and fade. */
function flyHome(n: CanvasNode, delay: number): Promise<void> {
  const el = document.querySelector<HTMLElement>(`[data-node-id="${n.id}"]`);
  if (!el || reducedMotion()) return Promise.resolve();
  const { r, tx, ty } = homeOf(n);
  el.style.pointerEvents = 'none';
  el.style.zIndex = '6';
  const anim = el.animate(
    [
      { transform: `translate(${r.x}px, ${r.y}px) scale(1)`, opacity: 1, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' },
      { transform: `translate(${r.x}px, ${r.y}px) scale(1.06)`, opacity: 1, offset: 0.28, easing: 'cubic-bezier(0.6, 0, 0.35, 1)' },
      { transform: `translate(${tx}px, ${ty}px) scale(0.06)`, opacity: 0.15 },
    ],
    { duration: 680, delay, fill: 'forwards' },
  );
  return anim.finished.then(
    () => undefined,
    () => undefined,
  );
}

/** The reverse: grow out of the conversation card into place (after an unfold). */
function flyOut(n: CanvasNode, delay: number) {
  const el = document.querySelector<HTMLElement>(`[data-node-id="${n.id}"]`);
  if (!el || reducedMotion()) return;
  const { r, tx, ty } = homeOf(n);
  el.animate(
    [
      { transform: `translate(${tx}px, ${ty}px) scale(0.06)`, opacity: 0.15, easing: 'cubic-bezier(0.25, 0.9, 0.3, 1)' },
      { transform: `translate(${r.x}px, ${r.y}px) scale(1)`, opacity: 1 },
    ],
    { duration: 560, delay, fill: 'backwards' },
  );
}

/** Fold a conversation's cards into a stack behind its session card. */
export function foldGroup(ownerId: string) {
  const ws = getState().ws;
  const owner = ws.nodes[ownerId];
  if (!owner || owner.hidden || owner.folded) return;
  const cards = cardsOf(ownerId, ws);
  if (!cards.length) return;
  select(getState().selection.nodes.filter((id) => !cards.some((c) => c.id === id)));
  Promise.all(cards.map((n, i) => flyHome(n, i * 40))).then(() => {
    patchNode(ownerId, { folded: true });
    pulse(ownerId);
  });
}

/** Spread a folded conversation's cards back out where they were. */
export function unfoldGroup(ownerId: string, animate = true) {
  const owner = getState().ws.nodes[ownerId];
  if (!owner?.folded) return;
  patchNode(ownerId, { folded: false });
  if (!animate) return;
  const cards = cardsOf(ownerId);
  requestAnimationFrame(() => cards.forEach((n, i) => flyOut(n, i * 40)));
}

/** Brief glow on a node (e.g. a conversation card receiving its slices back). */
export function pulse(id: string) {
  const el = document.querySelector<HTMLElement>(`[data-node-id="${id}"]`);
  if (!el) return;
  el.classList.remove('is-receiving');
  void el.offsetWidth; // restart the animation
  el.classList.add('is-receiving');
  window.setTimeout(() => el.classList.remove('is-receiving'), 900);
}

/** A conversation on the canvas: its session card (if shown) plus its visible cards. */
export function groupMemberIds(ownerId: string, ws: Workspace = getState().ws): string[] {
  const owner = ws.nodes[ownerId];
  return [...(owner && !owner.hidden ? [owner.id] : []), ...cardsOf(ownerId, ws).map((n) => n.id)];
}

export const GROUP_PAD = 22;
/** Folded: room for the stacked sheets (offset down-right) and the "N cards folded" bar under them. */
export const STACK = { offset: 7, sheets: 2, bar: 34 };
/** The box drawn around a conversation that has cards (null if it has none). */
export function groupRect(ownerId: string, ws: Workspace = getState().ws) {
  if (!cardsOf(ownerId, ws).length) return null;
  const owner = ws.nodes[ownerId];
  if (owner?.folded && !owner.hidden) {
    const o = nodeRect(owner);
    const extra = STACK.offset * STACK.sheets;
    return { x: o.x - GROUP_PAD, y: o.y - GROUP_PAD, w: o.w + extra + GROUP_PAD * 2, h: o.h + extra + STACK.bar + GROUP_PAD * 2 };
  }
  const b = boundsOf(groupMemberIds(ownerId, ws).map((id) => nodeRect(ws.nodes[id])));
  return b && { x: b.x - GROUP_PAD, y: b.y - GROUP_PAD, w: b.w + GROUP_PAD * 2, h: b.h + GROUP_PAD * 2 };
}

/** Line a conversation's cards up in order, in rows of four to the right of its session card. Undoable. */
export function tidyGroup(ownerId: string) {
  const ws = getState().ws;
  const owner = ws.nodes[ownerId];
  const cards = cardsOf(ownerId, ws);
  if (!owner || !cards.length) return;
  if (owner.groupLocked) return toast('This conversation is locked. Unlock it to line its cards up.');
  if (owner.folded) unfoldGroup(ownerId);
  const before = Object.fromEntries(cards.map((n) => [n.id, { x: n.x, y: n.y }]));
  const colW = Math.max(...cards.map((n) => n.w)) + 70;
  const rowH = Math.max(...cards.map((n) => nodeRect(n).h)) + 70;
  const o = nodeRect(owner);
  // A card locked on its own keeps its place; the others fill the slots in order, skipping any slot
  // that would land on a locked card.
  const pinned = cards.filter((n) => n.locked).map(nodeRect);
  const slot = (i: number) => ({ x: o.x + o.w + 90 + (i % 4) * colW, y: o.y + Math.floor(i / 4) * rowH });
  updateWs((w) => {
    const nodes = { ...w.nodes };
    let i = 0;
    for (const n of cards) {
      if (n.locked) continue;
      const r = nodeRect(n);
      while (i < cards.length * 4 && pinned.some((p) => overlaps(p, { ...slot(i), w: r.w, h: r.h }, 0))) i++;
      nodes[n.id] = { ...nodes[n.id], ...slot(i++) };
    }
    return { ...w, nodes };
  });
  toast('Cards lined up in order.', {
    action: {
      label: 'Undo',
      run: () =>
        updateWs((w) => {
          const nodes = { ...w.nodes };
          for (const [id, p] of Object.entries(before)) if (nodes[id]) nodes[id] = { ...nodes[id], ...p };
          return { ...w, nodes };
        }),
    },
  });
}

// =====================================================================
// Locks — a locked card can't be moved, resized or removed. A locked conversation group
// freezes its session card and all its cards; while it is locked, none of them can be
// locked or unlocked on their own (their own flags are kept and apply again after).
// =====================================================================

/** Why a node is locked: by its conversation group, by itself, or not at all. */
export function lockedBy(n: CanvasNode | undefined, ws: Workspace = getState().ws): 'group' | 'self' | null {
  if (!n) return null;
  const owner = n.kind === 'turn' && n.turn ? ws.nodes[n.turn.ownerId] : n;
  if (owner?.groupLocked && !n.hidden) return 'group';
  return n.locked ? 'self' : null;
}

export const isLocked = (n: CanvasNode | undefined, ws: Workspace = getState().ws) => lockedBy(n, ws) !== null;

/**
 * Drop locked nodes from a user action. When nothing is left it says so; otherwise `note` is a
 * suffix for the action's own message ("" when nothing was locked).
 */
function withoutLocked(ids: string[], verb: string): { free: string[]; note: string } {
  const ws = getState().ws;
  const free = ids.filter((id) => !isLocked(ws.nodes[id], ws));
  const kept = ids.length - free.length;
  if (kept && !free.length) toast(`Locked: unlock ${kept === 1 ? 'it' : 'them'} first to change this.`);
  return { free, note: kept ? ` ${kept} locked item${kept === 1 ? ' was' : 's were'} not ${verb}.` : '' };
}

export function toggleNodeLock(id: string) {
  const ws = getState().ws;
  const n = ws.nodes[id];
  if (!n) return;
  if (lockedBy(n, ws) === 'group') {
    toast('This card is locked with its whole conversation. Unlock the conversation to lock or unlock it on its own.');
    return;
  }
  patchNode(id, { locked: n.locked ? undefined : true });
  toast(n.locked ? 'Unlocked.' : 'Locked: it can’t be moved, resized or removed until you unlock it.');
}

export function toggleGroupLock(ownerId: string) {
  const owner = getState().ws.nodes[ownerId];
  if (!owner || owner.kind !== 'session') return;
  patchNode(ownerId, { groupLocked: owner.groupLocked ? undefined : true });
  toast(owner.groupLocked ? 'Conversation unlocked.' : 'Conversation locked: its cards can’t be moved, resized or removed until you unlock it.');
}

// =====================================================================
// Hide / restore / delete — hiding is the soft "remove"; transcripts are never touched.
// =====================================================================
export function hideNodes(requested: string[]) {
  const { free: ids, note } = withoutLocked(requested, 'removed');
  if (!ids.length) return;
  updateWs((ws) => {
    const nodes = { ...ws.nodes };
    for (const id of ids) if (nodes[id]) nodes[id] = { ...nodes[id], hidden: true, hiddenAt: Date.now() };
    return { ...ws, nodes };
  });
  select([]);
  toast((ids.length === 1 ? 'Moved to the shelf.' : `Moved ${ids.length} nodes to the shelf.`) + note, { action: { label: 'Undo', run: () => restoreNodes(ids) } });
}

/** Delete for good from a user action (shelf, discard draft). Internal clean-ups use deleteNodesForever. */
export function removeForever(requested: string[]) {
  const { free } = withoutLocked(requested, 'deleted');
  if (!free.length) return;
  deleteNodesForever(free);
  free.forEach(clearDraft);
}

export function restoreNodes(ids: string[]) {
  updateWs((ws) => {
    const nodes = { ...ws.nodes };
    for (const id of ids) if (nodes[id]) nodes[id] = { ...nodes[id], hidden: false, hiddenAt: undefined };
    return { ...ws, nodes };
  });
}

export function deleteNodesForever(ids: string[]) {
  updateWs((ws) => {
    const nodes = { ...ws.nodes };
    for (const id of ids) delete nodes[id];
    const edges: Record<string, CanvasEdge> = {};
    for (const e of Object.values(ws.edges)) if (nodes[e.from] && nodes[e.to]) edges[e.id] = e;
    return { ...ws, nodes, edges };
  });
}

// =====================================================================
// Edges
// =====================================================================
export function addManualEdge(from: string, to: string, toGroup = false) {
  if (from === to) return;
  const ws = getState().ws;
  if (toGroup && groupMemberIds(to, ws).includes(from)) return toast('That card is already part of this conversation.');
  if (Object.values(ws.edges).some((e) => e.kind === 'manual' && ((e.from === from && e.to === to) || (e.from === to && e.to === from)))) {
    toast('Those two are already connected.');
    return;
  }
  const id = uid();
  putEdge({ id, from, to, kind: 'manual', purpose: 'related', toGroup: toGroup || undefined, createdAt: Date.now() });
  setState((s) => ({ ...s, selection: { nodes: [], edge: id } }));
}

export function removeEdge(id: string) {
  const e = getState().ws.edges[id];
  if (!e || e.kind !== 'manual') return;
  updateWs((ws) => ({ ...ws, edges: omit(ws.edges, id) }));
  setState((s) => ({ ...s, selection: { ...s.selection, edge: null } }));
  toast('Connection removed.', { action: { label: 'Undo', run: () => putEdge(e) } });
}

export function patchEdge(id: string, patch: Partial<CanvasEdge>) {
  updateWs((ws) => (ws.edges[id] ? { ...ws, edges: { ...ws.edges, [id]: { ...ws.edges[id], ...patch } } } : ws));
}

// =====================================================================
// Selection & viewport
// =====================================================================
export function select(nodes: string[], edge: string | null = null) {
  setState((s) => ({ ...s, selection: { nodes, edge } }));
}

export function setViewport(v: Viewport) {
  updateWs((ws) => ({ ...ws, viewport: v }));
}

let anim = 0;
export function animateViewport(to: Viewport, ms = 380) {
  const from = getState().ws.viewport;
  cancelAnimationFrame(anim);
  if (reducedMotion() || ms <= 0) return setViewport(to);
  const t0 = performance.now();
  const step = (t: number) => {
    const k = Math.min(1, (t - t0) / ms);
    const e = 1 - Math.pow(1 - k, 3);
    setViewport({ x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, zoom: from.zoom + (to.zoom - from.zoom) * e });
    if (k < 1) anim = requestAnimationFrame(step);
  };
  anim = requestAnimationFrame(step);
}

export function focusNode(id: string) {
  const n = getState().ws.nodes[id];
  if (!n) return;
  if (n.hidden) restoreNodes([id]);
  if (foldedAway(n) && n.turn) unfoldGroup(n.turn.ownerId, false);
  const z = getState().ws.viewport.zoom;
  const target = clampZoom(z < 0.6 ? 0.9 : z);
  const r = nodeRect(n);
  animateViewport({ zoom: target, x: screen.w / 2 - (r.x + r.w / 2) * target, y: screen.h / 2 - (r.y + r.h / 2) * target });
  select([id]);
}

export function fitAll() {
  const rects = Object.values(getState().ws.nodes).filter((n) => isShown(n)).map(nodeRect);
  const b = boundsOf(rects);
  if (b) animateViewport(viewportFor(b, screen.w, screen.h, 1));
}

export function zoomBy(factor: number) {
  const v = getState().ws.viewport;
  const z = clampZoom(v.zoom * factor);
  const cx = screen.w / 2, cy = screen.h / 2;
  animateViewport({ zoom: z, x: cx - ((cx - v.x) / v.zoom) * z, y: cy - ((cy - v.y) / v.zoom) * z }, 160);
}

export function toggleExpand(id: string) {
  const n = getState().ws.nodes[id];
  if (!n) return;
  if (n.expandedFrom) patchNode(id, { w: n.expandedFrom.w, h: n.expandedFrom.h, expandedFrom: null, collapsed: false });
  else patchNode(id, { expandedFrom: { w: n.w, h: n.h }, w: Math.max(n.w, 720), h: Math.max(n.h, 640), collapsed: false });
}

function omit<T>(o: Record<string, T>, k: string): Record<string, T> {
  const { [k]: _, ...rest } = o;
  return rest;
}
