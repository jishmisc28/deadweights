// Idle session files that shrink may compress on APFS.
//
// Discovery uses metadata only: names, sizes, dates, flags and open files.
// Only files a person chose are opened, and only to compress and hash them.
// Contents are never parsed, printed or stored.
//
// The compression method follows can1357/oh-my-pi PR 15600 and
// CryogenicPlanet/agent-compress (both MIT). See NOTICE.md.
import fs from 'node:fs';
import path from 'node:path';
import { agentEntries } from './agents.js';
import { fileFlags, isCompressedFlag, volume } from './platform.js';
import { clean, home, lstat, shortId, stamp, tilde, uid } from './util.js';

export const SHRINK_DAYS = 7;
export const SHRINK_MIN = 16 * 1024;
export const SHRINK_MAX = 4 * 1024 ** 3;
const DAY = 86400000;
const SQLITE = /\.(vscdb|db|sqlite|sqlite3)$/i;
const PRESSED = /\.(png|jpe?g|gif|webp|heic|tiff?|bmp|ico|icns|mp4|mov|m4v|avi|mkv|webm|mp3|m4a|aac|ogg|flac|zip|gz|tgz|bz2|xz|zst|lz4|7z|rar|dmg|pkg|pdf|woff2?|ttf|otf|eot)$/i;
const h = (...p) => path.join(home(), ...p);
const env = process.env;

/** Where shrink may look for idle session files. Add an agent only after its resume is proven. */
export function shrinkSources() {
  const claude = env.CLAUDE_CONFIG_DIR || h('.claude');
  const codex = env.CODEX_HOME || h('.codex');
  const source = (tool, what, root, match, opts = {}) => ({ tool, what, root, match, allowSqlite: false, hideFirst: false, ...opts });
  return [
    source('Claude Code', 'session transcripts', path.join(claude, 'projects'), (n) => n.endsWith('.jsonl'), { hideFirst: true }),
    source('Codex', 'session transcripts', path.join(codex, 'sessions'), (n) => n.endsWith('.jsonl')),
    source('Codex', 'archived sessions', path.join(codex, 'archived_sessions'), (n) => n.endsWith('.jsonl')),
  ];
}

/** A SQLite database with an uncheckpointed WAL or rollback journal must not be copied. */
export function sqliteSidecar(p) {
  for (const suffix of ['-wal', '-journal']) {
    const s = lstat(`${p}${suffix}`);
    if (s?.isFile() && Number(s.size) > 0) return true;
  }
  return false;
}

/**
 * Why a file cannot be shrunk right now, or null if it can.
 * `open` is the result of openFiles(); without it nothing may be changed.
 */
export function shrinkBlockReason(p, st, { now = Date.now(), days = SHRINK_DAYS, open = null, flags, allowSqlite = false } = {}) {
  if (!st) return 'it is gone';
  if (!st.isFile()) return 'it is not a plain file';
  if (st.nlink > 1n) return 'has other hard links';
  if (uid() !== 0 && Number(st.uid) !== uid()) return 'owned by another user';
  if (uid() !== 0 && ![process.getegid(), ...process.getgroups()].includes(Number(st.gid))) return 'belongs to a group you are not in, which undo could not restore';
  if ((Number(st.mode) & 0o200) === 0) return 'read-only';
  if (Number(st.size) < SHRINK_MIN) return `smaller than ${SHRINK_MIN / 1024} kB`;
  if (Number(st.size) > SHRINK_MAX) return 'over 4 GiB';
  if (now - Number(st.mtimeMs) < days * DAY) return `changed in the last ${days} days`;
  const v = volume(p);
  if (v.type !== 'apfs') return `its filesystem (${v.type}) is not APFS`;
  if (!open) return 'open files could not be listed, so it is not safe to change';
  if (open.holder(p, st)) return 'open in another program';
  const f = flags === undefined ? fileFlags([p]).get(p) : flags;
  if (f == null) return 'its file flags could not be read';
  if (isCompressedFlag(f)) return 'already compressed';
  if (PRESSED.test(path.basename(p))) return 'already compressed format';
  if (SQLITE.test(path.basename(p))) {
    if (!allowSqlite) return 'SQLite databases are left alone';
    if (sqliteSidecar(p)) return 'has unsaved database changes';
  }
  return null;
}

