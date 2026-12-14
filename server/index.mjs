import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST, PORT, DATA_DIR, PROJECTS_DIR, LIMITS, MAX_CONCURRENT_RUNS, CHATS_DIR } from './config.mjs';
import { TOKEN, hostAllowed, originAllowed, tokenOk, insideRoot, isUuid } from './security.mjs';
import { SessionIndex } from './sessions/index.mjs';
import { RunManager } from './runner/runManager.mjs';
import { CanvasStore } from './store/canvasStore.mjs';
import { ATTACHMENT_LIMITS, publicMeta } from './attachments/store.mjs';
import { cacheControl } from './static.mjs';
import { spawn } from 'node:child_process';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(ROOT, 'web', 'dist');
const PKG = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));

const index = new SessionIndex();
const runs = new RunManager({ index, dataDir: DATA_DIR });
const store = new CanvasStore(DATA_DIR);

// ---------- Server-sent events ----------
const clients = new Set();
// A tab that stops reading (asleep, frozen) must not make the server buffer for it forever: past
// this much queued output it is disconnected. Its EventSource reconnects and resyncs (see onHello).
const SSE_BACKLOG_MAX = 8 * 1024 * 1024;
const SSE_CLIENTS_MAX = 32;
function sendEvent(res, payload) {
  if (res.writableLength > SSE_BACKLOG_MAX) {
    clients.delete(res);
    res.destroy();
    return;
  }
  res.write(payload);
}
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) sendEvent(res, payload);
}
index.on('session', (s) => broadcast('session', s));
index.on('removed', (id) => broadcast('session-removed', { id }));
runs.on('update', (r) => broadcast('run', r));
runs.on('session-bound', (b) => broadcast('run-session', b));
setInterval(() => {
  for (const res of clients) sendEvent(res, ': ping\n\n');
}, 20_000).unref();

// ---------- helpers ----------
function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(data);
}

async function readJson(req) {
  if (!(req.headers['content-type'] || '').startsWith('application/json')) throw Object.assign(new Error('Expected JSON.'), { status: 415 });
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    // Past the limit keep draining (but not storing) the body: replying mid-upload makes the browser
    // see a dropped connection instead of the 413, and it would just retry.
    if (n <= LIMITS.jsonBody) chunks.push(c);
  }
  if (n > LIMITS.jsonBody) throw Object.assign(new Error('Request body too large.'), { status: 413 });
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('Malformed JSON.'), { status: 400 });
  }
}

/** A raw upload body, refused past `limit` (drained first, as in readJson). */
async function readRaw(req, limit) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n <= limit) chunks.push(c);
  }
  if (n > limit) throw Object.assign(new Error(`Files can be at most ${Math.round(limit / 1024 / 1024)} MB.`), { status: 413 });
  return Buffer.concat(chunks);
}

/** Show a file in Explorer / Finder / the desktop's file manager. Paths come from the server, never the browser. */
function revealInFileManager(file) {
  const [cmd, args] =
    process.platform === 'win32' ? ['explorer.exe', [`/select,${file}`]] : process.platform === 'darwin' ? ['open', ['-R', file]] : ['xdg-open', [path.dirname(file)]];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore', shell: false, windowsHide: false }).on('error', () => {}).unref();
  } catch {
    // no file manager available: the folder path is still returned to the page
  }
}

const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

