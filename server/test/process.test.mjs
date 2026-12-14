import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Real child processes, but of a fake CLI (see fixtures/fake-claude.mjs), never Claude Code.
process.env.CANVAS_CLAUDE_BIN = 'FAKE-CLAUDE';
process.env.CANVAS_EXIT_GRACE_MS = '1000';
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const realSpawn = cp.spawn;
const launched = [];
cp.spawn = (cmd, args, opts) => {
  if (cmd !== 'FAKE-CLAUDE') return realSpawn(cmd, args, opts);
  const p = realSpawn(process.execPath, [FAKE, ...args], opts);
  launched.push(p);
  return p;
};
syncBuiltinESMExports();
const { RunManager } = await import('../runner/runManager.mjs');

const SID = '11111111-1111-4111-8111-111111111111';
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-proc-cwd-'));
const manager = () =>
  new RunManager({
    index: { get: (id) => (id === SID ? { id, cwd, title: 'T' } : null), knownCwds: () => [cwd], createdByRun: new Map(), page: async () => ({ turns: [] }) },
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-proc-data-')),
  });
const alive = (p) => p.exitCode === null && p.signalCode === null;
async function until(fn, what, ms = 8000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 20))) if (fn()) return;
  assert.fail(`timed out waiting for: ${what}`);
}
const ask = (rm, prompt) => rm.start({ mode: 'resume', sessionId: SID, prompt });

test('a follow-up waits for the previous CLI process of that session to exit', async () => {
  const rm = manager();
  const a = await ask(rm, 'LINGER500');
  await until(() => rm.get(a.id).status === 'done', 'first run to finish');
  const first = launched.at(-1);
  assert.ok(alive(first), 'the first process is still shutting down');
  const b = await ask(rm, 'next');
  assert.ok(!alive(first), 'it has exited before the second one starts');
  await until(() => rm.get(b.id).status === 'done' && !alive(launched.at(-1)), 'second run to finish');
});

test('a CLI that does not exit after its result is closed', async () => {
  const rm = manager();
  const a = await ask(rm, 'NOEXIT');
  await until(() => rm.get(a.id).status === 'done', 'run to finish');
  const p = launched.at(-1);
  try {
    await until(() => !alive(p), 'the process to be closed', 5000);
    assert.equal(rm.get(a.id).status, 'done', 'the finished answer keeps its status');
  } finally {
    p.kill();
  }
});

test('an approval the CLI withdraws is no longer pending', async () => {
  const rm = manager();
  const a = await ask(rm, 'CANCEL');
  await until(() => rm.get(a.id).status === 'awaiting_approval', 'the approval request');
  await until(() => !rm.get(a.id).pending.length, 'the request to be withdrawn', 500);
  assert.equal(rm.get(a.id).status, 'running');
  await until(() => rm.get(a.id).status === 'done' && !alive(launched.at(-1)), 'run to finish');
});

test('the reason the CLI gives for a failure is shown', async () => {
  const rm = manager();
  const a = await ask(rm, 'ERRORS');
  await until(() => rm.get(a.id).status === 'error' && !alive(launched.at(-1)), 'run to fail');
  assert.equal(rm.get(a.id).error, 'No conversation found with session ID: x');
});
