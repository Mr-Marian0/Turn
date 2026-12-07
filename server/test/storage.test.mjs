import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonFile } from '../store/jsonFile.mjs';
import { CanvasStore } from '../store/canvasStore.mjs';

const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-storage-'));

test('a damaged main file never overwrites the last good backup', async () => {
  const dir = fresh();
  const f = new JsonFile(dir, 'x.json', null);
  await f.write({ v: 1 });
  await f.write({ v: 2 }); // .bak = v1, main = v2
  fs.writeFileSync(path.join(dir, 'x.json'), '{broken');

  const g = new JsonFile(dir, 'x.json', null);
  assert.deepEqual(await g.read(), { v: 1 }, 'falls back to .bak');
  await g.write({ v: 3 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'x.json.bak'), 'utf8')), { v: 1 }, 'good backup kept');
  assert.deepEqual(await new JsonFile(dir, 'x.json', null).read(), { v: 3 });

  await g.write({ v: 4 }); // main is good again: normal rotation resumes
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'x.json.bak'), 'utf8')), { v: 3 });
});

test('a fresh JsonFile that never read still checks the main file before backing it up', async () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, 'y.json'), '{broken');
  fs.writeFileSync(path.join(dir, 'y.json.bak'), JSON.stringify({ good: true }));
  await new JsonFile(dir, 'y.json', null).write({ v: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'y.json.bak'), 'utf8')), { good: true });
});

test('a failed write leaves no temp file behind', async () => {
  const dir = fresh();
  const f = new JsonFile(dir, 'z.json', null);
  const circular = {};
  circular.self = circular;
  await assert.rejects(f.write(circular));
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
  await f.write({ ok: true }); // the write chain keeps working after a failure
  assert.deepEqual(await f.read(), { ok: true });
});

test('deleted canvases are pruned to the newest ones', async () => {
  const dir = fresh();
  const st = new CanvasStore(dir);
  await st.load();
  const del = path.join(dir, 'canvases', 'deleted');
  fs.mkdirSync(del, { recursive: true });
  for (let i = 0; i < 5; i++) {
    const p = path.join(del, `old-${i}.json`);
    fs.writeFileSync(p, '{}');
    fs.utimesSync(p, new Date(1000 * (i + 1)), new Date(1000 * (i + 1)));
  }
  await st.pruneDeleted(2);
  assert.deepEqual(fs.readdirSync(del).sort(), ['old-3.json', 'old-4.json']);
});
