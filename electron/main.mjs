import { app, BrowserWindow, Menu, dialog, shell, utilityProcess } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST, PORT } from '../server/config.mjs';

/**
 * Desktop shell: runs the unchanged local service (server/index.mjs) in a background process and
 * shows its page in a window. The page gets no Node or Electron access.
 */
const ORIGIN = `http://${HOST}:${PORT}`;
const SERVER = fileURLToPath(new URL('../server/index.mjs', import.meta.url));
const START_TIMEOUT_MS = 60_000;

let win = null;
let server = null; // the service process, while it runs
let serverErrors = ''; // last error output, shown only if the service fails
let closing = false;

function startServer() {
  // Claude Code's installer puts the CLI in ~/.local/bin, which terminals may know about but an app
  // opened from the Start menu may not. Added last, so a `claude` already on PATH still wins.
  process.env.PATH = [process.env.PATH, path.join(os.homedir(), '.local', 'bin')].filter(Boolean).join(path.delimiter);
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(SERVER, [], { serviceName: 'Turn service', stdio: ['ignore', 'ignore', 'pipe'] });
    server = child;
    const timer = setTimeout(() => reject(new Error('The Turn service took too long to start.')), START_TIMEOUT_MS);
    child.stderr.on('data', (d) => {
      serverErrors = (serverErrors + d).slice(-2000);
    });
    child.on('message', (m) => {
      if (m?.type !== 'ready') return;
      clearTimeout(timer);
      resolve();
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      server = null;
      reject(new Error(`The Turn service stopped (code ${code}).`)); // no effect once it was ready
      if (win && !closing) fail('The Turn service stopped unexpectedly.');
    });
  });
}

/** How many replies are in progress. 0 if the service doesn't answer, so the window can always be closed. */
function activeRuns() {
  return new Promise((resolve) => {
    if (!server) return resolve(0);
    const child = server;
    const done = (n) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      resolve(n);
    };
    const onMessage = (m) => m?.type === 'active-runs' && done(m.count);
    const timer = setTimeout(() => done(0), 2000);
    child.on('message', onMessage);
    child.postMessage({ type: 'active-runs' });
  });
}

/** Ask the service to stop (it also ends running Claude processes); force it if it doesn't. */
function stopServer() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    const child = server;
    const timer = setTimeout(() => {
      child.kill();
      resolve();
    }, 4000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.postMessage({ type: 'shutdown' });
  });
}

function fail(message) {
  closing = true;
  const portTaken = serverErrors.includes('is in use');
  const detail = portTaken
    ? `Port ${PORT} is already in use. If Turn is running from a terminal (npm start), stop it there and open Turn again.`
    : serverErrors.trim();
  dialog.showErrorBox('Turn', detail ? `${message}\n\n${detail}` : message);
  server?.kill();
  app.exit(1);
}

function openExternal(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
}

function isOwnPage(url) {
  try {
    return new URL(url).origin === ORIGIN;
  } catch {
    return false;
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'Turn',
    backgroundColor: '#000000',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const { webContents } = win;

  // Links open in the normal browser; the window itself never leaves the Turn page.
  webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  webContents.on('will-navigate', (e, url) => {
    if (isOwnPage(url)) return;
    e.preventDefault();
    openExternal(url);
  });
  // The page only ever needs to write to the clipboard (copy buttons).
  webContents.session.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'clipboard-sanitized-write'));

  // Things a browser provides and a bare window does not: reload keys and a right-click menu.
  webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5' || (input.control && !input.shift && !input.alt && input.key.toLowerCase() === 'r')) {
      e.preventDefault();
      webContents.reload();
    }
  });
  webContents.on('context-menu', (_e, p) => {
    const items = p.isEditable
      ? [{ role: 'cut', enabled: p.editFlags.canCut }, { role: 'copy', enabled: p.editFlags.canCopy }, { role: 'paste', enabled: p.editFlags.canPaste }, { type: 'separator' }, { role: 'selectAll' }]
      : p.selectionText.trim()
        ? [{ role: 'copy' }]
        : [];
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });

  let asking = false;
  win.on('close', async (e) => {
    if (closing) return;
    e.preventDefault();
    if (asking) return;
    asking = true;
    try {
      const n = await activeRuns();
      if (n > 0) {
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning',
          title: 'Turn',
          message: n === 1 ? 'Claude is still working on a reply.' : `Claude is still working on ${n} replies.`,
          detail: 'Quitting now stops it. What Claude has already written stays in the conversation.',
          buttons: ['Keep working', 'Quit anyway'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (response !== 1) return;
      }
      closing = true;
      win.close(); // the page saves its journal while unloading, before the service stops
    } finally {
      asking = false;
    }
  });
  win.on('closed', () => {
    win = null;
  });
  win.once('ready-to-show', () => {
    win.maximize();
    win.show();
  });
  return win.loadURL(`${ORIGIN}/`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.on('window-all-closed', async () => {
    await stopServer();
    app.exit(0);
  });
  app.whenReady().then(async () => {
    app.setAppUserModelId('com.bimomariano.turn');
    Menu.setApplicationMenu(null);
    try {
      await startServer();
      await createWindow();
    } catch (e) {
      if (!closing) fail(`Turn could not start. ${e.message}`);
    }
  });
}
