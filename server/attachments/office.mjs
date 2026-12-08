import zlib from 'node:zlib';

/**
 * Plain text from .docx / .xlsx / .pptx, which are ZIP archives of XML. Claude Code's Read tool
 * cannot open them, and chat mode has no shell to convert them, so the server keeps a text copy.
 * No dependencies: a small ZIP central-directory reader plus zlib.
 */

const MAX_ENTRY_BYTES = 64 * 1024 * 1024; // guards against zip bombs
const MAX_TEXT_CHARS = 2_000_000;

export function readZip(buf) {
  // End of central directory: the last 22+ bytes, signature 0x06054b50.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a ZIP file.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Damaged ZIP directory.');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.set(name, { method, compSize, size, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: [...entries.keys()],
    read(name) {
      const e = entries.get(name);
      if (!e) return null;
      if (e.size > MAX_ENTRY_BYTES) throw new Error('ZIP entry too large.');
      const lp = e.local;
      if (buf.readUInt32LE(lp) !== 0x04034b50) throw new Error('Damaged ZIP entry.');
      const start = lp + 30 + buf.readUInt16LE(lp + 26) + buf.readUInt16LE(lp + 28);
      const raw = buf.subarray(start, start + e.compSize);
      if (e.method === 0) return raw.toString('utf8');
      if (e.method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES }).toString('utf8');
      throw new Error('Unsupported ZIP compression.');
    },
  };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeXml(s) {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const byNumber = (a, b) => (Number(a.match(/(\d+)\.xml$/)?.[1]) || 0) - (Number(b.match(/(\d+)\.xml$/)?.[1]) || 0);

function docxText(xml) {
  return decodeXml(
    xml
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<w:(br|cr)\b[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<\/w:tc>/g, '\t')
      .replace(/<[^>]+>/g, ''),
  );
}

function xlsxText(zip) {
  const shared = [];
  const ss = zip.read('xl/sharedStrings.xml');
  if (ss) for (const si of ss.match(/<si\b[\s\S]*?<\/si>/g) || []) shared.push(decodeXml((si.match(/<t\b[^>]*>[\s\S]*?<\/t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('')));
  const names = [];
  const wb = zip.read('xl/workbook.xml');
  if (wb) for (const m of wb.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)) names.push(decodeXml(m[1]));
  const sheets = zip.names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort(byNumber);
  const out = [];
  sheets.forEach((s, i) => {
    out.push(`# Sheet: ${names[i] || `Sheet ${i + 1}`}`);
    for (const row of zip.read(s).match(/<row\b[\s\S]*?<\/row>/g) || []) {
      const cells = [];
      for (const c of row.match(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) || []) {
        const type = c.match(/\bt="([^"]+)"/)?.[1];
        const v = c.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let val = '';
        if (type === 's' && v != null) val = shared[Number(v)] ?? '';
        else if (type === 'inlineStr') val = decodeXml((c.match(/<t\b[^>]*>([\s\S]*?)<\/t>/) || [])[1] || '');
        else if (v != null) val = decodeXml(v);
        cells.push(/[",\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val);
      }
      out.push(cells.join(','));
    }
    out.push('');
  });
  return out.join('\n');
}

function pptxText(zip) {
  const slides = zip.names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber);
  return slides
    .map((s, i) => {
      const paras = (zip.read(s).match(/<a:p\b[\s\S]*?<\/a:p>/g) || []).map((p) => decodeXml((p.match(/<a:t>([\s\S]*?)<\/a:t>/g) || []).map((t) => t.slice(5, -6)).join(''))).filter(Boolean);
      return `# Slide ${i + 1}\n${paras.join('\n')}`;
    })
    .join('\n\n');
}

export function extractOfficeText(buf, ext) {
  const zip = readZip(buf);
  let text;
  if (ext === '.docx') {
    const parts = ['word/document.xml', ...zip.names.filter((n) => /^word\/(footnotes|endnotes)\.xml$/.test(n))];
    text = parts.map((n) => zip.read(n)).filter(Boolean).map(docxText).join('\n');
  } else if (ext === '.xlsx') text = xlsxText(zip);
  else if (ext === '.pptx') text = pptxText(zip);
  else throw new Error('Unsupported type.');
  return text.replace(/\n{3,}/g, '\n\n').slice(0, MAX_TEXT_CHARS);
}
