import { useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light';

const KEY = 'canvas-theme';
const listeners = new Set<() => void>();

function stored(): Theme | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : null;
  } catch {
    return null;
  }
}

function system(): Theme {
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

let current: Theme = stored() ?? system();

function apply(t: Theme) {
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', t);
}
apply(current);

// Follow the OS setting until the user picks a theme themselves.
window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => {
  if (stored()) return;
  current = system();
  apply(current);
  for (const l of listeners) l();
});

export function setTheme(t: Theme) {
  current = t;
  try {
    localStorage.setItem(KEY, t);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
  apply(t);
  for (const l of listeners) l();
}

export function toggleTheme() {
  setTheme(current === 'dark' ? 'light' : 'dark');
}

export function useTheme(): Theme {
  return useSyncExternalStore(
    (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    () => current,
  );
}
