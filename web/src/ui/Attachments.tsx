import { useEffect, useState, useSyncExternalStore } from 'react';
import { api } from '../api';
import { toast } from '../store';
import type { Attachment } from '../types';

export const MAX_FILE_BYTES = 30 * 1024 * 1024; // matches the service's limit
export const MAX_FILES = 10;

export function formatSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

const EXT_LABEL: Record<string, string> = { pdf: 'PDF', docx: 'DOC', doc: 'DOC', xlsx: 'XLS', xls: 'XLS', csv: 'CSV', pptx: 'PPT', txt: 'TXT', md: 'MD', zip: 'ZIP', json: 'JSON' };
export const extLabel = (name: string) => {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return EXT_LABEL[ext] || (ext && ext.length <= 4 ? ext.toUpperCase() : 'FILE');
};

/**
 * Photos are shrunk in the browser before upload: Claude scales anything past ~1568 px down anyway,
 * and an image sent inside a message must stay under 5 MB. GIFs are left alone (they may be animated).
 */
const LONG_SIDE = 1568;
const TARGET_BYTES = 3.5 * 1024 * 1024;
export async function prepareImage(file: File): Promise<Blob> {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return file;
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    return file; // not decodable here: send as is, the service checks it
  }
  const scale = Math.min(1, LONG_SIDE / Math.max(bmp.width, bmp.height));
  if (scale === 1 && file.size <= TARGET_BYTES) return (bmp.close(), file);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const encode = (type: string, q?: number) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, q));
  let out = await encode(file.type, 0.9);
  if (!out || out.size > TARGET_BYTES) out = await encode('image/jpeg', 0.85);
  return out || file;
}

/** Name for the stored file. A shrunk PNG that had to become JPEG gets the right extension. */
export function uploadName(file: File, blob: Blob) {
  const base = file.name || `pasted-image-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
  if (blob !== file && blob.type === 'image/jpeg' && !/\.jpe?g$/i.test(base)) return base.replace(/\.[^.]+$/, '') + '.jpg';
  return base;
}

/** Thumbnail of a stored image (fetched with the token, shown from a blob: URL). */
export function Thumb({ id, alt }: { id: string; alt: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let url: string | null = null;
    let live = true;
    api.attachmentBlob(id).then(
      (b) => {
        if (!live) return;
        url = URL.createObjectURL(b);
        setSrc(url);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id]);
  if (failed) return <span className="att-ext">IMG</span>;
  return src ? <img src={src} alt={alt} draggable={false} /> : <span className="att-ext att-ext--loading" />;
}

async function reveal(a: Attachment) {
  try {
    const r = await api.revealAttachment(a.id);
    toast(`Opened the folder: ${r.folder}`);
  } catch (e: any) {
    toast(e?.message || 'Could not open the folder.', { tone: 'error' });
  }
}

// ---------------- preview window ----------------
// Kept outside the canvas store: it is view state only, never saved with a canvas.
type PreviewState = { items: Attachment[]; index: number } | null;
let preview: PreviewState = null;
const previewListeners = new Set<() => void>();
const setPreview = (p: PreviewState) => {
  preview = p;
  previewListeners.forEach((l) => l());
};
export const openPreview = (items: Attachment[], index = 0) => items.length && setPreview({ items, index: Math.min(Math.max(index, 0), items.length - 1) });
export const closePreview = () => setPreview(null);
const usePreview = () => useSyncExternalStore((l) => (previewListeners.add(l), () => previewListeners.delete(l)), () => preview);

/**
 * Clicking a file: photos open in the preview window; any other type can't be shown inside Turn,
 * so a message says so and offers its folder, where it opens in the usual app.
 */
export function openAttachment(a: Attachment, siblings: Attachment[] = [a]) {
  if (a.kind === 'image') {
    const images = siblings.filter((x) => x.kind === 'image');
    openPreview(images, images.findIndex((x) => x.id === a.id));
    return;
  }
  toast(`${extLabel(a.name)} files can't be previewed in Turn. Open the folder to view “${a.name}”.`, {
    action: { label: 'Open folder', run: () => void reveal(a) },
  });
}

