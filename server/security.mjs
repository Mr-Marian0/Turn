import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';

/** Per-boot secret. Only pages served by this process (same origin) can read it. */
export const TOKEN = crypto.randomBytes(24).toString('hex');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

/** Reject DNS-rebinding: Host must be loopback on our port. */
export function hostAllowed(req, port) {
  const host = (req.headers.host || '').toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

/** If the browser sends an Origin, it must be ours. */
export function originAllowed(req, port) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

export function tokenOk(req, url, { allowQuery = false } = {}) {
  const t = req.headers['x-canvas-token'] || (allowQuery ? url.searchParams.get('token') : null);
  if (typeof t !== 'string' || t.length !== TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));
}

/** Resolve `child` and guarantee it stays inside `root` (no traversal). */
export function insideRoot(root, child) {
  const r = path.resolve(root);
  const c = path.resolve(root, child);
  const rel = path.relative(r, c);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return c;
}

/** A working directory must be an existing absolute directory. */
export async function validDirectory(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\0')) return false;
  try {
    const st = await fs.stat(dir);
    return st.isDirectory();
  } catch {
    return false;
  }
}
