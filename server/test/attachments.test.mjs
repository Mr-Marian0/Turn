import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

process.env.CANVAS_CLAUDE_BIN = path.join(os.tmpdir(), 'no-such-claude-binary-for-tests');
const { AttachmentStore, safeName } = await import('../attachments/store.mjs');
const { extractOfficeText } = await import('../attachments/office.mjs');
const { RunManager } = await import('../runner/runManager.mjs');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

/** Minimal ZIP writer (CRCs left at 0: the reader does not check them). */
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text, deflate] of files) {
    const raw = Buffer.from(text, 'utf8');
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const n = Buffer.from(name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data);
    central.push(ch, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

test('file names cannot escape their folder or use reserved names', () => {
  assert.equal(safeName('..\\..\\evil.txt'), 'evil.txt');
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName('a<b>:c?.png'), 'a_b__c_.png');
  assert.equal(safeName('CON.txt'), '_CON.txt');
  assert.equal(safeName('...'), 'file');
  assert.equal(safeName('meta.json'), 'file-meta.json');
  assert.ok(safeName('x'.repeat(300) + '.pdf').endsWith('.pdf'));
  assert.ok(safeName('x'.repeat(300) + '.pdf').length <= 120);
});

test('an upload is stored in its own folder, and a fake image is not treated as one', async () => {
  const store = new AttachmentStore(tmp('att-data-'));
  const img = await store.save('shot.png', PNG);
  assert.equal(img.kind, 'image');
  assert.equal(img.mime, 'image/png');
  const fake = await store.save('notreally.png', Buffer.from('hello'));
  assert.equal(fake.kind, 'file');
  const got = await store.get(img.id);
  assert.equal(fs.readFileSync(got.path).length, PNG.length);
  assert.equal(path.dirname(got.path), got.dir);
  await assert.rejects(store.get('not-a-uuid'), (e) => e.status === 400);
  await assert.rejects(store.get('33333333-3333-4333-8333-333333333333'), (e) => e.status === 404);
  await assert.rejects(store.save('empty.txt', Buffer.alloc(0)), (e) => e.status === 400);
});

test('images go inside the message; other files are listed with their paths', async () => {
  const store = new AttachmentStore(tmp('att-data-'));
  const img = await store.save('shot.png', PNG);
  const csv = await store.save('data.csv', Buffer.from('a,b\n1,2\n'));
  const out = await store.forPrompt([img.id, csv.id, img.id], 'What is this?');
  assert.equal(out.dirs.length, 2, 'duplicates are dropped');
  assert.equal(out.content[0].type, 'image');
  assert.equal(out.content[0].source.media_type, 'image/png');
  const text = out.content.at(-1).text;
  assert.ok(text.startsWith('What is this?'));
  assert.ok(text.includes(path.join(out.dirs[1], 'data.csv')));
  assert.deepEqual(out.list.map((a) => a.name), ['shot.png', 'data.csv']);
  assert.equal((await store.forPrompt(undefined, 'plain')).content, 'plain');
  await assert.rejects(store.forPrompt(Array.from({ length: 11 }, () => img.id).map((_, i) => `${i}`.padStart(8, '0') + '-0000-4000-8000-000000000000'), 'x'), (e) => e.status === 400);
});

test('Word, Excel and PowerPoint files get a plain-text copy', async () => {
  const docx = zip([['word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t><w:tab/><w:t>line</w:t></w:r></w:p></w:body></w:document>', true]]);
  assert.equal(extractOfficeText(docx, '.docx').trim(), 'Hello & welcome\nSecond\tline');

  const xlsx = zip([
    ['xl/workbook.xml', '<workbook><sheets><sheet name="Budget" sheetId="1"/></sheets></workbook>'],
    ['xl/sharedStrings.xml', '<sst><si><t>Item</t></si><si><t>Cost, total</t></si></sst>', true],
    ['xl/worksheets/sheet1.xml', '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Rent</t></is></c><c r="B2"><v>1200</v></c></row></sheetData></worksheet>'],
  ]);
  assert.equal(extractOfficeText(xlsx, '.xlsx').trim(), '# Sheet: Budget\nItem,"Cost, total"\nRent,1200');

  const pptx = zip([
    ['ppt/slides/slide2.xml', '<p:sld><a:p><a:r><a:t>Second slide</a:t></a:r></a:p></p:sld>'],
    ['ppt/slides/slide1.xml', '<p:sld><a:p><a:r><a:t>Title</a:t></a:r></a:p></p:sld>'],
  ]);
  assert.equal(extractOfficeText(pptx, '.pptx'), '# Slide 1\nTitle\n\n# Slide 2\nSecond slide');

  const store = new AttachmentStore(tmp('att-data-'));
  const a = await store.save('report.docx', docx);
  assert.equal(a.kind, 'office');
  assert.equal(a.textCopy, 'report.docx.txt');
  const out = await store.forPrompt([a.id], 'Summarize');
  assert.ok(out.content.at(-1).text.includes('report.docx.txt'));

  const broken = await store.save('broken.docx', Buffer.from('not a zip'));
  assert.equal(broken.textCopy, null, 'an unreadable Office file is still stored');
});

test('a run with attachments grants each file folder and sends the files with the prompt', async () => {
  const dataDir = tmp('att-runs-data-');
  const cwd = tmp('att-runs-cwd-');
  const rm = new RunManager({ index: { get: () => null, knownCwds: () => [cwd], createdByRun: new Map(), page: async () => ({ turns: [] }) }, dataDir });
  const spawned = [];
  rm.spawn = (run, args, content) => spawned.push({ run, args, content });
  const img = await rm.attachments.save('shot.png', PNG);
  const snap = await rm.start({ mode: 'new', cwd, prompt: '', attachments: [img.id] });
  const { args, content } = spawned[0];
  assert.equal(args[args.indexOf('--add-dir') + 1], path.join(dataDir, 'attachments', img.id));
  assert.equal(content[0].type, 'image');
  assert.ok(content.at(-1).text.startsWith('Please look at the attached file(s).'));
  assert.deepEqual(snap.attachments.map((a) => a.id), [img.id]);
  await assert.rejects(rm.start({ mode: 'new', cwd, prompt: 'x', attachments: ['33333333-3333-4333-8333-333333333333'] }), (e) => e.status === 404);
  assert.equal(rm.reserving, 0, 'a refused start releases its slot');
});

test('every stored file name survives saving and reading back', async () => {
  assert.equal(safeName('META.JSON'), 'file-META.JSON');
  const store = new AttachmentStore(tmp('att-data-'));
  const names = ['META.JSON', 'a'.repeat(115) + ' '.repeat(20) + 'b.txt', 'a'.repeat(119) + ' b', 'a'.repeat(115) + '😀😀😀.txt', 'x'.repeat(119) + '😀', 'con.' + 'x'.repeat(200), 'lone \ud83d.txt', 'n.' + 'e'.repeat(14) + ' ' + 'f'.repeat(150)];
  for (const raw of names) {
    const name = safeName(raw);
    assert.equal(safeName(name), name, `stable: ${raw.slice(0, 20)}`);
    assert.ok(name.length <= 120 && name.isWellFormed() && !/[. ]$/.test(name), name);
    const { id } = await store.save(raw, Buffer.from('content'));
    assert.equal((await store.read(id)).data.toString(), 'content');
  }
});

const sheet = (rows) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;
const str = (ref, t) => `<c r="${ref}" t="inlineStr"><is><t>${t}</t></is></c>`;

test('Excel: blank cells keep the columns lined up', () => {
  const x = zip([
    ['xl/workbook.xml', '<workbook><sheets><sheet name="S" sheetId="1"/></sheets></workbook>'],
    ['xl/worksheets/sheet1.xml', sheet(`<row r="1">${str('A1', 'Name')}${str('B1', 'Phone')}${str('C1', 'Balance')}</row><row r="2">${str('A2', 'Ana')}<c r="C2"><v>500</v></c></row><row r="3"><c r="AB3"><v>7</v></c></row>`)],
  ]);
  assert.equal(extractOfficeText(x, '.xlsx').trim(), `# Sheet: S\nName,Phone,Balance\nAna,,500\n${','.repeat(27)}7`);
});

test('Excel: sheet names follow the workbook, not the file order', () => {
  const x = zip([
    ['xl/workbook.xml', '<workbook><sheets><sheet name="Chart" sheetId="3" r:id="rId3"/><sheet name="Budget" sheetId="2" r:id="rId2"/><sheet name="Notes" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Type="t/worksheet" Target="worksheets/sheet1.xml"/><Relationship Target="/xl/worksheets/sheet2.xml" Id="rId2"/><Relationship Id="rId3" Target="chartsheets/sheet1.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', sheet(`<row r="1">${str('A1', 'note')}</row>`)],
    ['xl/worksheets/sheet2.xml', sheet(`<row r="1">${str('A1', 'money')}</row>`)],
  ]);
  assert.equal(extractOfficeText(x, '.xlsx').trim(), '# Sheet: Budget\nmoney\n\n# Sheet: Notes\nnote');
});
