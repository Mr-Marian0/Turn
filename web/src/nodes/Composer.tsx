import { useEffect, useRef, useState } from 'react';
import { patchUi, takeComposerText, updateWs, useStore } from '../store';
import { I } from './NodeView';
import type { PermissionMode } from '../types';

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
  onSend: (text: string, mode: PermissionMode) => void;
  onStop?: () => void;
  warning?: string | null;
}) {
  const [text, setText] = useState(() => takeComposerText(props.nodeId)); // a prompt that failed to start comes back
  const ref = useRef<HTMLTextAreaElement>(null);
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

  const send = () => {
    const t = text.trim();
    if (!t || props.busy || props.disabled) return;
    props.onSend(t, mode);
    setText('');
  };

  return (
    <div className="composer" data-nodrag>
      {props.warning && <p className="composer-warn">{props.warning}</p>}
      <textarea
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
        <span className="composer-hint">{props.busy ? 'Claude is working…' : 'Enter to send · Shift+Enter for a new line'}</span>
        {props.busy && props.onStop ? (
          <button className="btn btn--sm btn--stop" onClick={props.onStop}>
            {I.stop} Stop
          </button>
        ) : (
          <button className="btn btn--sm btn--send" disabled={!text.trim() || !!props.disabled || props.busy} onClick={send}>
            {props.sendLabel} {I.send}
          </button>
        )}
      </div>
    </div>
  );
}
