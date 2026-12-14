import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheControl } from '../static.mjs';

test('only files with a content hash in their name are cached for good', () => {
  assert.match(cacheControl('/assets/index-B1x2Y3z4.js'), /immutable/);
  assert.equal(cacheControl('/turn-logo.svg'), 'no-cache');
  assert.equal(cacheControl('/theme-init.js'), 'no-cache');
  assert.equal(cacheControl('/index.html'), 'no-store');
});
