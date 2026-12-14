import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { load } from './load.mjs';

const { Markdown } = await load('ui/Markdown.tsx');
const md = (text) => renderToStaticMarkup(createElement(Markdown, { text })).replace(/^<div class="md ">|<\/div>$/g, '');

test('a code block inside a list item is kept, without its indentation', () => {
  assert.equal(
    md('1. Install:\n   ```bash\n   npm install\n     --force\n   ```\n2. Run'),
    '<ol><li>Install:<pre class="md-code" data-lang="bash"><code>npm install\n  --force</code></pre></li><li>Run</li></ol>',
  );
});

test('continuation lines and paragraphs of a list item are kept', () => {
  assert.equal(md('- one\n  more\n\n  second paragraph\n- two'), '<ul><li>one\nmore<p>second paragraph</p></li><li>two</li></ul>');
});

test('nested lists stay inside their item', () => {
  assert.equal(md('1. a\n  - b\n  - c\n2. d'), '<ol><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ol>');
  assert.equal(md('- a\n\t- b'), '<ul><li>a<ul><li>b</li></ul></li></ul>');
});

test('numbering continues across blank lines and unindented blocks', () => {
  assert.equal(md('1. a\n\n2. b\n\n3. c'), '<ol><li>a</li><li>b</li><li>c</li></ol>');
  assert.equal(md('1. a\n\n```\nx\n```\n\n2. b'), '<ol><li>a</li></ol><pre class="md-code"><code>x</code></pre><ol start="2"><li>b</li></ol>');
});

test('text after a list is not pulled into it', () => {
  assert.equal(md('- a\n\nafter'), '<ul><li>a</li></ul><p>after</p>');
  assert.equal(md('- a\nafter'), '<ul><li>a</li></ul><p>after</p>');
});

test('task lists', () => {
  assert.match(md('- [x] done\n- [ ] open'), /<li class="md-task"><span class="md-check" aria-hidden="true">✓<\/span>done<\/li>/);
});

test('Python-style names are not bold; __real bold__ is', () => {
  assert.equal(md('call __init__ and foo__bar__baz'), '<p>call __init__ and foo__bar__baz</p>');
  assert.equal(md('__Note this__ now'), '<p><strong>Note this</strong> now</p>');
});

test('escaped pipes stay inside their table cell', () => {
  assert.match(md('| a | b |\n|---|---|\n| x \\| y | z |'), /<td>x \| y<\/td><td>z<\/td>/);
});

test('bold text can contain code and italics', () => {
  assert.equal(md('**use `npm ci` *now***'), '<p><strong>use <code>npm ci</code> <em>now</em></strong></p>');
});

test('three backticks inside a line are code, not the start of a block', () => {
  assert.equal(md('```x``` text\nnext'), '<p><code>x</code> text\nnext</p>');
});

test('no word is ever lost, whatever the layout', () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const lead = ['', '', '  ', '   ', '    ', '\t', '      '];
  const mark = ['', '', '', '- ', '1. ', '2) ', '> ', '# ', '- [ ] ', '* '];
  for (let i = 0; i < 1000; i++) {
    const words = [];
    const src = Array.from({ length: 2 + rnd(8) }, (_, j) => {
      if (!rnd(5)) return '';
      if (!rnd(8)) return lead[rnd(lead.length)] + '```';
      words.push(`w${j}w`);
      return lead[rnd(lead.length)] + mark[rnd(mark.length)] + `w${j}w`;
    }).join('\n');
    const html = md(src);
    for (const w of words) assert.ok(html.includes(w), `${w} lost from ${JSON.stringify(src)} -> ${html}`);
  }
});

test('hostile input neither hangs nor crashes the page', () => {
  const t0 = performance.now();
  md('['.repeat(60_000));
  md('**a '.repeat(20_000));
  assert.ok(md('> '.repeat(10_000) + 'deep').includes('deep'));
  assert.ok(md(Array.from({ length: 300 }, (_, i) => '  '.repeat(i) + '- x').join('\n')).includes('x'));
  assert.ok(performance.now() - t0 < 3000, `took ${Math.round(performance.now() - t0)} ms`);
});
