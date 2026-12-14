import type { Attachment, CanvasMeta, RunSnapshot, SessionSummary, Turn, Workspace, RunMode, PermissionMode } from './types';

type CanvasList = { active: string; canvases: CanvasMeta[] };
type CanvasState = { revision: number; savedAt: number; workspace: Workspace | null };

const TOKEN = document.querySelector<HTMLMetaElement>('meta[name="canvas-token"]')?.content ?? '';

export class ApiError extends Error {
  constructor(public status: number, message: string, public data?: any) {
    super(message);
  }
}

/**
 * The session token is created fresh each time the service starts, so after a restart every call
 * from this page gets 401 until it is reloaded. Reported once; retrying cannot fix it.
 */
let authLost = false;
let onAuthLost: () => void = () => {};
export function whenAuthLost(fn: () => void) {
  onAuthLost = fn;
}
function reportAuthLost() {
  if (authLost) return;
  authLost = true;
  onAuthLost();
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { 'x-canvas-token': TOKEN, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) reportAuthLost();
  if (!res.ok) throw new ApiError(res.status, data.error || `Request failed (${res.status})`, data);
  return data as T;
}

export const api = {
  sessions: () => call<{ sessions: SessionSummary[] }>('GET', '/api/sessions'),
  rescan: () => call<{ sessions: SessionSummary[] }>('POST', '/api/sessions/rescan'),
  projects: () => call<{ cwds: string[]; chatsDir: string }>('GET', '/api/projects'),
  turns: (id: string, before: number | null, limit = 8) =>
    call<{ turns: Turn[]; nextBefore: number | null; hasMore: boolean }>('GET', `/api/sessions/${id}/turns?limit=${limit}${before != null ? `&before=${before}` : ''}`),
  /** One whole turn, by the byte offset where its prompt starts. */
  turnAt: (id: string, offset: number) => call<{ turn: Turn }>('GET', `/api/sessions/${id}/turn?at=${offset}`),
  canvases: () => call<CanvasList>('GET', '/api/canvases'),
  createCanvas: (name?: string) => call<CanvasList & { canvas: CanvasMeta }>('POST', '/api/canvases', { name }),
  renameCanvas: (id: string, name: string) => call<CanvasList>('PATCH', `/api/canvases/${id}`, { name }),
  deleteCanvas: (id: string) => call<CanvasList>('DELETE', `/api/canvases/${id}`),
  reorderCanvases: (ids: string[]) => call<CanvasList>('PUT', '/api/canvases/order', { ids }),
  openCanvas: (id: string) => call<CanvasState>('POST', `/api/canvases/${id}/open`),
  workspace: (id: string) => call<CanvasState>('GET', `/api/canvases/${id}/workspace`),
  saveWorkspace: (id: string, workspace: Workspace, baseRevision: number, force = false) =>
    call<{ revision: number; savedAt: number }>('PUT', `/api/canvases/${id}/workspace`, { workspace, baseRevision, force }),
  runs: () => call<{ runs: RunSnapshot[] }>('GET', '/api/runs'),
  startRun: (req: { mode: RunMode; prompt: string; attachments?: string[]; sessionId?: string; sourceSessionId?: string; cwd?: string; chat?: boolean; nodeId: string; canvasId?: string; permissionMode: PermissionMode; contextTurns?: number }) =>
    call<RunSnapshot>('POST', '/api/runs', req),
  /** Upload one file to the attachments folder. The body is the raw file. */
  uploadAttachment: async (file: Blob, name: string): Promise<Attachment> => {
    const res = await fetch(`/api/attachments?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'x-canvas-token': TOKEN, 'content-type': 'application/octet-stream' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) reportAuthLost();
    if (!res.ok) throw new ApiError(res.status, data.error || `Upload failed (${res.status})`, data);
    return data as Attachment;
  },
  /** The file itself, as a Blob (images use it for thumbnails; <img> can't send the token header). */
  attachmentBlob: async (id: string): Promise<Blob> => {
    const res = await fetch(`/api/attachments/${id}`, { headers: { 'x-canvas-token': TOKEN } });
    if (res.status === 401) reportAuthLost();
    if (!res.ok) throw new ApiError(res.status, `Could not load the file (${res.status})`);
    return res.blob();
  },
  revealAttachment: (id: string) => call<{ ok: true; folder: string }>('POST', `/api/attachments/${id}/reveal`),
  answer: (runId: string, requestId: string, decision: 'allow' | 'deny', remember = false) =>
    call<RunSnapshot>('POST', `/api/runs/${runId}/permission`, { requestId, decision, remember }),
  stop: (runId: string) => call<RunSnapshot>('POST', `/api/runs/${runId}/stop`),
};

/**
 * A browser allows about 6 connections to one address, shared by all its tabs, and an event stream
 * holds one for good: with a stream per open tab, the 7th tab could not even load. So a tab that
 * has been hidden this long lets go of its stream. It reconnects when shown, and the service's
 * "hello" then makes it catch up (see onHello).
 */
const HIDDEN_CLOSE_MS = 5_000;

export function connectEvents(handlers: Record<string, (data: any) => void>, onState: (connected: boolean) => void) {
  let es: EventSource | null = null;
  let retry = 500;
  let closed = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  const drop = () => {
    clearTimeout(retryTimer);
    es?.close();
    es = null;
  };
  const open = () => {
    drop();
    es = new EventSource(`/api/events?token=${encodeURIComponent(TOKEN)}`);
    es.onopen = () => {
      retry = 500;
      onState(true);
    };
    for (const [ev, fn] of Object.entries(handlers)) es.addEventListener(ev, (e) => fn(JSON.parse((e as MessageEvent).data)));
    es.onerror = () => {
      onState(false);
      drop();
      if (closed || authLost) return;
      // EventSource hides the HTTP status: ask once whether the token is still accepted.
      // 401 = the service restarted (new token), so reconnecting would fail forever.
      fetch('/api/health', { headers: { 'x-canvas-token': TOKEN } }).then(
        (r) => (r.status === 401 ? reportAuthLost() : undefined),
        () => undefined, // service down: keep retrying below
      );
      retryTimer = setTimeout(() => {
        if (!closed && !authLost) open();
      }, (retry = Math.min(retry * 2, 8000)));
    };
  };
  const onVisibility = () => {
    clearTimeout(hideTimer);
    if (document.hidden) hideTimer = setTimeout(drop, HIDDEN_CLOSE_MS);
    else if (!es && !authLost) open();
  };
  document.addEventListener('visibilitychange', onVisibility);
  if (!document.hidden) open();
  return () => {
    closed = true;
    clearTimeout(hideTimer);
    document.removeEventListener('visibilitychange', onVisibility);
    drop();
  };
}
