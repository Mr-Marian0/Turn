import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CanvasStore } from '../store/canvasStore.mjs';

const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-store-'));
const ws = (sessionIds = []) => ({
  nodes: Object.fromEntries(sessionIds.map((s, i) => [`n${i}`, { id: `n${i}`, kind: 'session', sessionId: s, x: 0, y: 0, w: 1, h: 1 }])),
  edges: {},
  viewport: { x: 0, y: 0, zoom: 1 },
});

test('first start migrates the old workspace.json into "Main" and keeps a copy', async () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ revision: 7, savedAt: 123, workspace: ws(['s1']) }));
  const st = new CanvasStore(dir);
  await st.load();
  const list = st.list();
  assert.equal(list.active, 'main');
  assert.deepEqual(list.canvases.map((c) => c.name), ['Main']);
  assert.deepEqual(list.canvases[0].sessionIds, ['s1']);
  assert.equal(st.get('main').revision, 7, 'revision kept so a pre-upgrade browser journal still applies');
  assert.ok(!fs.existsSync(path.join(dir, 'workspace.json')));
  assert.ok(fs.existsSync(path.join(dir, 'workspace.before-canvases.json')));
});

test('empty data dir starts with one empty Main canvas; reload keeps everything', async () => {
  const dir = fresh();
  let st = new CanvasStore(dir);
  await st.load();
  assert.equal(st.list().canvases.length, 1);
  const c = await st.create('  Study\n  notes ');
  assert.equal(c.name, 'Study notes');
  const auto = await st.create('');
  assert.equal(auto.name, 'Canvas 2');
  await st.save(c.id, ws(['a', 'b']), 0);
  await st.open(c.id);
  st = new CanvasStore(dir);
  await st.load();
  assert.equal(st.list().active, c.id);
  assert.deepEqual(st.list().canvases.find((x) => x.id === c.id).sessionIds, ['a', 'b']);
  assert.equal(st.get(c.id).revision, 1);
});

test('revisions are per canvas and conflicts are detected', async () => {
  const st = new CanvasStore(fresh());
  await st.load();
  const b = await st.create('B');
  await st.save('main', ws(), 0);
  await st.save('main', ws(), 1);
  await st.save(b.id, ws(), 0); // B has its own counter
  await assert.rejects(st.save(b.id, ws(), 0), (e) => e.status === 409);
  await assert.rejects(st.save('main', { nodes: 1 }, 2), (e) => e.status === 400);
});

test('rename, reorder, delete (layout moved aside, last canvas protected)', async () => {
  const dir = fresh();
  const st = new CanvasStore(dir);
  await st.load();
  const b = await st.create('B');
  await st.rename(b.id, 'Research');
  await assert.rejects(st.rename(b.id, '   '), (e) => e.status === 400);
  await st.reorder([b.id, 'main']);
  assert.deepEqual(st.list().canvases.map((c) => c.name), ['Research', 'Main']);
  await assert.rejects(st.reorder(['main']), (e) => e.status === 400);
  await st.open(b.id);
  await st.remove(b.id);
  assert.equal(st.list().active, 'main', 'active falls back when the open canvas is deleted');
  assert.equal(fs.readdirSync(path.join(dir, 'canvases', 'deleted')).length, 1);
  await assert.rejects(st.remove('main'), (e) => e.status === 400);
  await assert.rejects(Promise.resolve().then(() => st.get(b.id)), (e) => e.status === 404);
  await assert.rejects(Promise.resolve().then(() => st.get('../../etc')), (e) => e.status === 404);
});

test('a damaged index.json is rebuilt from the canvas files without overwriting them', async () => {
  const dir = fresh();
  let st = new CanvasStore(dir);
  await st.load();
  const b = await st.create('B');
  await st.save('main', ws(['keep-me']), 0);
  await st.save(b.id, ws(['b1']), 0);
  fs.writeFileSync(path.join(dir, 'canvases', 'index.json'), '{broken');
  fs.writeFileSync(path.join(dir, 'canvases', 'index.json.bak'), '{broken');
  st = new CanvasStore(dir);
  await st.load();
  const ids = st.list().canvases.map((c) => c.id);
  assert.deepEqual(ids, ['main', b.id]);
  assert.deepEqual(st.list().canvases[0].sessionIds, ['keep-me']);
});

test('two simultaneous saves from the same revision: one wins, the other is told', async () => {
  const st = new CanvasStore(fresh());
  await st.load();
  const res = await Promise.allSettled([st.save('main', ws(['a']), 0), st.save('main', ws(['b']), 0)]);
  assert.deepEqual(res.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.equal(res[1].reason.status, 409);
  assert.equal(res[1].reason.revision, 1);
  assert.deepEqual(st.list().canvases[0].sessionIds, ['a']);
  assert.equal((await st.save('main', ws(['b']), 1)).revision, 2, 'a refused save does not block later ones');
});

test('a layout without nodes or edges is refused, and one already on disk does not break the list', async () => {
  const dir = fresh();
  let st = new CanvasStore(dir);
  await st.load();
  for (const bad of [{ nodes: null, edges: null }, { nodes: {}, edges: null }, { nodes: [], edges: {} }]) {
    await assert.rejects(st.save('main', bad, 0), (e) => e.status === 400);
  }
  fs.writeFileSync(path.join(dir, 'canvases', 'main.json'), JSON.stringify({ revision: 1, savedAt: 1, workspace: { nodes: null, edges: null } }));
  st = new CanvasStore(dir);
  await st.load();
  assert.equal(st.list().canvases[0].nodeCount, 0);
});