async function serveStatic(req, res, url) {
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    return send(res, 400, 'Bad request'); // malformed %-escape: a client error, not a 500
  }
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = insideRoot(DIST, '.' + rel);
  if (!file) return send(res, 404, 'Not found');
  try {
    let body = await fs.readFile(file);
    const ext = path.extname(file);
    if (ext === '.html') body = Buffer.from(body.toString('utf8').replace('__CANVAS_TOKEN__', TOKEN));
    res.writeHead(200, {
      'Content-Type': ext === '.html' ? 'text/html; charset=utf-8' : MIME[ext] || 'application/octet-stream',
      'Cache-Control': cacheControl(rel),
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(body);
  } catch {
    if (rel === '/index.html') return send(res, 503, 'The web UI is not built yet. Run `npm run build`, then reload.');
    send(res, 404, 'Not found');
  }
}

// ---------- routes ----------
async function api(req, res, url) {
  const m = req.method;
  const p = url.pathname;
  let mm;

  if (p === '/api/events' && m === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`event: hello\ndata: ${JSON.stringify({ bootAt: index.bootAt })}\n\n`);
    // Too many open streams (e.g. tabs left open for days): the oldest one goes; it reconnects if still alive.
    if (clients.size >= SSE_CLIENTS_MAX) {
      const oldest = clients.values().next().value;
      clients.delete(oldest);
      oldest.destroy();
    }
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (p === '/api/health' && m === 'GET') {
    return send(res, 200, { ok: true, projectsDir: PROJECTS_DIR, dataDir: DATA_DIR, sessions: index.sessions.size, activeRuns: runs.activeCount(), maxRuns: MAX_CONCURRENT_RUNS, bootAt: index.bootAt });
  }
  if (p === '/api/sessions' && m === 'GET') return send(res, 200, { sessions: index.list() });
  if (p === '/api/sessions/rescan' && m === 'POST') {
    await index.rescan();
    return send(res, 200, { sessions: index.list() });
  }
  if (p === '/api/projects' && m === 'GET') return send(res, 200, { cwds: index.knownCwds(), chatsDir: CHATS_DIR });

  if ((mm = /^\/api\/sessions\/([^/]+)\/turns$/.exec(p)) && m === 'GET') {
    if (!isUuid(mm[1])) return send(res, 400, { error: 'Invalid session id.' });
    const beforeRaw = url.searchParams.get('before');
    const before = beforeRaw == null ? null : Number(beforeRaw);
    if (before != null && (!Number.isSafeInteger(before) || before < 0)) return send(res, 400, { error: 'Invalid cursor.' });
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 10, 1), LIMITS.pageTurnsMax);
    const page = await index.page(mm[1], before, limit);
    return page ? send(res, 200, page) : send(res, 404, { error: 'Session not found.' });
  }
  if ((mm = /^\/api\/sessions\/([^/]+)\/turn$/.exec(p)) && m === 'GET') {
    if (!isUuid(mm[1])) return send(res, 400, { error: 'Invalid session id.' });
    const at = Number(url.searchParams.get('at'));
    if (!Number.isSafeInteger(at) || at < 0) return send(res, 400, { error: 'Invalid turn offset.' });
    if (!index.get(mm[1])) return send(res, 404, { error: 'Session not found.' });
    const turn = await index.turnAt(mm[1], at);
    return turn ? send(res, 200, { turn }) : send(res, 404, { error: 'That turn is no longer at that place in the transcript.' });
  }
  if ((mm = /^\/api\/sessions\/([^/]+)$/.exec(p)) && m === 'GET') {
    const s = isUuid(mm[1]) && index.get(mm[1]);
    return s ? send(res, 200, index.publicSummary(s, { full: true })) : send(res, 404, { error: 'Session not found.' });
  }

  // ---- canvases (layouts only; transcripts are never copied or moved)
  if (p === '/api/canvases' && m === 'GET') return send(res, 200, store.list());
  if (p === '/api/canvases' && m === 'POST') {
    const meta = await store.create((await readJson(req)).name);
    return send(res, 201, { canvas: meta, ...store.list() });
  }
  if (p === '/api/canvases/order' && m === 'PUT') return send(res, 200, await store.reorder((await readJson(req)).ids));
  if ((mm = /^\/api\/canvases\/([^/]+)$/.exec(p))) {
    if (m === 'PATCH') {
      await store.rename(mm[1], (await readJson(req)).name);
      return send(res, 200, store.list());
    }
    if (m === 'DELETE') return send(res, 200, await store.remove(mm[1]));
  }
  if ((mm = /^\/api\/canvases\/([^/]+)\/open$/.exec(p)) && m === 'POST') return send(res, 200, await store.open(mm[1]));
  if ((mm = /^\/api\/canvases\/([^/]+)\/workspace$/.exec(p))) {
    if (m === 'GET') return send(res, 200, store.get(mm[1]));
    if (m === 'PUT') {
      const body = await readJson(req);
      try {
        return send(res, 200, await store.save(mm[1], body.workspace, body.baseRevision, body.force === true));
      } catch (e) {
        if (e.status === 409) return send(res, 409, { error: e.message, revision: e.revision });
        throw e;
      }
    }
  }

  // ---- attachments (files stay in <dataDir>/attachments; see attachments/store.mjs)
  if (p === '/api/attachments' && m === 'POST') {
    const name = url.searchParams.get('name') || '';
    const body = await readRaw(req, ATTACHMENT_LIMITS.fileBytes);
    return send(res, 201, publicMeta(await runs.attachments.save(name, body)));
  }
  if ((mm = /^\/api\/attachments\/([^/]+)$/.exec(p)) && m === 'GET') {
    const { meta, data } = await runs.attachments.read(mm[1]);
    // Only verified images are served as images; anything else downloads and is never rendered.
    return send(res, 200, data, meta.kind === 'image' && meta.mime
      ? { 'Content-Type': meta.mime, 'Content-Security-Policy': "default-src 'none'" }
      : { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}` });
  }
  if ((mm = /^\/api\/attachments\/([^/]+)\/reveal$/.exec(p)) && m === 'POST') {
    const a = await runs.attachments.get(mm[1]);
    revealInFileManager(a.path);
    return send(res, 200, { ok: true, folder: a.dir });
  }

  if (p === '/api/runs' && m === 'GET') return send(res, 200, { runs: runs.list() });
  if (p === '/api/runs' && m === 'POST') return send(res, 201, await runs.start(await readJson(req)));
  if ((mm = /^\/api\/runs\/([^/]+)$/.exec(p)) && m === 'GET') {
    const r = isUuid(mm[1]) && runs.get(mm[1]);
    return r ? send(res, 200, r) : send(res, 404, { error: 'Run not found.' });
  }
  if ((mm = /^\/api\/runs\/([^/]+)\/permission$/.exec(p)) && m === 'POST') {
    const b = await readJson(req);
    if (!['allow', 'deny'].includes(b.decision) || typeof b.requestId !== 'string') return send(res, 400, { error: 'Invalid decision.' });
    return send(res, 200, runs.answer(mm[1], b.requestId, b.decision, { remember: b.remember === true, message: b.message }));
  }
  if ((mm = /^\/api\/runs\/([^/]+)\/stop$/.exec(p)) && m === 'POST') return send(res, 200, runs.stop(mm[1]));

  send(res, 404, { error: 'Unknown endpoint.' });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!hostAllowed(req, PORT)) return send(res, 421, 'Misdirected request');
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (url.pathname.startsWith('/api/')) {
      if (!originAllowed(req, PORT)) return send(res, 403, { error: 'Cross-origin requests are not allowed.' });
      // Only the event stream may carry the token in its URL (EventSource can't send headers);
      // everywhere else it must be the header, so it never lands in URLs, history or logs.
      if (!tokenOk(req, url, { allowQuery: url.pathname === '/api/events' })) return send(res, 401, { error: 'Missing or invalid session token. Reload the page.' });
      return await api(req, res, url);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return await serveStatic(req, res, url);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('[canvas] request failed:', e.code || e.message); // no payloads in logs
    if (!res.headersSent) send(res, status, { error: status >= 500 ? 'Internal error. Check the service console.' : e.message });
    else res.end();
  }
});

async function main() {
  await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  await store.load();
  const interrupted = await runs.recover();
  if (interrupted.length) console.log(`[canvas] marked ${interrupted.length} unfinished run(s) from the last start as interrupted`);
  await index.start();
  server.listen(PORT, HOST, () => {
    console.log(`[canvas] Turn v${PKG.version} by ${PKG.author}`);
    console.log(`[canvas] ${index.sessions.size} sessions indexed from ${PROJECTS_DIR}`);
    console.log(`[canvas] workspace data in ${DATA_DIR}`);
    console.log(`[canvas] open http://${HOST}:${PORT}`);
    process.parentPort?.postMessage({ type: 'ready' });
  });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `[canvas] port ${PORT} is in use. Set CANVAS_PORT to another port.` : `[canvas] ${e.message}`);
    process.exit(1);
  });
}

function shutdown() {
  runs.stopAll();
  index.stop();
  for (const res of clients) res.end();
  server.close();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// In the desktop app (electron/main.mjs) this runs as a child process. Windows has no SIGTERM to
// catch, so the window asks for a clean stop over the message port. Absent under plain Node.
process.parentPort?.on('message', ({ data }) => {
  if (data?.type === 'shutdown') shutdown();
  else if (data?.type === 'active-runs') process.parentPort.postMessage({ type: 'active-runs', count: runs.activeCount() });
});

main();
