import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stateDir, stamp, readJson } from './util.js';

const CHUNK = 8 * 1024 * 1024;

function openForRead(p) {
  const base = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  try { return fs.openSync(p, base | (fs.constants.O_NOATIME ?? 0)); } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EINVAL') return fs.openSync(p, base);
    throw e;
  }
}

/**
 * SHA-256 of every byte. Throws ECHANGED if the file changed while being read,
 * so a returned digest always describes one consistent version.
 */
export async function sha256File(p, onBytes) {
  const fd = openForRead(p);
  try {
    const before = stamp(fs.fstatSync(fd, { bigint: true }));
    const hash = crypto.createHash('sha256');
    let [a, b] = [Buffer.allocUnsafe(CHUNK), Buffer.allocUnsafe(CHUNK)];
    const read = (buf, pos) => new Promise((res, rej) => fs.read(fd, buf, 0, CHUNK, pos, (e, n) => (e ? rej(e) : res(n))));
    let pos = 0;
    let n = await read(a, pos);
    while (n > 0) {
      pos += n;
      const next = read(b, pos);          // read ahead while this chunk is hashed
      next.catch(() => {});
      hash.update(a.subarray(0, n));
      onBytes?.(n);
      n = await next;
      [a, b] = [b, a];
    }
    const after = stamp(fs.fstatSync(fd, { bigint: true }));
    if (pos !== before.size || JSON.stringify(before) !== JSON.stringify(after)) {
      throw Object.assign(new Error('file changed while it was being read'), { code: 'ECHANGED' });
    }
    return { sha256: hash.digest('hex'), stamp: before };
  } finally { fs.closeSync(fd); }
}

/** Samples can prove two files differ. They are never used to claim two files match. */
export function sampleKey(p, size) {
  const fd = openForRead(p);
  try {
    const hash = crypto.createHash('sha256');
    const buf = Buffer.alloc(65536);
    for (const off of [0, Math.max(0, Math.floor(size / 2) - 32768), Math.max(0, size - 65536)]) {
      hash.update(buf.subarray(0, fs.readSync(fd, buf, 0, 65536, off)));
    }
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

/**
 * Remembers digests between scans, keyed by device, inode, size, mtime and ctime.
 * Only reports use it. Every change to disk hashes the files again.
 */
export class HashCache {
  constructor(enabled = true) {
    this.file = path.join(stateDir(), 'hashes.json');
    this.enabled = enabled;
    const data = enabled ? readJson(this.file) : null;
    this.map = new Map(data?.v === 1 && data.entries && typeof data.entries === 'object' ? Object.entries(data.entries) : []);
    this.dirty = false;
  }
  static key(s) { return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':'); }
  get(s) {
    const v = this.map.get(HashCache.key(s));
    return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null;
  }
  set(s, sha) {
    // A file touched in the last 2 s could change again inside one timestamp tick.
    if (Date.now() - Number(BigInt(s.mtimeNs) / 1000000n) < 2000) return;
    this.map.set(HashCache.key(s), sha);
    this.dirty = true;
  }
  save() {
    if (!this.enabled || !this.dirty) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, entries: Object.fromEntries([...this.map].slice(-5000)) }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch { /* a cache is optional */ }
  }
}