type View = { type: 'loading' } | { type: 'error'; message: string } | { type: 'image'; url: string };

function useImageView(a: Attachment) {
  const [view, setView] = useState<View>({ type: 'loading' });
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    setView({ type: 'loading' });
    api.attachmentBlob(a.id).then(
      (blob) => {
        if (!live) return;
        url = URL.createObjectURL(blob);
        setView({ type: 'image', url });
      },
      (e: any) => live && setView({ type: 'error', message: e?.message || 'Could not load the image.' }),
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [a.id]);
  return view;
}

/** Full-window preview of an attached file. Mounted once in App. */
export function PreviewHost() {
  const p = usePreview();
  if (!p) return null;
  return <PreviewWindow key={p.items[p.index].id} items={p.items} index={p.index} />;
}

function PreviewWindow({ items, index }: { items: Attachment[]; index: number }) {
  const a = items[index];
  const view = useImageView(a);
  const go = (d: number) => openPreview(items, (index + d + items.length) % items.length);

  useEffect(() => {
    // Capture phase: while the preview is open, canvas shortcuts (Delete, F, L…) must not fire behind it.
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Escape') closePreview();
      else if (items.length > 1 && e.key === 'ArrowRight') go(1);
      else if (items.length > 1 && e.key === 'ArrowLeft') go(-1);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  return (
    <div className="preview-scrim" onPointerDown={(e) => e.target === e.currentTarget && closePreview()} onWheel={(e) => e.stopPropagation()}>
      <div className="preview" role="dialog" aria-modal="true" aria-label={`Preview of ${a.name}`}>
        <div className="preview-head">
          <span className="att-ext">{extLabel(a.name)}</span>
          <div className="preview-title">
            <strong title={a.name}>{a.name}</strong>
            <small>
              {formatSize(a.size)}
              {items.length > 1 ? ` · ${index + 1} of ${items.length}` : ''}
            </small>
          </div>
          {items.length > 1 && (
            <>
              <button className="btn btn--sm btn--ghost" onClick={() => go(-1)} aria-label="Previous file">‹</button>
              <button className="btn btn--sm btn--ghost" onClick={() => go(1)} aria-label="Next file">›</button>
            </>
          )}
          <button className="btn btn--sm" onClick={() => void reveal(a)}>Show in folder</button>
          {view.type === 'image' && (
            <a className="btn btn--sm" href={view.url} download={a.name}>
              Download
            </a>
          )}
          <button className="icon-btn" onClick={closePreview} aria-label="Close preview">×</button>
        </div>
        <div className={`preview-body preview-body--${view.type}`}>
          {view.type === 'loading' && <span className="att-ext--loading" aria-label="Loading" />}
          {view.type === 'error' && <p className="empty-note">{view.message}</p>}
          {view.type === 'image' && <img src={view.url} alt={a.name} />}
        </div>
      </div>
    </div>
  );
}

/** One attached file: a thumbnail for images, a type badge for anything else. */
export function AttachmentChip({ a, onRemove, onOpen }: { a: Attachment; onRemove?: () => void; onOpen?: () => void }) {
  return (
    <span className={`att att--${a.kind}`} title={`${a.name} · ${formatSize(a.size)} · ${a.kind === 'image' ? 'click to preview' : 'click to open its folder'}`}>
      <button type="button" className="att-main" onClick={onOpen ?? (() => openAttachment(a))}>
        <span className="att-icon">{a.kind === 'image' ? <Thumb id={a.id} alt={a.name} /> : <span className="att-ext">{extLabel(a.name)}</span>}</span>
        <span className="att-text">
          <span className="att-name">{a.name}</span>
          <span className="att-size">{formatSize(a.size)}</span>
        </span>
      </button>
      {onRemove && (
        <button type="button" className="att-x" onClick={onRemove} aria-label={`Remove ${a.name}`}>
          ×
        </button>
      )}
    </span>
  );
}

export function AttachmentList({ items }: { items?: Attachment[] }) {
  if (!items?.length) return null;
  return (
    <div className="att-list att-list--sent">
      {items.map((a, i) => (
        <AttachmentChip key={a.id} a={a} onOpen={() => openAttachment(a, items)} />
      ))}
    </div>
  );
}
