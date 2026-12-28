// Safe SQLite database compaction.
//
// Discovery reads only the first 100 bytes of each database header (page size,
// page count, free-page count, WAL version) — never any chat or table pages.
// Compaction runs VACUUM INTO a copy via the OS sqlite3 binary, proves exact
// schema, pragma, row-count and per-table content-hash equivalence, and refuses
// virtual/FTS tables or referenced hidden-rowid tables whose rowids VACUUM
// could renumber.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { agentEntries } from './agents.js';
import { clean, isMac, lstat, shortId, stamp, tilde, uid } from './util.js';

export const COMPACT_MIN_FREE = 1024 * 1024; // 1 MB
const DAY = 86400000;
const SQLITE_EXT = /\.(vscdb|db|sqlite|sqlite3)$/i;
const SQLITE_MAGIC = 'SQLite format 3\0';
const VALID_JOURNAL_MODES = new Set(['delete', 'truncate', 'persist', 'memory', 'wal', 'off']);

export const sqliteBin = () => (isMac ? '/usr/bin/sqlite3' : 'sqlite3');

/** Encodes a filesystem path for a SQLite file: URI. */
function fileUri(p, readonly = true) {
  const encoded = path.resolve(p)
    .replaceAll('%', '%25')
    .replaceAll('?', '%3F')
    .replaceAll('#', '%23');
  // immutable=1 allows reading closed WAL-mode databases without creating a -shm file next to src.
  return `file:${encoded}${readonly ? '?mode=ro&immutable=1' : ''}`;
}

const sqlQuoteIdent = (s) => `"${String(s).replaceAll('"', '""')}"`;
const sqlQuoteString = (s) => `'${String(s).replaceAll("'", "''")}'`;

/** Reads ONLY the 100-byte SQLite header. Never touches table or chat pages. */
export function readSqliteHeader(p) {
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const hdr = Buffer.alloc(100);
    const n = fs.readSync(fd, hdr, 0, 100, 0);
    if (n < 100 || hdr.subarray(0, 16).toString('latin1') !== SQLITE_MAGIC) return null;
    let pageSize = hdr.readUInt16BE(16);
    if (pageSize === 1) pageSize = 65536;
    if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) return null;
    const writeVer = hdr[18];
    const readVer = hdr[19];
    const pageCount = hdr.readUInt32BE(28);
    const freePages = hdr.readUInt32BE(36);
    const isWal = writeVer === 2 || readVer === 2 || !!lstat(`${p}-wal`);
    return { pageSize, pageCount, freePages, freeBytes: freePages * pageSize, isWal };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** True if any WAL, SHM or rollback journal sidecar file exists next to `p`. */
export function sqliteSidecarName(p) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstat(`${p}${suffix}`)) return suffix;
  }
  return null;
}

/** Checks whether any process has the database or its WAL/SHM files open. */
export function sqliteOpenHolder(open, p, st) {
  if (!open) return -1;
  const h0 = open.holder(p, st);
  if (h0) return h0;
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sp = `${p}${suffix}`;
    const ss = lstat(sp);
    if (ss) {
      const h = open.holder(sp, ss);
      if (h) return h;
    }
  }
  return null;
}

/** Why a database cannot be compacted right now, or null if eligible. */
export function compactBlockReason(p, st, { open = null, running = null, uses = null, tool = null, proc = null, header = undefined, minFree = COMPACT_MIN_FREE } = {}) {
  if (!st) return 'it is gone';
  if (!st.isFile()) return 'it is not a plain file';
  if (st.nlink > 1n) return 'has other hard links';
  if (uid() !== 0 && Number(st.uid) !== uid()) return 'owned by another user';
  if (uid() !== 0 && ![process.getegid(), ...process.getgroups()].includes(Number(st.gid))) return 'belongs to a group you are not in, which undo could not restore';
  if ((Number(st.mode) & 0o200) === 0) return 'read-only';
  const hdr = header === undefined ? readSqliteHeader(p) : header;
  if (!hdr) return 'not a valid SQLite database';
  if (hdr.freeBytes < minFree) return `less than ${Math.round(minFree / 1024)} kB of free pages`;
  if (!open) return 'open files could not be listed, so it is not safe to compact';
  if (!running) return 'running programs could not be listed';
  if (proc && running.has(proc.toLowerCase())) return `${tool || proc} is running`;
  if (uses && (uses(p) || uses(path.dirname(p)))) return 'a running program uses it';
  const holder = sqliteOpenHolder(open, p, st);
  if (holder) return 'open in another program';
  const sidecar = sqliteSidecarName(p);
  if (sidecar) return `leftover ${sidecar.slice(1).toUpperCase()} file present`;
  return null;
}

