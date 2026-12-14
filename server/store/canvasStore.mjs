import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonFile } from './jsonFile.mjs';
import { httpErr } from '../httpError.mjs';

/**
 * Several canvases, each its own layout file (positions, sizes, edges, notes, turn
 * nodes, viewport). A canvas only *points to* sessions by id; transcripts stay in
 * ~/.claude/projects and are never copied or moved.
 *
 *   <dataDir>/canvases/index.json   { version, active, canvases: [{ id, name, createdAt }] }
 *   <dataDir>/canvases/<id>.json    { revision, savedAt, workspace }
 *   <dataDir>/canvases/deleted/     deleted canvases, kept so a mistake can be undone by hand
 *
 * Each canvas has its own revision counter, so two tabs cannot silently overwrite each other.
 * On first start the old single <dataDir>/workspace.json becomes the "Main" canvas.
 */
export const CANVAS_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_CANVASES = 100;
const MAX_DELETED_KEPT = 30;
const EMPTY = { revision: 0, savedAt: 0, workspace: null };

export class CanvasStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.dir = path.join(dataDir, 'canvases');
    this.indexFile = new JsonFile(this.dir, 'index.json', null);
    this.index = null; // { version, active, canvases }
    this.files = new Map(); // id -> JsonFile
    this.states = new Map(); // id -> { revision, savedAt, workspace }
    this.saves = new Map(); // id -> promise of the last queued save
  }

  async load() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    let idx = await this.indexFile.read();
    if (!idx || !Array.isArray(idx.canvases)) idx = await this.migrate();
    idx.canvases = idx.canvases.filter((c) => c && CANVAS_ID_RE.test(c.id) && typeof c.name === 'string');
    if (!idx.canvases.length) {
      idx.canvases = [{ id: 'main', name: 'Main', createdAt: Date.now() }];
      await this.fileFor('main').write(EMPTY);
    }
    if (!idx.canvases.some((c) => c.id === idx.active)) idx.active = idx.canvases[0].id;
    this.index = idx;
    for (const c of idx.canvases) await this.read(c.id);
    await this.writeIndex();
  }

  /** First start with canvases: turn the old workspace.json into "Main" and keep the old file. */
  async migrate() {
    // index.json missing or damaged but canvas files exist: rebuild the list, never overwrite a layout.
    const existing = (await fs.readdir(this.dir).catch(() => []))
      .filter((f) => f.endsWith('.json') && f !== 'index.json')
      .map((f) => f.slice(0, -5))
      .filter((id) => CANVAS_ID_RE.test(id));
    if (existing.length) {
      existing.sort((a, b) => (a === 'main' ? -1 : b === 'main' ? 1 : a.localeCompare(b)));
      return { version: 1, active: existing[0], canvases: existing.map((id) => ({ id, name: id === 'main' ? 'Main' : id, createdAt: Date.now() })) };
    }
    const old = new JsonFile(this.dataDir, 'workspace.json', EMPTY);
    const prev = await old.read();
    const state = typeof prev?.revision === 'number' ? prev : EMPTY;
    // Keep the revision so a browser's unsaved-edits journal from before the upgrade still applies.
    await this.fileFor('main').write({ revision: state.revision || 0, savedAt: state.savedAt || 0, workspace: state.workspace });
    for (const name of ['workspace.json', 'workspace.json.bak']) {
      await fs.rename(path.join(this.dataDir, name), path.join(this.dataDir, name.replace('workspace.json', 'workspace.before-canvases.json'))).catch(() => {});
    }
    return { version: 1, active: 'main', canvases: [{ id: 'main', name: 'Main', createdAt: Date.now() }] };
  }

  fileFor(id) {
    let f = this.files.get(id);
    if (!f) this.files.set(id, (f = new JsonFile(this.dir, `${id}.json`, EMPTY)));
    return f;
  }

  async read(id) {
    let s = await this.fileFor(id).read();
    if (!s || typeof s.revision !== 'number') s = { ...EMPTY };
    this.states.set(id, s);
    return s;
  }

  writeIndex() {
    return this.indexFile.write(this.index);
  }

  /** Canvas list for the UI, with the session ids each canvas shows (for "also on" hints). */
  list() {
    return {
      active: this.index.active,
      canvases: this.index.canvases.map((c) => {
        const ws = this.states.get(c.id)?.workspace;
        const nodes = isMap(ws?.nodes) ? Object.values(ws.nodes) : [];
        const sessionIds = [...new Set(nodes.filter((n) => n && n.kind === 'session' && !n.hidden && typeof n.sessionId === 'string').map((n) => n.sessionId))];
        return { id: c.id, name: c.name, createdAt: c.createdAt, savedAt: this.states.get(c.id)?.savedAt || 0, nodeCount: nodes.filter((n) => n && !n.hidden).length, sessionIds };
      }),
    };
  }

  require(id) {
    if (typeof id !== 'string' || !CANVAS_ID_RE.test(id) || !this.index.canvases.some((c) => c.id === id)) throw httpErr(404, 'That canvas no longer exists.');
    return this.index.canvases.find((c) => c.id === id);
  }

  get(id) {
    this.require(id);
    return this.states.get(id) || EMPTY;
  }

  async create(name) {
    if (this.index.canvases.length >= MAX_CANVASES) throw httpErr(400, `You already have ${MAX_CANVASES} canvases. Delete one first.`);
    const id = 'c-' + crypto.randomBytes(5).toString('hex');
    const meta = { id, name: cleanName(name) || this.nextName(), createdAt: Date.now() };
    await this.fileFor(id).write(EMPTY);
    this.states.set(id, { ...EMPTY });
    this.index.canvases.push(meta);
    await this.writeIndex();
    return meta;
  }

  nextName() {
    const names = new Set(this.index.canvases.map((c) => c.name.toLowerCase()));
    for (let i = 2; ; i++) if (!names.has(`canvas ${i}`)) return `Canvas ${i}`;
  }

  async rename(id, name) {
    const c = this.require(id);
    const n = cleanName(name);
    if (!n) throw httpErr(400, 'Give the canvas a name.');
    c.name = n;
    await this.writeIndex();
    return c;
  }

  /** Remove a canvas from the list. Its layout moves to canvases/deleted/; no transcript is touched. */
  async remove(id) {
    this.require(id);
    if (this.index.canvases.length <= 1) throw httpErr(400, 'You need at least one canvas.');
    await fs.mkdir(path.join(this.dir, 'deleted'), { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await fs.rename(path.join(this.dir, `${id}.json`), path.join(this.dir, 'deleted', `${id}-${stamp}.json`)).catch(() => {});
    await fs.rm(path.join(this.dir, `${id}.json.bak`), { force: true });
    await this.pruneDeleted();
    this.index.canvases = this.index.canvases.filter((c) => c.id !== id);
    if (this.index.active === id) this.index.active = this.index.canvases[0].id;
    this.states.delete(id);
    this.files.delete(id);
    this.saves.delete(id);
    await this.writeIndex();
    return this.list();
  }

  /** Keep only the newest deleted canvases, so the folder does not grow forever. */
  async pruneDeleted(keep = MAX_DELETED_KEPT) {
    const dir = path.join(this.dir, 'deleted');
    const files = (await fs.readdir(dir).catch(() => [])).filter((f) => f.endsWith('.json'));
    if (files.length <= keep) return;
    const dated = await Promise.all(files.map(async (f) => ({ f, t: (await fs.stat(path.join(dir, f)).catch(() => null))?.mtimeMs ?? 0 })));
    dated.sort((a, b) => b.t - a.t);
    for (const { f } of dated.slice(keep)) await fs.rm(path.join(dir, f), { force: true }).catch(() => {});
  }

  /** Reorder: `ids` must be exactly the current canvas ids. */
  async reorder(ids) {
    const cur = this.index.canvases;
    if (!Array.isArray(ids) || ids.length !== cur.length || new Set(ids).size !== ids.length || !ids.every((id) => cur.some((c) => c.id === id))) throw httpErr(400, 'Invalid canvas order.');
    this.index.canvases = ids.map((id) => cur.find((c) => c.id === id));
    await this.writeIndex();
    return this.list();
  }

  /** Remember the last opened canvas (the one a fresh page load opens). */
  async open(id) {
    this.require(id);
    if (this.index.active !== id) {
      this.index.active = id;
      await this.writeIndex();
    }
    return this.get(id);
  }

  async save(id, workspace, baseRevision, force = false) {
    this.require(id);
    if (!isMap(workspace) || !isMap(workspace.nodes) || !isMap(workspace.edges)) throw httpErr(400, 'Workspace data is not in the expected shape.');
    // One save at a time per canvas: the revision check and the write must not interleave with
    // another save, or two tabs saving at the same moment would both pass the check.
    const run = () => this.saveNow(id, workspace, baseRevision, force);
    const job = (this.saves.get(id) || Promise.resolve()).then(run, run);
    this.saves.set(id, job);
    return job;
  }

  async saveNow(id, workspace, baseRevision, force) {
    this.require(id); // it may have been deleted while this save waited its turn
    const cur = this.states.get(id) || EMPTY;
    if (!force && baseRevision !== cur.revision) {
      const e = httpErr(409, 'This canvas was changed in another tab.');
      e.revision = cur.revision;
      throw e;
    }
    const next = { revision: cur.revision + 1, savedAt: Date.now(), workspace };
    await this.fileFor(id).write(next);
    this.states.set(id, next);
    return { revision: next.revision, savedAt: next.savedAt };
  }
}

const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function cleanName(name) {
  return typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
}

