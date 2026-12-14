import os from 'node:os';
import path from 'node:path';

/** Central configuration. Everything is overridable through env vars, nothing through HTTP. */
export const HOST = '127.0.0.1'; // never bind publicly
export const PORT = Number(process.env.CANVAS_PORT || 4317);

export const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
export const PROJECTS_DIR = path.join(CLAUDE_HOME, 'projects');

/** Workspace metadata lives here — separate from Claude Code's own transcripts. */
export const DATA_DIR = process.env.CANVAS_DATA_DIR || path.join(os.homedir(), '.claude-canvas');

/**
 * The one folder every "New chat" starts in (general conversation, research, study).
 * Created by the server on first use; never chosen by the browser.
 */
export const CHATS_DIR = path.resolve(process.env.CANVAS_CHATS_DIR || path.join(os.homedir(), 'Documents', 'Claude Chats'));

/** Chat mode: no file edits, no shell, no subagents. Reading files and the web stay available. */
export const CHAT_DISALLOWED_TOOLS = ['Bash', 'PowerShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Agent', 'Task'];
export const CHAT_SYSTEM_PROMPT = [
  'This session is a general conversation, research or study chat started from the Turn app. It is not a software project.',
  'The working folder is a shared notes folder, not a codebase.',
  'Answer like a knowledgeable tutor and research assistant: explain clearly and completely, use examples where they help, and do not steer toward code unless the user asks for it.',
  'Use web search when facts may be recent or need sources, and say where information came from.',
  'File editing and shell commands are turned off in this mode. If the user asks for something that needs them, say so briefly.',
].join(' ');

export const CLAUDE_BIN = process.env.CANVAS_CLAUDE_BIN || 'claude';
export const MAX_CONCURRENT_RUNS = Number(process.env.CANVAS_MAX_RUNS || 6);
/** How long the CLI may take to exit on its own after its final result before it is closed. */
export const EXIT_GRACE_MS = Number(process.env.CANVAS_EXIT_GRACE_MS || 10_000);

/**
 * By default ANTHROPIC_API_KEY is removed from the child env so the CLI uses the
 * user's existing Claude Code login rather than silently switching to API billing.
 */
export const KEEP_API_KEY = process.env.CANVAS_KEEP_API_KEY === '1';

export const ALLOWED_PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto'];

export const LIMITS = {
  promptChars: 100_000,
  jsonBody: 25 * 1024 * 1024,
  previewTurns: 3,
  previewChars: 6_000,
  pageTurnsMax: 30,
  summaryScanBytes: 24 * 1024 * 1024,
  pageScanBytes: 64 * 1024 * 1024,
};
