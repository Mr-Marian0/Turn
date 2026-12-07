import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Crash-safe JSON file: write to a temp file, fsync, then atomic rename.
 * The previous good version is kept as <name>.bak and used if the main file
 * is missing or corrupt. Writes are serialized.
 */
export class JsonFile {
  constructor(dir, name, fallback) {
    this.dir = dir;
    this.file = path.join(dir, name);
    this.bak = this.file + '.bak';
    this.fallback = fallback;
    this.chain = Promise.resolve();
    // Whether the main file is known to be good. Starts unknown (null): a write then copies it
    // to .bak only if it parses, so a damaged main file never replaces the last good backup.
    this.mainOk = null;
  }

  async read() {
    try {
      const data = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.mainOk = true;
      return data;
    } catch {
      this.mainOk = false;
    }
    try {
      return JSON.parse(await fs.readFile(this.bak, 'utf8'));
    } catch {
      return structuredClone(this.fallback);
    }
  }

  write(data) {
    const run = async () => {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      try {
        const fh = await fs.open(tmp, 'w', 0o600);
        try {
          await fh.writeFile(JSON.stringify(data));
          await fh.sync();
        } finally {
          await fh.close();
        }
      } catch (e) {
        await fs.rm(tmp, { force: true }).catch(() => {}); // never leave half-written temp files behind
        throw e;
      }
      if (this.mainOk === null) this.mainOk = await parses(this.file);
      if (this.mainOk) {
        try {
          await fs.copyFile(this.file, this.bak);
        } catch {
          /* first write */
        }
      }
      await renameRetry(tmp, this.file);
      this.mainOk = true;
    };
    this.chain = this.chain.then(run, run);
    return this.chain;
  }
}

async function parses(file) {
  try {
    JSON.parse(await fs.readFile(file, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

/** Windows can briefly lock files (AV scanners, indexers); retry rename a few times. */
async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try {
      return await fs.rename(from, to);
    } catch (e) {
      if (i >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        await fs.rm(from, { force: true }).catch(() => {});
        throw e;
      }
      await new Promise((r) => setTimeout(r, 40 * (i + 1)));
    }
  }
}