/** Metadata-only list of SQLite databases in agent history folders, including live ones. */
export function sqliteDatabases({ now = Date.now(), days = SHRINK_DAYS, open = null } = {}) {
  const found = new Map();
  const roots = new Set();
  for (const a of agentEntries()) {
    if (a.kind !== 'history') continue;
    const st = lstat(a.path);
    if (!st?.isDirectory()) continue;
    let real;
    try { real = fs.realpathSync(a.path); } catch { continue; }
    if (roots.has(real)) continue;
    roots.add(real);
    const visit = (p) => {
      const s = lstat(p);
      if (!s) return;
      if (s.isDirectory()) {
        let names;
        try { names = fs.readdirSync(p); } catch { return; }
        for (const n of names) visit(path.join(p, n));
        return;
      }
      if (!s.isFile() || !SQLITE.test(path.basename(p)) || found.has(p)) return;
      let why = null;
      if (open && open.holder(p, s)) why = 'open in another program';
      else if (sqliteSidecar(p)) why = 'has unsaved database changes';
      else if (now - Number(s.mtimeMs) < days * DAY) why = `changed in the last ${days} days`;
      // Hide subfolders under history roots: they can encode project or workspace names.
      const rel = path.relative(a.path, p).split(path.sep);
      const display = clean(rel.length > 1 ? `${tilde(a.path)}/…/${rel.at(-1)}` : tilde(p));
      found.set(p, {
        tool: a.tool, kind: a.kind, what: a.what, path: p, display, size: Number(s.size), allocated: Number(s.blocks) * 512,
        mtimeMs: Number(s.mtimeMs), ageDays: Math.floor((now - Number(s.mtimeMs)) / DAY), live: why != null, why,
      });
    };
    visit(a.path);
  }
  return [...found.values()].sort((a, b) => b.allocated - a.allocated);
}

/** Metadata-only list of shrink candidates, plus why other matching files were left alone. */
export function shrinkCandidates({ now = Date.now(), days = SHRINK_DAYS, open = null } = {}) {
  const skipped = new Map();
  const addSkip = (reason, st) => {
    const r = skipped.get(reason) ?? { reason, files: 0, logical: 0, allocated: 0 };
    r.files++; r.logical += Number(st.size); r.allocated += Number(st.blocks) * 512;
    skipped.set(reason, r);
  };
  const found = new Map();
  const roots = new Set();
  for (const src of shrinkSources()) {
    const st = lstat(src.root);
    if (!st?.isDirectory()) continue;
    let real;
    try { real = fs.realpathSync(src.root); } catch { continue; }
    if (roots.has(`${src.tool}\0${real}`)) continue;
    roots.add(`${src.tool}\0${real}`);
    const visit = (p) => {
      const s = lstat(p);
      if (!s) return;
      if (s.isDirectory()) {
        let names;
        try { names = fs.readdirSync(p); } catch { return; }
        for (const n of names) visit(path.join(p, n));
        return;
      }
      const base = path.basename(p);
      if (!src.match(base) || found.has(p)) return;
      found.set(p, { src, p, s, base });
    };
    visit(src.root);
  }
  const list = [...found.values()];
  const flagsBy = fileFlags(list.map((x) => x.p));
  const displayOf = (src, p) => {
    const rel = path.relative(src.root, p).split(path.sep);
    // Claude Code's first folder is the encoded working directory; hide it so project names are not shown.
    if (src.hideFirst && rel.length > 1) return clean(`${tilde(src.root)}/…/${rel.slice(1).join('/')}`);
    return clean(tilde(p));
  };
  const items = [];
  for (const { src, p, s, base } of list) {
    const reason = shrinkBlockReason(p, s, { now, days, open, flags: flagsBy.get(p), allowSqlite: src.allowSqlite });
    if (reason) { addSkip(reason, s); continue; }
    items.push({
      id: shortId('shrink', p), kind: 'shrink', path: p, display: displayOf(src, p), tool: src.tool, what: src.what,
      allowSqlite: src.allowSqlite, size: Number(s.size), allocated: Number(s.blocks) * 512,
      mtimeMs: Number(s.mtimeMs), ageDays: Math.floor((now - Number(s.mtimeMs)) / DAY), stamp: stamp(s),
    });
  }
  items.sort((a, b) => b.allocated - a.allocated);
  const skippedList = [...skipped.values()].sort((a, b) => b.allocated - a.allocated);
  const sqlite = sqliteDatabases({ now, days, open });
  return { items, skipped: skippedList, sqlite };
}
