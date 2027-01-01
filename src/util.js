import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const home = () => os.homedir();
export const isMac = process.platform === 'darwin';
export const isWin = process.platform === 'win32';
export const uid = () => process.getuid?.() ?? -1;

/** Physical disk allocation in bytes; falls back to 4 KiB NTFS clusters on Windows where st.blocks is absent. */
export function allocBytes(st) {
  if (!st) return 0;
  if (!isWin && st.blocks != null) return Number(st.blocks) * 512;
  const sz = Number(st.size ?? 0);
  return sz > 0 ? Math.ceil(sz / 4096) * 4096 : 0;
}

export function stateDir() {
  if (process.env.DEADWEIGHTS_HOME) return path.resolve(process.env.DEADWEIGHTS_HOME);
  if (isWin) return path.join(process.env.LOCALAPPDATA || path.join(home(), 'AppData', 'Local'), 'deadweights');
  return path.join(process.env.XDG_STATE_HOME || path.join(home(), '.local', 'state'), 'deadweights');
}

/** Bytes to a short decimal string, the way Finder and `df -H` count. */
export function human(n) {
  if (n == null) return '?';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 999.5 && i < units.length - 1) { v /= 1000; i++; }
  return `${i === 0 || v >= 99.95 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function parseSize(s) {
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/i.exec(String(s).trim());
  if (!m) throw new Error(`not a size: ${s}`);
  return Math.round(Number(m[1]) * 1000 ** ' kmgt'.indexOf(m[2].toLowerCase() || ' '));
}

/** File names are untrusted: strip control characters before they reach a terminal. */
export const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '\uFFFD');

export function tilde(p) {
  const h = home();
  return clean(p === h || p.startsWith(h + path.sep) ? `~${p.slice(h.length)}` : p);
}

/** A 64-character blob name, cut to something a person can compare. */
export const brief = (p) => tilde(p).replace(/([0-9a-f]{12})[0-9a-f]{46}([0-9a-f]{6})/g, '$1…$2');

export const shortId = (...parts) => crypto.createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 8);

export function lstat(p) {
  try { return fs.lstatSync(p, { bigint: true }); } catch { return null; }
}

/** The identity and version of a file. If any part differs, it is not the file we looked at. */
export function stamp(st) {
  return {
    dev: String(st.dev), ino: String(st.ino), size: Number(st.size), mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs),
  };
}
export const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
/**
 * For identities read back from the journal. Device numbers are handed out at
 * mount time and can change after a restart, so they prove nothing by then.
 */
export const sameInode = (a, b) => a.ino === b.ino;
export const sameVersion = (a, b) => a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
/** ctime is left out on purpose: our own link() and chmod() calls move it. */
export const sameContentStamp = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs;

export function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

export function fsyncDir(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Crash injection for the test suite. Inert unless both variables are set. */
export function failpoint(name) {
  if (process.env.DEADWEIGHTS_TEST === '1' && process.env.DEADWEIGHTS_FAILPOINT === name) {
    process.kill(process.pid, 'SIGKILL');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
}
