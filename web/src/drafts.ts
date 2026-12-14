import { useSyncExternalStore } from 'react';
import type { Attachment } from './types';

/**
 * What is typed (and attached) but not sent yet, per node. It lives outside the composer because a
 * composer comes and goes: it is unmounted when its card scrolls out of view, is collapsed, is too
 * small to read, or its canvas is closed. Also kept in sessionStorage, so it survives a reload.
 */
export type DraftFile = { key: string; name: string; status: 'uploading' | 'ready' | 'error'; meta?: Attachment; error?: string };
export interface ComposerDraft {
  text: string;
  files: DraftFile[];
}

const EMPTY: ComposerDraft = { text: '', files: [] };
const storageKey = (nodeId: string) => `claude-canvas:draft:v1:${nodeId}`;
const drafts = new Map<string, ComposerDraft>();
const listeners = new Set<() => void>();

const readyFile = (meta: Attachment): DraftFile => ({ key: meta.id, name: meta.name, status: 'ready', meta });

export function readStoredDraft(nodeId: string): ComposerDraft {
  try {
    const d = JSON.parse(sessionStorage.getItem(storageKey(nodeId)) || 'null');
    if (d && typeof d.text === 'string' && Array.isArray(d.attachments)) return { text: d.text, files: d.attachments.map(readyFile) };
  } catch {
    /* blocked or damaged storage: start empty */
  }
  return EMPTY;
}

export function getDraft(nodeId: string): ComposerDraft {
  let d = drafts.get(nodeId);
  if (!d) drafts.set(nodeId, (d = readStoredDraft(nodeId)));
  return d;
}

export function updateDraft(nodeId: string, fn: (d: ComposerDraft) => ComposerDraft) {
  const d = fn(getDraft(nodeId));
  drafts.set(nodeId, d);
  const attachments = d.files.flatMap((f) => (f.status === 'ready' && f.meta ? [f.meta] : []));
  try {
    if (d.text || attachments.length) sessionStorage.setItem(storageKey(nodeId), JSON.stringify({ text: d.text, attachments }));
    else sessionStorage.removeItem(storageKey(nodeId));
  } catch {
    /* storage full or blocked: the copy in memory still works */
  }
  for (const l of listeners) l();
}

export const clearDraft = (nodeId: string) => updateDraft(nodeId, () => EMPTY);

/** Put a prompt that failed to start back into its box, with its files. */
export const restoreDraft = (nodeId: string, text: string, attachments: Attachment[] = []) => updateDraft(nodeId, () => ({ text, files: attachments.map(readyFile) }));

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export const useDraft = (nodeId: string) => useSyncExternalStore(subscribe, () => getDraft(nodeId));
