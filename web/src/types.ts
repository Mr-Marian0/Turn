// ---------- data coming from the local service ----------
export interface Turn {
  id: string;
  offset: number;
  prompt: string;
  response: string;
  /** Claude was still mid-task when this was read: there is no answer yet, only steps. */
  working?: boolean;
  truncated: boolean;
  /** Working steps before the final reply: interim notes and tool calls, in order. */
  steps?: ({ type: 'text'; text: string } | { type: 'tool'; name: string; summary: string })[];
  tools: { name: string; summary: string }[];
  toolCount: number;
  toolErrors: number;
  startedAt?: string;
  lastAt?: string;
  model?: string;
}

export interface SessionSummary {
  id: string;
  project: string;
  cwd: string | null;
  title: string;
  titleSource: string;
  lastActivity: number;
  createdAt: number;
  size: number;
  isNew: boolean;
  createdByRun: string | null;
  hasEarlier: boolean;
  malformedLines: number;
  recent: Turn[];
}

export type RunStatus = 'starting' | 'running' | 'awaiting_approval' | 'done' | 'error' | 'stopped' | 'interrupted';
export type RunMode = 'resume' | 'fork' | 'fresh' | 'new';
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto';

export type RunBlock =
  | { type: 'text'; text: string }
  | { type: 'tool'; id: string; name: string; summary: string; state: 'running' | 'done' | 'error' };

export interface PendingApproval {
  requestId: string;
  tool: string;
  title: string;
  description: string;
  detail: string;
  input: string;
  at: number;
}

export interface RunSnapshot {
  id: string;
  mode: RunMode;
  nodeId: string | null;
  /** The canvas the run was started from (its result box lives there). */
  canvasId?: string | null;
  sessionId: string | null;
  sourceSessionId: string | null;
  cwd: string;
  chat?: boolean;
  prompt: string;
  attachments?: Attachment[];
  permissionMode: PermissionMode;
  model?: string;
  status: RunStatus;
  startedAt: number;
  endedAt: number | null;
  blocks: RunBlock[];
  draft: string;
  pending: PendingApproval[];
  result: null | { subtype: string; isError: boolean; text: string; durationMs?: number; costUsd?: number; numTurns?: number; denials: { tool: string; detail: string }[] };
  error: string | null;
  notice?: string;
}

/** A file attached to a prompt, kept in the service's attachments folder. */
export interface Attachment {
  id: string;
  name: string;
  kind: 'image' | 'pdf' | 'office' | 'file';
  size: number;
}

// ---------- canvas workspace (persisted separately from transcripts) ----------
export type NodeKind = 'session' | 'turn' | 'draft' | 'note';
export type EdgeKind = 'branch' | 'turn' | 'manual';
export type ManualPurpose = 'related' | 'depends' | 'reference';

export interface TurnData {
  /** canvas node of the session this turn belongs to */
  ownerId: string;
  sessionId?: string;
  prompt: string;
  /** Files sent with the prompt. */
  attachments?: Attachment[];
  runId?: string;
  status: RunStatus | 'imported';
  blocks: RunBlock[];
  error?: string | null;
  startedAt: number;
  endedAt?: number | null;
  denials?: { tool: string; detail: string }[];
  /** A view-only copy of a past question + answer, detached from the conversation for reading. */
  slice?: boolean;
  /** Transcript turn id (prompt uuid) the slice was taken from, so a turn is sliced only once. */
  sourceTurnId?: string;
  /** The card has no content, and the transcript was searched for it already (see backfill). */
  transcriptChecked?: boolean;
}

export interface DraftData {
  mode: Exclude<RunMode, 'resume'>;
  sourceSessionId?: string;
  cwd?: string;
  /** New chat: runs in the server's chats folder, in chat mode (no file edits or shell). */
  chat?: boolean;
  contextTurns?: number;
}

export interface CanvasNode {
  id: string;
  kind: NodeKind;
  x: number;
  y: number;
  w: number;
  h: number;
  collapsed?: boolean;
  /** On a session node: its cards are folded into a stack behind it. */
  folded?: boolean;
  expandedFrom?: { w: number; h: number } | null;
  hidden?: boolean;
  hiddenAt?: number;
  /** This card can't be moved, resized or removed (see lockedBy in actions). */
  locked?: boolean;
  /** On a session node: its whole conversation box (the card and all its cards) is locked. */
  groupLocked?: boolean;
  createdAt: number;
  sessionId?: string;
  /** session node waiting for its first run to report a session id */
  pendingRunId?: string;
  turn?: TurnData;
  draft?: DraftData;
  note?: { text: string; tint?: string };
}

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  purpose?: ManualPurpose;
  /** The connection ends on the whole conversation box of `to` (a session node), not on one card. */
  toGroup?: boolean;
  label?: string;
  createdAt: number;
}

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

export interface Workspace {
  version: 1;
  viewport: Viewport;
  nodes: Record<string, CanvasNode>;
  edges: Record<string, CanvasEdge>;
  branches: Record<string, { source: string; mode: RunMode; createdAt: number }>;
  /** autoPlaceNew: put sessions started outside the canvas straight onto it (off by default). */
  settings: {
    autoPlaceNew: boolean;
    permissionMode: PermissionMode;
    /** Kinds of line switched off from the "Lines" menu. */
    hiddenLines?: Partial<Record<EdgeKind, boolean>>;
  };
  importedOnce: boolean;
}

/** One canvas: a saved layout that points to sessions by id. */
export interface CanvasMeta {
  id: string;
  name: string;
  createdAt: number;
  savedAt: number;
  nodeCount: number;
  /** Sessions shown on this canvas as of its last save. */
  sessionIds: string[];
}
