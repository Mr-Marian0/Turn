import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-index-'));
process.env.CLAUDE_CONFIG_DIR = home;
process.env.CANVAS_CLAUDE_BIN = path.join(os.tmpdir(), 'no-such-claude-binary-for-tests');
const { SessionIndex } = await import('../sessions/index.mjs');
const { RunManager } = await import('../runner/runManager.mjs');

const folderOf = (cwd) => path.join(home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const line = (type, text, cwd) => JSON.stringify({ type, uuid: uuid(), cwd, message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] } }) + '\n';
function write(project, id, ...lines) {
  fs.mkdirSync(folderOf(project), { recursive: true });
  const file = path.join(folderOf(project), `${id}.jsonl`);
  fs.appendFileSync(file, lines.join(''));
  return file;
}
/** Where a run would start, without launching anything. */
const runFrom = async (index, req) => {
  const rm = new RunManager({ index, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-index-data-')) });
  rm.spawn = () => {};
  return (await rm.start({ prompt: 'x', ...req })).cwd;
};

test('a session that moved into a subfolder is continued and forked from its project folder', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas proj.x-'));
  const sub = path.join(project, 'web', 'src');
  fs.mkdirSync(sub, { recursive: true });
  const id = uuid();
  write(project, id, line('user', 'hi', project), line('assistant', 'a', sub));
  const index = new SessionIndex();
  await index.rescan();
  assert.equal(await runFrom(index, { mode: 'resume', sessionId: id }), project);
  assert.equal(await runFrom(index, { mode: 'fork', sourceSessionId: id }), project);
});

test('a session that moved to an unrelated folder is continued from its project folder', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-proj-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-other-'));
  const index = new SessionIndex();
  const loaded = uuid();
  write(project, loaded, line('user', 'hi', project), line('assistant', 'a', other));
  const followed = uuid();
  const file = write(project, followed, line('user', 'hi', project));
  await index.rescan();
  fs.appendFileSync(file, line('assistant', 'a', other));
  await index.rescan();
  for (const id of [loaded, followed]) assert.equal(await runFrom(index, { mode: 'resume', sessionId: id }), project);
});

test('a session indexed before its first prompt gets that prompt as its title', async () => {
  const id = uuid();
  const file = write('C:\\t', id, JSON.stringify({ type: 'mode', cwd: 'C:\\t' }) + '\n');
  const index = new SessionIndex();
  await index.rescan();
  assert.equal(index.publicSummary(index.get(id)).title, 'Untitled session');
  fs.appendFileSync(file, line('user', 'Plan my week', 'C:\\t'));
  await index.rescan();
  assert.equal(index.publicSummary(index.get(id)).title, 'Plan my week');
});

test('a session created while a rescan runs stays listed; a deleted one goes', async () => {
  const gone = uuid();
  const goneFile = write('C:\\race', gone, line('user', 'old', 'C:\\race'));
  const index = new SessionIndex();
  await index.rescan();
  fs.rmSync(goneFile);
  write('C:\\race', uuid(), line('user', 'trigger', 'C:\\race'));
  const created = uuid();
  const refresh = index.refreshFile.bind(index);
  let done = false;
  index.refreshFile = async (file) => {
    if (!done && file.includes('race')) {
      done = true; // the rescan has already listed this folder; now the watcher reports a new file in it
      await refresh(write('C:\\race', created, line('user', 'new', 'C:\\race')));
    }
    return refresh(file);
  };
  const removed = [];
  index.on('removed', (id) => removed.push(id));
  await index.rescan();
  assert.ok(index.get(created));
  assert.deepEqual(removed, [gone]);
});
