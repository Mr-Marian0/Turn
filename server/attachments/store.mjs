import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isUuid } from '../security.mjs';
import { httpErr } from '../httpError.mjs';
import { clip } from '../sessions/parser.mjs';
import { extractOfficeText } from './office.mjs';

/**
 * Files attached to prompts. Each upload gets its own folder, named by a random id:
 *   <dataDir>/attachments/<id>/<file name>
 *   <dataDir>/attachments/<id>/<file name>.txt   (plain-text copy of Word / Excel / PowerPoint)
 *   <dataDir>/attachments/<id>/meta.json
 * A folder per upload (not per session) because a fork or a new chat has no session id until
 * Claude Code starts it. Nothing here is ever deleted automatically.
 */

export const ATTACHMENT_LIMITS = {
  fileBytes: 30 * 1024 * 1024,
  perMessage: 10,
  /** Images sent inside the message. The API's per-image cap is 5 MB; the browser shrinks larger ones. */
  inlineImageBytes: 5 * 1024 * 1024,
};

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const OFFICE = new Set(['.docx', '.xlsx', '.pptx']);
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** A file name that is safe on every OS and can never point outside its folder. */
export function safeName(raw) {
  let n = String(raw || '').toWellFormed().split(/[\\/]/).pop() || '';
  n = n.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  // meta.json holds our own data; the check ignores case because Windows and macOS do.
  if (!n || n.toLowerCase() === 'meta.json') n = 'file' + (n ? '-' + n : '');
  if (RESERVED.test(n)) n = '_' + n;
  if (n.length > 120) {
    // A cut can end on a space or dot (Windows drops those, so the file is not found again) or halve an emoji.
    const ext = clip(path.extname(n), 16).replace(/[.\s]+$/, '');
    n = clip(n, 120 - ext.length).replace(/[.\s]+$/, '') + ext;
  }
  return n;
}

export function kindOf(name) {
  const ext = path.extname(name).toLowerCase();
  if (IMAGE_TYPES[ext]) return 'image';
  if (ext === '.pdf') return 'pdf';
  if (OFFICE.has(ext)) return 'office';
  return 'file';
}

/** Magic bytes, so a renamed file is not sent to the model as an image it isn't. */
function looksLikeImage(buf, ext) {
  const b = buf.subarray(0, 12);
  if (ext === '.png') return b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG';
  if (ext === '.jpg' || ext === '.jpeg') return b[0] === 0xff && b[1] === 0xd8;
  if (ext === '.gif') return b.toString('latin1', 0, 4) === 'GIF8';
  if (ext === '.webp') return b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
  return false;
}

export class AttachmentStore {
  constructor(dataDir) {
    this.root = path.join(dataDir, 'attachments');
  }

  dirOf(id) {
    if (!isUuid(id)) throw httpErr(400, 'Invalid attachment id.');
    return path.join(this.root, id.toLowerCase());
  }

  async save(rawName, buf) {
    if (!buf.length) throw httpErr(400, 'The file is empty.');
    if (buf.length > ATTACHMENT_LIMITS.fileBytes) throw httpErr(413, `Files can be at most ${ATTACHMENT_LIMITS.fileBytes / 1024 / 1024} MB.`);
    const name = safeName(rawName);
    const ext = path.extname(name).toLowerCase();
    let kind = kindOf(name);
    if (kind === 'image' && !looksLikeImage(buf, ext)) kind = 'file';
    const id = crypto.randomUUID();
    const dir = this.dirOf(id);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, name);
    await fsp.writeFile(file, buf, { flag: 'wx' });

    let textCopy = null;
    if (kind === 'office') {
      try {
        const text = extractOfficeText(buf, ext);
        if (text.trim()) {
          textCopy = name + '.txt';
          await fsp.writeFile(path.join(dir, textCopy), text, { flag: 'wx' });
        }
      } catch {
        // Not a readable Office file: Claude still gets the original and is told so.
      }
    }
    const meta = { id, name, kind, size: buf.length, mime: IMAGE_TYPES[ext] || null, textCopy, createdAt: Date.now() };
    await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta));
    return meta;
  }

  async get(id) {
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(this.dirOf(id), 'meta.json'), 'utf8'));
      return { ...meta, name: safeName(meta.name), dir: this.dirOf(id), path: path.join(this.dirOf(id), safeName(meta.name)) };
    } catch (e) {
      if (e.status) throw e;
      throw httpErr(404, 'That attachment is no longer in the attachments folder.');
    }
  }

  async read(id) {
    const a = await this.get(id);
    return { meta: a, data: await fsp.readFile(a.path) };
  }

  /**
   * Turn a prompt plus attachment ids into what Claude Code receives:
   *  - `content`: the user message (images inline, then the text with a list of attached files)
   *  - `dirs`:    folders to grant read access to (--add-dir), one per attachment
   *  - `list`:    public metadata, shown on the result card
   */
  async forPrompt(ids, prompt) {
    if (ids == null) return { content: prompt, dirs: [], list: [] };
    if (!Array.isArray(ids)) throw httpErr(400, 'Invalid attachments.');
    const unique = [...new Set(ids)];
    if (unique.length > ATTACHMENT_LIMITS.perMessage) throw httpErr(400, `At most ${ATTACHMENT_LIMITS.perMessage} files per message.`);
    if (!unique.length) return { content: prompt, dirs: [], list: [] };

    const blocks = [];
    const lines = [];
    const dirs = [];
    const list = [];
    for (const id of unique) {
      const a = await this.get(id);
      dirs.push(a.dir);
      list.push(publicMeta(a));
      if (a.kind === 'image' && a.size <= ATTACHMENT_LIMITS.inlineImageBytes) {
        const data = await fsp.readFile(a.path);
        blocks.push({ type: 'image', source: { type: 'base64', media_type: a.mime, data: data.toString('base64') } });
        lines.push(`- ${a.path} (image, shown above)`);
      } else if (a.kind === 'office') {
        lines.push(
          a.textCopy
            ? `- ${a.path} (${path.extname(a.name).slice(1).toUpperCase()}). Read the plain-text copy instead: ${path.join(a.dir, a.textCopy)}`
            : `- ${a.path} (${path.extname(a.name).slice(1).toUpperCase()}; no text could be extracted)`,
        );
      } else {
        lines.push(`- ${a.path}${a.kind === 'pdf' ? ' (PDF)' : ''}`);
      }
    }
    const text = `${prompt}\n\n<attached-files>\nThe user attached these files. Read them with the Read tool when they are relevant.\n${lines.join('\n')}\n</attached-files>`;
    return { content: [...blocks, { type: 'text', text }], dirs, list };
  }
}

export const publicMeta = (a) => ({ id: a.id, name: a.name, kind: a.kind, size: a.size });