/**
 * Header-only scan of all SQLite databases in coding-agent history folders.
 * Reads at most 100 bytes per file; never opens chat or table pages.
 */
export function compactCandidates({ now = Date.now(), open = null, running = null, uses = null, minFree = COMPACT_MIN_FREE } = {}) {
  const skipped = new Map();
  const addSkip = (reason, st) => {
    const r = skipped.get(reason) ?? { reason, files: 0, allocated: 0 };
    r.files++; r.allocated += Number(st.blocks) * 512;
    skipped.set(reason, r);
  };
  const found = new Map();
  const roots = new Set();
  const summary = { totalDbs: 0, validDbs: 0, totalAllocated: 0, totalFreeBytes: 0, exactFreeBytes: 0, walFreeBytes: 0, walDbs: 0 };

  for (const a of agentEntries()) {
    if (a.kind !== 'history') continue;
    const st = lstat(a.path);
    if (!st?.isDirectory()) continue;
    let real;
    try { real = fs.realpathSync(a.path); } catch { continue; }
    if (roots.has(real)) continue;
    roots.add(real);
    const skipSet = a.skipNames?.length ? new Set(a.skipNames) : null;
    const visit = (p, isRoot = false) => {
      const s = lstat(p);
      if (!s) return;
      if (s.isDirectory()) {
        let names;
        try { names = fs.readdirSync(p); } catch { return; }
        for (const n of names) {
          if (isRoot && skipSet?.has(n)) continue;
          visit(path.join(p, n), false);
        }
        return;
      }
      if (!s.isFile() || !SQLITE_EXT.test(path.basename(p)) || found.has(p)) return;
      found.set(p, { a, p, s });
    };
    visit(a.path, true);
  }

  const items = [];
  for (const { a, p, s } of found.values()) {
    const allocated = Number(s.blocks) * 512;
    summary.totalDbs++;
    summary.totalAllocated += allocated;
    const hdr = readSqliteHeader(p);
    if (hdr) {
      summary.validDbs++;
      summary.totalFreeBytes += hdr.freeBytes;
      if (hdr.isWal) { summary.walDbs++; summary.walFreeBytes += hdr.freeBytes; }
      else summary.exactFreeBytes += hdr.freeBytes;
    }
    const reason = compactBlockReason(p, s, { open, running, uses, tool: a.tool, proc: a.proc, header: hdr, minFree });
    if (reason) { addSkip(reason, s); continue; }
    const rel = path.relative(a.path, p).split(path.sep);
    const display = clean(rel.length > 1 ? `${tilde(a.path)}/…/${rel.at(-1)}` : tilde(p));
    items.push({
      id: shortId('compact', p), kind: 'compact', path: p, display, tool: a.tool, proc: a.proc, what: a.what,
      size: Number(s.size), allocated, pageSize: hdr.pageSize, pageCount: hdr.pageCount, freePages: hdr.freePages,
      freeBytes: hdr.freeBytes, estimate: hdr.isWal, mtimeMs: Number(s.mtimeMs),
      ageDays: Math.floor((now - Number(s.mtimeMs)) / DAY), stamp: stamp(s),
    });
  }
  items.sort((a, b) => b.freeBytes - a.freeBytes);
  return { items, skipped: [...skipped.values()].sort((a, b) => b.allocated - a.allocated), summary };
}

