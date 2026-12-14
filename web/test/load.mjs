import { fileURLToPath } from 'node:url';
import { after } from 'node:test';
import { createServer } from 'vite';

// Loads the app's own TypeScript in Node, through the bundler the app is built with.
const vite = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  configFile: false,
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());

export const load = (file) => vite.ssrLoadModule(`/src/${file}`);
