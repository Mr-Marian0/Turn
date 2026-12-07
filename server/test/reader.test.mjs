import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readBackward, readForward, readTurnAt } from '../sessions/reader.mjs';
import { buildTurns, classify, newTurn, appendToTurn, finishTurn } from '../sessions/parser.mjs';
import { insideRoot, isUuid, tokenOk, TOKEN } from '../security.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-test-'));
let n = 0;
const user = (text, extra = {}) => JSON.stringify({ type: 'user', uuid: `u${++n}`, cwd: 'C:\\proj', timestamp: new Date().toISOString(), message: { role: 'user', content: text }, ...extra });
const asst = (text, tools = []) =>
  JSON.stringify({ type: 'assistant', uuid: `a${++n}`, cwd: 'C:\\proj', message: { id: `m${n}`, role: 'assistant', content: [...(text ? [{ type: 'text', text }] : []), ...tools.map((t) => ({ type: 'tool_use', id: `t${n}`, name: t, input: { command: 'ls' } }))] } });
const write = (name, lines) => {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, lines.join('\n') + '\n');
  return f;
};

test('classify: real prompts vs meta, tool results and IDE noise', () => {
  assert.equal(classify(JSON.parse(user('hello'))).kind, 'prompt');
  assert.equal(classify(JSON.parse(user('x', { isMeta: true }))).kind, 'meta');
  assert.equal(classify(JSON.parse(user('<ide_opened_file>a.ts</ide_opened_file>'))).kind, 'meta');
  assert.equal(classify(JSON.parse(user('<command-name>/review</command-name><command-args>42</command-args>'))).text, '/review 42');
  const tr = { type: 'user', uuid: 'x', message: { content: [{ type: 'tool_result', tool_use_id: 't', is_error: true }] } };
  assert.equal(classify(tr).kind, 'tool_result');
  assert.equal(classify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'x' }] } }), null);
  assert.equal(classify({ type: 'ai-title', aiTitle: 'T' }).title, 'T');
});

test('readBackward skips malformed lines and pages turn by turn', async () => {
  const f = write('a.jsonl', [
    user('first'), asst('one'),
    '{"type":"user", broken json',
    user('second'), asst('two', ['Bash']),
    '{"type":"api-request","huge":"' + 'x'.repeat(300_000) + '"}',
    user('third'), asst('three'),
    JSON.stringify({ type: 'ai-title', aiTitle: 'My title' }),
  ]);
  const size = fs.statSync(f).size;
  const page1 = await readBackward(f, size, { minPrompts: 2, chunk: 1024 });
  const t1 = buildTurns(page1.entries);
  assert.deepEqual(t1.map((t) => t.prompt).slice(-2), ['second', 'third']);
  assert.equal(t1.at(-1).response, 'three');
  assert.equal(t1.find((t) => t.prompt === 'second').toolCount, 1);
  const first = t1.find((t) => t.prompt === 'second');
  const page2 = await readBackward(f, first.offset, { minPrompts: 2, chunk: 512 });
  const t2 = buildTurns(page2.entries);
  assert.deepEqual(t2.map((t) => t.prompt), ['first']);
  assert.equal(page2.reachedStart, true);
  assert.equal(page1.stats.malformed + page2.stats.malformed >= 1, true);
});

test('readForward never consumes a half-written trailing line', async () => {
  const f = path.join(tmp, 'b.jsonl');
  fs.writeFileSync(f, user('q1') + '\n' + asst('a1') + '\n');
  const s1 = fs.statSync(f).size;
  const partial = asst('a2');
  fs.appendFileSync(f, partial.slice(0, 20)); // writer is mid-line
  const r1 = await readForward(f, 0, fs.statSync(f).size);
  assert.equal(r1.entries.length, 2);
  assert.equal(r1.next, s1);
  fs.appendFileSync(f, partial.slice(20) + '\n');
  const r2 = await readForward(f, r1.next, fs.statSync(f).size);
  assert.equal(r2.entries.length, 1);
  assert.equal(r2.entries[0].text, 'a2');
});

test('appendToTurn de-duplicates re-read entries', () => {
  const p = classify(JSON.parse(user('q')));
  const a = classify(JSON.parse(asst('answer')));
  const t = newTurn(p);
  assert.equal(appendToTurn(t, a), true);
  assert.equal(appendToTurn(t, a), false);
  assert.equal(t.lastText, 'answer');
  assert.equal(t.log.length, 1);
});

test('a very long turn stays bounded, shows its latest steps and the right answer', () => {
  const t = newTurn(classify(JSON.parse(user('q'))));
  for (let i = 0; i < 700; i++) {
    appendToTurn(t, classify(JSON.parse(asst(`note ${i}`))));
    appendToTurn(t, classify(JSON.parse(asst('', ['Bash']))));
  }
  appendToTurn(t, classify(JSON.parse(asst('FINAL ANSWER'))));
  assert.ok(t.log.length <= 400 && t.tools.length <= 200, 'windows are capped');
  const f = finishTurn(t);
  assert.equal(f.response, 'FINAL ANSWER');
  assert.equal(f.toolCount, 700, 'counts every tool call');
  assert.equal(f.steps.at(-1).name, 'Bash', 'latest steps shown, answer not repeated in them');
  assert.ok(f.steps.some((s) => s.text === 'note 699'), 'the last narration line is kept');
  assert.ok(!f.steps.some((s) => s.text === 'note 0'), 'old steps rolled out');
});

test('the token is read from the URL only where allowed (the event stream)', () => {
  const url = new URL(`http://127.0.0.1/api/x?token=${TOKEN}`);
  assert.equal(tokenOk({ headers: {} }, url), false, 'query token refused by default');
  assert.equal(tokenOk({ headers: {} }, url, { allowQuery: true }), true);
  assert.equal(tokenOk({ headers: { 'x-canvas-token': TOKEN } }, new URL('http://127.0.0.1/api/x')), true);
  assert.equal(tokenOk({ headers: { 'x-canvas-token': 'nope' } }, new URL('http://127.0.0.1/api/x')), false);
});

test('path and id validation', () => {
  assert.equal(insideRoot('C:\\root', '..\\etc'), null);
  assert.ok(insideRoot('C:\\root', 'proj\\x.jsonl'));
  assert.equal(isUuid('../../x'), false);
  assert.equal(isUuid('2b2a83f3-41a7-4f64-9fe7-c814ab4ec1ee'), true);
});

test('readTurnAt returns the whole turn starting at an offset, not the one before it', async () => {
  const long = 'L'.repeat(20_000);
  const f = write('turnat.jsonl', [user('first'), asst('reply one'), user('second'), asst('step', ['Bash']), asst(long), user('third'), asst('reply three')]);
  const size = fs.statSync(f).size;
  const all = buildTurns((await readBackward(f, size, { minPrompts: 10 })).entries);
  const second = all.find((t) => t.prompt === 'second');
  // Small chunks force several growing reads.
  const turns = buildTurns(await readTurnAt(f, second.offset, size, { chunk: 64 }));
  assert.equal(turns.length, 1);
  assert.equal(turns[0].id, second.id);
  assert.equal(turns[0].response, long, 'full reply, not a preview');
  assert.equal(turns[0].toolCount, 1);
  const last = all.find((t) => t.prompt === 'third');
  assert.equal(buildTurns(await readTurnAt(f, last.offset, size))[0].response, 'reply three', 'last turn ends at EOF');
  assert.equal(await readTurnAt(f, second.offset + 3, size), null, 'mid-line offset');
  assert.equal(await readTurnAt(f, size, size), null);
  assert.equal(await readTurnAt(f, -1, size), null);
});