function runSqlite(dbPath, sql, { readonly = true, json = false } = {}) {
  const args = ['-batch', '-bail'];
  if (json) args.push('-json'); else args.push('-noheader');
  args.push(fileUri(dbPath, readonly));
  const r = spawnSync(sqliteBin(), args, {
    input: `.timeout 0\n${sql}\n`,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw new Error(`sqlite3 failed to start: ${r.error.message}`);
  if (r.status !== 0) {
    const msg = (r.stderr || r.stdout || '').trim();
    if (/database disk image is malformed|not a database|file is not a database|corrupt/i.test(msg)) {
      throw Object.assign(new Error('database is corrupt or malformed'), { corrupt: true });
    }
    if (/database is locked|database table is locked|busy/i.test(msg)) {
      throw Object.assign(new Error('database is locked by another program'), { busy: true });
    }
    if (/database or disk is full|no space left/i.test(msg)) {
      throw Object.assign(new Error('the disk is full'), { code: 'ENOSPC' });
    }
    throw new Error(`sqlite3 failed${msg ? `: ${msg}` : ''}`);
  }
  return r.stdout;
}

function queryJson(dbPath, sql, opts = {}) {
  const out = runSqlite(dbPath, sql, { ...opts, json: true }).trim();
  if (!out) return [];
  return JSON.parse(out);
}

/** Reads the six SQLite database-level pragmas that must match before and after compaction. */
export function readPragmas(dbPath) {
  const sql = [
    'PRAGMA page_size;',
    'PRAGMA user_version;',
    'PRAGMA application_id;',
    'PRAGMA encoding;',
    'PRAGMA auto_vacuum;',
    'PRAGMA journal_mode;',
  ].join('\n');
  const lines = runSqlite(dbPath, sql, { readonly: true }).trim().split('\n').map((l) => l.trim());
  if (lines.length !== 6) throw new Error(`unexpected pragma output (${lines.length} lines)`);
  // In immutable=1 mode, PRAGMA journal_mode reports 'delete' even for WAL databases;
  // bytes 18 and 19 of the SQLite header are the authoritative WAL marker (2 = WAL).
  let journalMode = lines[5].toLowerCase();
  const hdr = readSqliteHeader(dbPath);
  if (hdr && journalMode === 'delete') {
    let fd;
    try {
      fd = fs.openSync(dbPath, 'r');
      const v = Buffer.alloc(2);
      if (fs.readSync(fd, v, 0, 2, 18) === 2 && v[0] === 2 && v[1] === 2) journalMode = 'wal';
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return {
    page_size: Number(lines[0]),
    user_version: Number(lines[1]),
    application_id: Number(lines[2]),
    encoding: lines[3],
    auto_vacuum: Number(lines[4]),
    journal_mode: journalMode,
  };
}

export function checkIntegrity(dbPath) {
  const out = runSqlite(dbPath, 'PRAGMA integrity_check;', { readonly: true }).trim();
  if (out !== 'ok') throw Object.assign(new Error(`database failed integrity_check: ${out.split('\n')[0]}`), { corrupt: true });
}

function readSchema(dbPath) {
  return queryJson(
    dbPath,
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name;",
    { readonly: true },
  );
}

const wordRe = (name) => new RegExp(`(?:^|[^a-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9_])`, 'i');
const ROWID_RE = /\b(_?rowid_|oid)\b/i;

/**
 * Checks whether VACUUM could safely run without breaking hidden rowid references
 * or virtual/FTS tables. Throws an Error explaining why if refused.
 */
export function checkCompactSchema(dbPath) {
  const schema = readSchema(dbPath);
  for (const obj of schema) {
    if (obj.sql && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(obj.sql)) {
      throw new Error(`contains virtual or full-text search table "${obj.name}" (VACUUM can renumber rowids)`);
    }
  }
  const tables = schema.filter((o) => o.type === 'table');
  const triggers = schema.filter((o) => o.type === 'trigger');
  const views = schema.filter((o) => o.type === 'view');
  const indexes = schema.filter((o) => o.type === 'index');

  // Collect all foreign-key targets across all tables.
  const fkTargets = new Set();
  for (const t of tables) {
    const fks = queryJson(dbPath, `PRAGMA foreign_key_list(${sqlQuoteIdent(t.name)});`, { readonly: true });
    for (const fk of fks) if (fk.table) fkTargets.add(String(fk.table).toLowerCase());
  }

  for (const t of tables) {
    if (t.sql && /\bWITHOUT\s+ROWID\b/i.test(t.sql)) continue;
    const cols = queryJson(dbPath, `PRAGMA table_info(${sqlQuoteIdent(t.name)});`, { readonly: true });
    const pks = cols.filter((c) => Number(c.pk) > 0);
    // In SQLite, an INTEGER PRIMARY KEY column (not DESC) is a stable alias for rowid and is never renumbered by VACUUM.
    const hasIntegerPk = pks.length === 1 && Number(pks[0].pk) === 1 && String(pks[0].type).trim().toUpperCase() === 'INTEGER' && !/\bPRIMARY\s+KEY\s+DESC\b/i.test(t.sql || '');
    if (hasIntegerPk) continue;

    const lower = t.name.toLowerCase();
    const re = wordRe(t.name);
    if (fkTargets.has(lower)) {
      throw new Error(`table "${t.name}" has no INTEGER PRIMARY KEY and is referenced by a foreign key (VACUUM can renumber rowids)`);
    }
    if (triggers.some((tr) => String(tr.tbl_name).toLowerCase() === lower || (tr.sql && re.test(tr.sql)))) {
      throw new Error(`table "${t.name}" has no INTEGER PRIMARY KEY and is referenced by a trigger (VACUUM can renumber rowids)`);
    }
    if (views.some((v) => v.sql && re.test(v.sql))) {
      throw new Error(`table "${t.name}" has no INTEGER PRIMARY KEY and is referenced by a view (VACUUM can renumber rowids)`);
    }
    if (indexes.some((ix) => String(ix.tbl_name).toLowerCase() === lower && ix.sql && ROWID_RE.test(ix.sql))) {
      throw new Error(`table "${t.name}" has no INTEGER PRIMARY KEY and has an index referencing rowid (VACUUM can renumber rowids)`);
    }
  }
  return { schema, tables };
}

/** Streams a canonical content hash of one table without buffering rows in memory. */
function hashTable(dbPath, tableName, cols) {
  const selectExpr = cols.map((c) => `quote(${sqlQuoteIdent(c.name)})`).join(', ');
  const orderBy = cols.map((_, i) => String(i + 1)).join(', ');
  const sql = `.timeout 0\nSELECT ${selectExpr} FROM ${sqlQuoteIdent(tableName)} ORDER BY ${orderBy};\n`;
  return new Promise((resolve, reject) => {
    const child = spawn(sqliteBin(), ['-batch', '-noheader', '-bail', fileUri(dbPath, true)], { stdio: ['pipe', 'pipe', 'pipe'] });
    const h = crypto.createHash('sha256');
    let errText = '';
    child.stdout.on('data', (chunk) => h.update(chunk));
    child.stderr.on('data', (chunk) => { errText += chunk.toString('utf8'); });
    child.on('error', (e) => reject(new Error(`sqlite3 failed to start: ${e.message}`)));
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`sqlite3 hash query failed${errText.trim() ? `: ${errText.trim()}` : ''}`));
      else resolve(h.digest('hex'));
    });
    child.stdin.end(sql);
  });
}

