import { useEffect, useRef, useState } from 'react';
import { patchUi, toast, updateWs, useStore } from '../store';
import { I } from './NodeView';
import { api } from '../api';
import { clearDraft, updateDraft, useDraft, type DraftFile } from '../drafts';
import { filesToAttach } from '../paste';
import { AttachmentChip, MAX_FILE_BYTES, MAX_FILES, extLabel, formatSize, openAttachment, prepareImage, uploadName } from '../ui/Attachments';
import type { Attachment, PermissionMode } from '../types';

const MODES: { id: PermissionMode; label: string; hint: string }[] = [
  { id: 'default', label: 'Ask', hint: 'Ask before edits and commands (follows your Claude Code permission settings)' },
  { id: 'acceptEdits', label: 'Accept edits', hint: 'File edits are applied without asking; commands still ask' },
  { id: 'plan', label: 'Plan', hint: 'Read-only planning: no edits or commands' },
  { id: 'auto', label: 'Auto', hint: "Claude Code's auto mode classifier decides what needs approval" },
];

export function Composer(props: {
  nodeId: string;
  placeholder: string;
  busy?: boolean;
  disabled?: string | null;
  sendLabel: string;
  onSend: (text: string, mode: PermissionMode, attachments: Attachment[]) => void;
  onStop?: () => void;
  warning?: string | null;
}) {
  // Kept outside this component: it is unmounted whenever its card is out of view (see drafts.ts).
  const { text, files } = useDraft(props.nodeId);
  const setText = (t: string) => updateDraft(props.nodeId, (d) => ({ ...d, text: t }));
  const setFiles = (fn: (files: DraftFile[]) => DraftFile[]) => updateDraft(props.nodeId, (d) => ({ ...d, files: fn(d.files) }));
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const uploading = files.some((f) => f.status === 'uploading');
  const ready = files.flatMap((f) => (f.status === 'ready' && f.meta ? [f.meta] : []));

  const addFiles = (list: FileList | File[]) => {
    const incoming = [...list];
    if (!incoming.length || props.disabled) return;
    const room = MAX_FILES - files.length;
    if (room <= 0) return toast(`At most ${MAX_FILES} files per message.`, { tone: 'error' });
    if (incoming.length > room) toast(`Only the first ${room} file(s) were added: at most ${MAX_FILES} per message.`, { tone: 'error' });
    for (const file of incoming.slice(0, room)) {
      const key = crypto.randomUUID();
      if (file.size > MAX_FILE_BYTES) {
        setFiles((fs) => [...fs, { key, name: file.name, status: 'error', error: `Larger than ${formatSize(MAX_FILE_BYTES)}` }]);
        continue;
      }
      setFiles((fs) => [...fs, { key, name: file.name || 'pasted image', status: 'uploading' }]);
      (async () => {
        const blob = await prepareImage(file);
        return api.uploadAttachment(blob, uploadName(file, blob));
      })().then(
        (meta) => setFiles((fs) => fs.map((f) => (f.key === key ? { ...f, status: 'ready', meta } : f))),
        (e: any) => setFiles((fs) => fs.map((f) => (f.key === key ? { ...f, status: 'error', error: e?.message || 'Upload failed' } : f))),
      );
    }
  };
  const mode = useStore((s) => s.ws.settings.permissionMode);
  const focusReq = useStore((s) => s.ui.focusComposer === props.nodeId);

  useEffect(() => {
    if (focusReq) {
      ref.current?.focus({ preventScroll: true });
      patchUi({ focusComposer: null });
    }
  }, [focusReq]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = Math.min(el.scrollHeight, 160) + 'px';
  }, [text]);

  const canSend = (!!text.trim() || ready.length > 0) && !uploading && !props.busy && !props.disabled;
  const send = () => {
    if (!canSend) return;
    props.onSend(text.trim(), mode, ready);
    clearDraft(props.nodeId);
  };

  const hasFiles = (e: React.DragEvent) => [...e.dataTransfer.types].includes('Files');

  return (
    <div
      className={`composer ${dragging ? 'is-drop' : ''}`}
      data-nodrag
      onDragEnter={(e) => hasFiles(e) && (e.preventDefault(), setDragging(true))}
      onDragOver={(e) => hasFiles(e) && (e.preventDefault(), e.stopPropagation())}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDragging(false)}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setDragging(false);
        addFiles(e.dataTransfer.files);
      }}
    >
      {props.warning && <p className="composer-warn">{props.warning}</p>}
      {files.length > 0 && (
        <div className="att-list">
          {files.map((f) =>
            f.status === 'ready' && f.meta ? (
              <AttachmentChip
                key={f.key}
                a={f.meta}
                onOpen={() => openAttachment(f.meta!, ready)}
                onRemove={() => setFiles((fs) => fs.filter((x) => x.key !== f.key))}
              />
            ) : (
              <span key={f.key} className={`att att--${f.status}`} title={f.error || 'Uploading…'}>
                <span className="att-main">
                  <span className="att-icon"><span className={`att-ext ${f.status === 'uploading' ? 'att-ext--loading' : ''}`}>{f.status === 'error' ? '!' : extLabel(f.name)}</span></span>
                  <span className="att-text">
                    <span className="att-name">{f.name}</span>
                    <span className="att-size">{f.status === 'error' ? f.error : 'Uploading…'}</span>
                  </span>
                </span>
                <button type="button" className="att-x" onClick={() => setFiles((fs) => fs.filter((x) => x.key !== f.key))} aria-label={`Remove ${f.name}`}>×</button>
              </span>
            ),
          )}
        </div>
      )}
      {dragging && <div className="composer-drop" aria-hidden>Drop files to attach</div>}
      <textarea
        onPaste={(e) => {
          const pasted = filesToAttach(e.clipboardData);
          if (pasted.length) {
            e.preventDefault();
            addFiles(pasted);
          }
        }}
        ref={ref}
        value={text}
        rows={1}
        placeholder={props.disabled || props.placeholder}
        disabled={!!props.disabled}
        aria-label={props.placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="composer-bar">
        <select
          className="mode-select"
          value={mode}
          aria-label="Permission mode"
          title={MODES.find((m) => m.id === mode)?.hint}
          onChange={(e) => updateWs((ws) => ({ ...ws, settings: { ...ws.settings, permissionMode: e.target.value as PermissionMode } }))}
        >
          {MODES.map((m) => (
            <option key={m.id} value={m.id} title={m.hint}>
              {m.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn--sm btn--ghost attach-btn"
          onClick={() => picker.current?.click()}
          disabled={!!props.disabled || files.length >= MAX_FILES}
          aria-label="Attach files"
          title="Attach photos or files (or paste / drop them here)"
        >
          <svg viewBox="0 0 16 16" aria-hidden><path d="M13.5 7.5 8 13a3.5 3.5 0 0 1-5-5l5.8-5.8a2.3 2.3 0 0 1 3.3 3.3L6.4 11.2a1.2 1.2 0 0 1-1.7-1.7L9.8 4.4" /></svg>
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <span className="composer-hint">{props.busy ? 'Claude is working…' : uploading ? 'Uploading…' : 'Enter to send · Shift+Enter for a new line'}</span>
        {props.busy && props.onStop ? (
          <button className="btn btn--sm btn--stop" onClick={props.onStop}>
            {I.stop} Stop
          </button>
        ) : (
          <button className="btn btn--sm btn--send" disabled={!canSend} onClick={send}>
            {props.sendLabel} {I.send}
          </button>
        )}
      </div>
    </div>
  );
}
