import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './load.mjs';

// The few browser globals these modules touch.
const storage = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k) };
};
globalThis.sessionStorage = storage();
const visibility = new Set();
globalThis.document = { hidden: false, querySelector: () => null, addEventListener: (_, fn) => visibility.add(fn), removeEventListener: (_, fn) => visibility.delete(fn) };
const setHidden = (h) => {
  document.hidden = h;
  for (const fn of [...visibility]) fn();
};

const file = { id: 'a1', name: 'x.png', kind: 'image', size: 3 };
const ready = { key: 'k', name: 'x.png', status: 'ready', meta: file };
const uploading = { key: 'u', name: 'y', status: 'uploading' };

test('an unsent prompt outlives the box it was typed in', async () => {
  const { getDraft, updateDraft } = await load('drafts.ts');
  updateDraft('n1', (d) => ({ ...d, text: 'unsent words' }));
  updateDraft('n1', (d) => ({ ...d, files: [ready, uploading] }));
  assert.equal(getDraft('n1').text, 'unsent words');
  assert.equal(getDraft('n1').files.length, 2);
  assert.equal(getDraft('n2').text, '', 'each box has its own');
  assert.equal(getDraft('n2'), getDraft('n2'), 'stable reference for React');
});

test('an unsent prompt survives a page reload, and is gone once sent', async () => {
  const { updateDraft, clearDraft, readStoredDraft } = await load('drafts.ts');
  updateDraft('n3', () => ({ text: 'hello', files: [ready, uploading] }));
  const back = readStoredDraft('n3');
  assert.equal(back.text, 'hello');
  assert.deepEqual(back.files.map((f) => f.meta), [file], 'finished uploads only');
  clearDraft('n3');
  assert.equal(readStoredDraft('n3').text, '');
});

test('pasting cells from Excel pastes the text, not a picture of it', async () => {
  const { filesToAttach } = await load('paste.ts');
  const clip = (text, ...names) => ({ files: names.map((name) => ({ name })), getData: (t) => (t === 'text/plain' ? text : '') });
  assert.equal(filesToAttach(clip('A\tB\n1\t2', 'image.png')).length, 0);
  assert.equal(filesToAttach(clip('', 'image.png')).length, 1, 'a screenshot');
  assert.equal(filesToAttach(clip('plain text')).length, 0);
  assert.equal(filesToAttach(clip('a.pdf\nb.pdf', 'a.pdf', 'b.pdf')).length, 2, 'copied files whose names come along as text');
});

const ms = (s) => 1_000_000_000_000 + s * 1000;
const turn = (o) => ({ offset: 0, prompt: 'p', response: '', truncated: false, steps: [], tools: [], toolCount: 0, toolErrors: 0, ...o });

test('a finished card without content gets its answer from the transcript', async () => {
  const { findTurn, turnBlocks, needsAnswer } = await load('backfill.ts');
  const card = { ownerId: 'o', sessionId: 's', prompt: 'p', status: 'done', blocks: [], startedAt: ms(100), endedAt: ms(130) };
  assert.ok(needsAnswer(card));
  assert.ok(!needsAnswer({ ...card, blocks: [{ type: 'text', text: 'x' }] }));
  assert.ok(!needsAnswer({ ...card, status: 'running' }));
  assert.ok(!needsAnswer({ ...card, transcriptChecked: true }));
  const at = (s) => new Date(ms(s)).toISOString();
  const before = turn({ id: 'before', startedAt: at(50) });
  const mine = turn({ id: 'mine', startedAt: at(101), response: 'the answer', steps: [{ type: 'tool', name: 'Read', summary: 'f' }] });
  const after = turn({ id: 'after', startedAt: at(200) });
  assert.equal(findTurn([before, mine, after], card).id, 'mine');
  assert.equal(findTurn([before, after], card), undefined, "never another question's answer");
  assert.equal(findTurn([{ ...after, prompt: 'something else' }], { ...card, endedAt: null }), undefined, 'no end time: the question must match');
  assert.equal(findTurn([after], { ...card, endedAt: null }).id, 'after');
  const blocks = turnBlocks(mine);
  assert.deepEqual(blocks.map((b) => b.type), ['tool', 'text']);
  assert.equal(blocks[1].text, 'the answer');
});

test('a hidden tab gives up its event stream and reconnects when shown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const streams = [];
  globalThis.EventSource = class {
    constructor() {
      this.open = true;
      streams.push(this);
    }
    addEventListener() {}
    close() {
      this.open = false;
    }
  };
  const openCount = () => streams.filter((s) => s.open).length;
  const { connectEvents } = await load('api.ts');
  const states = [];
  const stop = connectEvents({}, (c) => states.push(c));
  assert.equal(openCount(), 1);
  setHidden(true);
  t.mock.timers.tick(1000);
  setHidden(false);
  t.mock.timers.tick(60_000);
  assert.equal(streams.length, 1, 'a short look at another tab changes nothing');
  setHidden(true);
  t.mock.timers.tick(60_000);
  assert.equal(openCount(), 0);
  assert.deepEqual(states, [], 'pausing is not reported as a lost connection');
  setHidden(false);
  assert.equal(openCount(), 1);
  stop();
  assert.equal(openCount(), 0);
  setHidden(true);
  const stopBackground = connectEvents({}, () => {});
  assert.equal(openCount(), 0, 'a tab opened in the background waits until it is shown');
  setHidden(false);
  assert.equal(openCount(), 1);
  stopBackground();
});
