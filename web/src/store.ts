import { useSyncExternalStore } from 'react';
import type { Attachment, CanvasEdge, CanvasMeta, CanvasNode, RunSnapshot, SessionSummary, Workspace } from './types';

export type SaveState = 'saved' | 'pending' | 'saving' | 'conflict' | 'error';

export interface Toast {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
  tone?: 'info' | 'error';
  /** Stays until acted on or replaced (for problems only the user can fix). */
  sticky?: boolean;
}

export interface AppState {
  loaded: boolean;
  loadError: string | null;
  /** The canvas on screen. */
  canvasId: string;
  canvases: CanvasMeta[];
  ws: Workspace;
  revision: number;
  saveState: SaveState;
  sessions: Record<string, SessionSummary>;
  runs: Record<string, RunSnapshot>;
  connected: boolean;
  selection: { nodes: string[]; edge: string | null };
  ui: {
    library: boolean;
    palette: boolean;
    shelf: boolean;
    transcript: string | null; // sessionId
    menu: null | { x: number; y: number; wx: number; wy: number; nodeId?: string };
    toast: Toast | null;
    focusComposer: string | null;
  };
}

export function emptyWorkspace(): Workspace {
  return {
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: {},
    edges: {},
    branches: {},
    settings: { autoPlaceNew: false, permissionMode: 'default', hiddenLines: {} },
    importedOnce: false,
  };
}

let state: AppState = {
  loaded: false,
  loadError: null,
  canvasId: '',
  canvases: [],
  ws: emptyWorkspace(),
  revision: 0,
  saveState: 'saved',
  sessions: {},
  runs: {},
  connected: false,
  selection: { nodes: [], edge: null },
  ui: { library: false, palette: false, shelf: false, transcript: null, menu: null, toast: null, focusComposer: null },
};

const listeners = new Set<() => void>();
const wsListeners = new Set<(ws: Workspace) => void>();

export function getState() {
  return state;
}

export function setState(fn: (s: AppState) => AppState) {
  const prev = state;
  state = fn(state);
  if (state === prev) return;
  for (const l of listeners) l();
  if (state.ws !== prev.ws) for (const l of wsListeners) l(state.ws);
}

export function onWorkspaceChange(fn: (ws: Workspace) => void) {
  wsListeners.add(fn);
  return () => wsListeners.delete(fn);
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useStore<T>(selector: (s: AppState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}

// ---------- small immutable helpers ----------
export function updateWs(fn: (ws: Workspace) => Workspace) {
  setState((s) => {
    const ws = fn(s.ws);
    return ws === s.ws ? s : { ...s, ws };
  });
}

export function patchNode(id: string, patch: Partial<CanvasNode> | ((n: CanvasNode) => Partial<CanvasNode>)) {
  updateWs((ws) => {
    const n = ws.nodes[id];
    if (!n) return ws;
    const p = typeof patch === 'function' ? patch(n) : patch;
    return { ...ws, nodes: { ...ws.nodes, [id]: { ...n, ...p } } };
  });
}

export function putNode(n: CanvasNode) {
  updateWs((ws) => ({ ...ws, nodes: { ...ws.nodes, [n.id]: n } }));
}

export function putEdge(e: CanvasEdge) {
  updateWs((ws) => ({ ...ws, edges: { ...ws.edges, [e.id]: e } }));
}

export function patchUi(patch: Partial<AppState['ui']>) {
  setState((s) => ({ ...s, ui: { ...s.ui, ...patch } }));
}

let toastSeq = 0;
export function toast(text: string, opts: Omit<Toast, 'id' | 'text'> = {}) {
  if (state.ui.toast?.sticky && !opts.sticky) return; // a problem the user must act on stays visible
  const id = ++toastSeq;
  patchUi({ toast: { id, text, ...opts } });
  if (opts.sticky) return;
  setTimeout(() => {
    if (state.ui.toast?.id === id) patchUi({ toast: null });
  }, opts.action ? 7000 : 4000);
}

export const uid = () => crypto.randomUUID();

/**
 * Text to put back into a node's composer. A failed first prompt turns the card back into a draft,
 * which mounts a fresh composer: without this the typed prompt would be gone.
 */
const composerText = new Map<string, { text: string; attachments: Attachment[] }>();
export function restoreComposerText(nodeId: string, text: string, attachments: Attachment[] = []) {
  composerText.set(nodeId, { text, attachments });
}
export function takeComposerText(nodeId: string): { text: string; attachments: Attachment[] } {
  const t = composerText.get(nodeId) ?? { text: '', attachments: [] };
  composerText.delete(nodeId);
  return t;
}
