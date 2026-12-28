// One append-only file per transaction. Every line carries its own checksum and
// is fsynced before the step it describes may happen.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { home, stateDir, fsyncDir } from './util.js';

const sumOf = (rec) => crypto.createHash('sha256').update(JSON.stringify(rec)).digest('hex').slice(0, 16);
const txDir = () => path.join(stateDir(), 'transactions');
const ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

export class Journal {
  constructor(id, fd) { this.id = id; this.fd = fd; this.broken = false; }

  static create() {
    fs.mkdirSync(txDir(), { recursive: true, mode: 0o700 });
    const now = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const id = `${now}-${crypto.randomBytes(2).toString('hex')}`;
    const fd = fs.openSync(path.join(txDir(), `${id}.jsonl`), 'ax', 0o600);
    fsyncDir(txDir());
    fsyncDir(stateDir());
    return new Journal(id, fd);
  }
  static reopen(id) {
    if (!ID.test(id)) throw new Error(`not a transaction id: ${id}`);
    const file = path.join(txDir(), `${id}.jsonl`);
    const text = fs.readFileSync(file, 'utf8');
    const fd = fs.openSync(file, 'a');
    // A crash can leave half a line. Close it off so the next record starts clean.
    if (text && !text.endsWith('\n')) { fs.writeSync(fd, '\n'); fs.fsyncSync(fd); }
    return new Journal(id, fd);
  }
  write(rec) {
    if (this.broken) throw new Error('the journal could not be written, so nothing more will be changed');
    const body = { at: new Date().toISOString(), ...rec };
    const line = Buffer.from(`${JSON.stringify({ ...body, sum: sumOf(body) })}\n`);
    try {
      let off = 0;
      while (off < line.length) off += fs.writeSync(this.fd, line, off);
      fs.fsyncSync(this.fd);
    } catch (e) { this.broken = true; throw Object.assign(new Error(`could not write the journal: ${e.message}`), { code: e.code, journal: true }); }
  }
  close() { fs.closeSync(this.fd); }
}

export function listTransactions() {
  let names;
  try { names = fs.readdirSync(txDir()); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return names.filter((n) => n.endsWith('.jsonl') && ID.test(n.slice(0, -6))).sort().map((n) => load(n.slice(0, -6)));
}

/** Replays a transaction into { id, ops: Map(n -> { ...intent, state }) }. */
export function load(id) {
  if (!ID.test(id)) throw new Error(`not a transaction id: ${id}`);
  const ops = new Map();
  let damaged = 0;
  const lines = fs.readFileSync(path.join(txDir(), `${id}.jsonl`), 'utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); const { sum, ...body } = rec; if (sumOf(body) !== sum) throw new Error('checksum'); } catch { damaged++; continue; }
    if (rec.t === 'intent') ops.set(rec.n, { ...rec, state: 'pending' });
    else if (rec.t === 'state' && ops.has(rec.n)) Object.assign(ops.get(rec.n), { state: rec.state }, rec.extra);
  }
  return { id, ops, damaged };
}

/** Quarantined items on disk that no readable journal line accounts for. They are safe, but undo cannot place them. */
export function unaccounted() {
  const base = path.join(stateDir(), 'quarantine');
  const out = [];
  let ids;
  try { ids = fs.readdirSync(base); } catch { return out; }
  for (const id of ids) {
    let ops = new Map();
    try { ops = load(id).ops; } catch { /* the whole journal is missing */ }
    for (const n of fs.readdirSync(path.join(base, id))) if (!ops.has(Number(n))) out.push(path.join(base, id, n));
  }
  return out;
}

const pidIn = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** One writer at a time. A lock left by a dead process is taken over. */
export function acquireLock() {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const file = path.join(stateDir(), 'lock');
  const me = String(process.pid);
  const mine = `${file}.${me}`;
  const held = () => pidIn(file) === me;
  for (let attempt = 0; attempt < 5; attempt++) {
    // Written elsewhere first and linked into place, so the lock is never seen without its pid.
    fs.writeFileSync(mine, me);
    try { fs.linkSync(mine, file); } catch (e) { if (e.code !== 'EEXIST') throw e; } finally { fs.unlinkSync(mine); }
    if (held()) {
      // Two runs can both find the same stale lock. Give a slower one time to show itself, then look again.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      if (held()) return { held, release: () => { if (held()) fs.unlinkSync(file); } };
      continue;
    }
    const text = pidIn(file);
    if (text == null) continue;
    const pid = /^[1-9]\d*$/.test(text) ? Number(text) : 0;
    if (pid && alive(pid)) throw new Error(`another deadweights run (pid ${pid}) is changing files; try again when it is done. If that pid is something else, delete ${file}`);
    const old = `${file}.stale.${me}`;
    try { fs.renameSync(file, old); } catch { continue; }
    if (pidIn(old) !== text) { try { fs.linkSync(old, file); } catch { /* a third run has it */ } } // we moved a live lock: put it back
    fs.unlinkSync(old);
  }
  throw new Error('could not take the lock; try again');
}

/** Running once with sudo would leave files here that the owner could no longer use. */
export function refuseForeignRoot() {
  if (process.getuid?.() === 0 && Number(fs.statSync(home()).uid) !== 0) throw new Error('run this as yourself, not with sudo: your home folder belongs to another user');
}
