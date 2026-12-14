/**
 * Cache header for a file of the built web UI, by its path. Only /assets/ holds files whose name
 * contains a hash of their content; anything else (logo, theme-init.js) can change under the same
 * name, so the browser has to ask again.
 */
export function cacheControl(rel) {
  if (rel.endsWith('.html')) return 'no-store';
  return rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
}