function tableCount(dbPath, tableName) {
  return Number(runSqlite(dbPath, `SELECT COUNT(*) FROM ${sqlQuoteIdent(tableName)};`, { readonly: true }).trim());
}

/**
 * Compacts `src` into a new file `dst` via VACUUM INTO and proves exact
 * equivalence (integrity_check, pragmas, schema, row counts and per-table
 * content hashes). Never modifies `src`.
 */
export async function compactToCopy(src, dst) {
  checkIntegrity(src);
  const srcPragmas = readPragmas(src);
  const { schema: srcSchema, tables } = checkCompactSchema(src);

  // VACUUM INTO creates a fresh compacted database without writing to src.
  runSqlite(src, `VACUUM INTO ${sqlQuoteString(dst)};`, { readonly: true });

  // Restore original journal_mode if VACUUM INTO defaulted to 'delete'.
  const dstPragmas0 = readPragmas(dst);
  if (dstPragmas0.journal_mode !== srcPragmas.journal_mode) {
    if (!VALID_JOURNAL_MODES.has(srcPragmas.journal_mode)) {
      throw new Error(`unsupported journal_mode: ${srcPragmas.journal_mode}`);
    }
    runSqlite(dst, `PRAGMA journal_mode = ${srcPragmas.journal_mode};`, { readonly: false });
    // SQLite CLI can leave a 0-byte -wal and -shm on exit after enabling WAL; remove only if WAL is empty.
    const wal = lstat(`${dst}-wal`);
    if (wal && Number(wal.size) === 0) {
      try { fs.unlinkSync(`${dst}-wal`); } catch { /* ignore */ }
      try { fs.unlinkSync(`${dst}-shm`); } catch { /* ignore */ }
    }
    const leftover = sqliteSidecarName(dst);
    if (leftover) throw new Error(`compacted copy left an unexpected ${leftover.slice(1).toUpperCase()} file`);
  }

  // Prove the compacted copy matches the source in every detail.
  checkIntegrity(dst);
  const dstPragmas = readPragmas(dst);
  for (const key of ['page_size', 'user_version', 'application_id', 'encoding', 'auto_vacuum', 'journal_mode']) {
    if (srcPragmas[key] !== dstPragmas[key]) {
      throw new Error(`compacted copy differs on ${key} (${srcPragmas[key]} vs ${dstPragmas[key]})`);
    }
  }
  const dstSchema = readSchema(dst);
  if (JSON.stringify(srcSchema) !== JSON.stringify(dstSchema)) {
    throw new Error('compacted copy schema does not match original');
  }
  for (const t of tables) {
    const c1 = tableCount(src, t.name);
    const c2 = tableCount(dst, t.name);
    if (c1 !== c2) throw new Error(`row count mismatch on table "${t.name}" (${c1} vs ${c2})`);
    const cols = queryJson(src, `PRAGMA table_info(${sqlQuoteIdent(t.name)});`, { readonly: true });
    if (!cols.length) continue;
    const h1 = await hashTable(src, t.name, cols);
    const h2 = await hashTable(dst, t.name, cols);
    if (h1 !== h2) throw new Error(`content hash mismatch on table "${t.name}"`);
  }
  return { pragmas: dstPragmas, tables: tables.length };
}
