import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { CHATS_DIR, CHAT_DISALLOWED_TOOLS } from '../config.mjs';
import { isChatDir, chatArgs } from '../runner/runManager.mjs';

test('isChatDir matches only the chats folder', () => {
  assert.equal(isChatDir(CHATS_DIR), true);
  assert.equal(isChatDir(CHATS_DIR + path.sep), true);
  if (process.platform === 'win32') assert.equal(isChatDir(CHATS_DIR.toUpperCase()), true);
  assert.equal(isChatDir(path.join(CHATS_DIR, 'sub')), false);
  assert.equal(isChatDir(path.dirname(CHATS_DIR)), false);
  assert.equal(isChatDir(''), false);
  assert.equal(isChatDir(undefined), false);
});

test('chatArgs blocks edits and shell, and closes the variadic tool list with a flag', () => {
  const a = chatArgs();
  assert.equal(a[0], '--disallowedTools');
  for (const t of ['Bash', 'PowerShell', 'Edit', 'Write']) assert.ok(CHAT_DISALLOWED_TOOLS.includes(t) && a.includes(t));
  const i = a.indexOf('--append-system-prompt');
  assert.equal(i, CHAT_DISALLOWED_TOOLS.length + 1);
  assert.match(a[i + 1], /not a software project/);
  assert.equal(a.length, i + 2);
});
