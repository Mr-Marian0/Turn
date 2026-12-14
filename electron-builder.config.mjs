import os from 'node:os';
import path from 'node:path';

/** Packaging for the Windows installer (`npm run dist`). */
export default {
  appId: 'com.bimomariano.turn',
  productName: 'Turn',
  directories: {
    // Outside the project on purpose: Windows' Controlled Folder Access stops the packaging tools
    // from writing anywhere under Documents.
    output: process.env.TURN_RELEASE_DIR || path.join(os.homedir(), 'Turn Installer'),
    buildResources: 'electron/build',
  },
  // The UI is already bundled in web/dist and the service has no runtime dependencies.
  files: ['electron/main.mjs', 'server/**/*.mjs', '!server/test/**', 'web/dist/**/*', 'package.json', '!node_modules/**'],
  electronLanguages: ['en-US'],
  publish: null,
  win: { target: [{ target: 'nsis', arch: ['x64'] }] },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    // Canvases live in ~/.claude-canvas and are never touched by the uninstaller.
    deleteAppDataOnUninstall: false,
  },
};
