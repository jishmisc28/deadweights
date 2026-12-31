// Everything that changes your disk lives in this file.
//
// Replacing a duplicate (state after each step is recoverable from the journal):
//   1 hash the copy, all of it           4 link the original to a backup name
//   2 clone the keeper to a temp name    5 rename the temp over the copy (atomic)
//   3 hash the temp: must equal step 1   6 confirm nobody wrote to the original, then drop the backup
// Undo puts a separate copy back through the same steps 4 to 6.
//
// One rule decides every conflict: bytes someone else wrote are never overwritten.
//
// At every instant the copy's path holds the complete, correct bytes.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Journal, acquireLock, listTransactions, load, refuseForeignRoot } from './journal.js';
import { sha256File } from './hash.js';
import { cloneFile, copyXattrs, fileFlags, freeBytes, isCompressedFlag, openFiles, privateBytes, probeCompression, sameXattrs, unusualMacMetadata } from './platform.js';
import { measureTree } from './agents.js';
import { COMPACT_MIN_FREE, compactBlockReason, compactToCopy, sqliteOpenHolder, sqliteSidecarName } from './compact.js';
import { inspectCursorBackup } from './cursor-backup.js';
import { scanProcesses } from './procs.js';
import { SHRINK_DAYS, shrinkBlockReason } from './shrink.js';
import { failpoint, fsyncDir, lstat, sameContentStamp, sameFile, sameInode, sameVersion, stamp, stateDir, uid } from './util.js';

class Skip extends Error {}
const skip = (why) => { throw new Skip(why); };
const why = (e) => (e instanceof Skip ? e.message : e.code === 'ECHANGED' ? 'it changed while being read' : e.code === 'ENOSPC' ? 'the disk is full' : e.message);

const metaOf = (st) => ({ mode: Number(st.mode) & 0o7777, uid: Number(st.uid), gid: Number(st.gid), atimeNs: String(st.atimeNs), mtimeNs: String(st.mtimeNs) });
const RECENT_MS = 60000;
const labelOf = (o) => ((o.op === 'shrink' || o.op === 'compact') ? (o.display || path.basename(o.target)) : o.target);

function cleanupSqliteTemps(p) {
  if (!p) return;
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const f = `${p}${suffix}`;
    if (lstat(f)) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  }
}

/** Removes real paths from an error message before it reaches output, notes or JSON. */
function redactPaths(message, paths, label) {
  let out = String(message);
  const all = [];
  for (const x of paths) {
    if (typeof x !== 'string' || x.length <= 1) continue;
    all.push(x);
    const enc = x.replaceAll('%', '%25').replaceAll('?', '%3F').replaceAll('#', '%23');
    if (enc !== x) all.push(enc);
  }
  for (const p of [...new Set(all)].sort((a, b) => b.length - a.length)) {
    out = out.split(p).join(label);
  }
  return out;
}

function setTimes(p, m) {
  // Node's utimes rounds to a double and loses nanoseconds. touch(1) does not, on macOS or Linux.
  const iso = (ns) => {
    const t = BigInt(ns);
    const frac = ((t % 1000000000n) + 1000000000n) % 1000000000n;
    return `${new Date(Number((t - frac) / 1000000n)).toISOString().slice(0, 19)}.${String(frac).padStart(9, '0')}Z`;
  };
  spawnSync('/usr/bin/touch', ['-c', '-m', '-d', iso(m.mtimeNs), p]);
  spawnSync('/usr/bin/touch', ['-c', '-a', '-d', iso(m.atimeNs), p]);
  if (String(lstat(p).mtimeNs) !== m.mtimeNs) {
    const sec = (ns) => Number(BigInt(ns) / 1000n) / 1e6;
    fs.lutimesSync(p, sec(m.atimeNs), sec(m.mtimeNs));
  }
}

function applyMeta(p, m) {
  const st = fs.lstatSync(p);
  if (st.uid !== m.uid || st.gid !== m.gid) fs.chownSync(p, m.uid, m.gid);
  fs.chmodSync(p, m.mode);
  setTimes(p, m);
}
const fsyncFile = (p) => { const fd = fs.openSync(p, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };

/** Refuses a path whose folder is reached through a symlink: what we scanned may not be what we change. */
function realParent(p) {
  const dir = path.dirname(p);
  if (fs.realpathSync(dir) !== dir) skip('its folder is reached through a symlink');
  return dir;
}

function requireIdle(open, p, st) {
  if (!open) skip('open files could not be listed, so it is not safe to change (is lsof available?)');
  const pid = open.holder(p, st);
  if (pid) skip(`it is open in another program (pid ${pid})`);
}

/**
 * Ends a swap that has reached (or may have reached) its rename. Used after a
 * crash and after a failed check. Returns 'new', 'old' or 'both'.
 *
 * shared: the original is a hard link whose bytes live on under another name,
 * so an edit to it is not at risk and the finished copy must stay.
 */
function settle({ target, tmp, backup, orig, fresh, shared }, { preferOld = false, keepBackup = false } = {}) {
  const b = lstat(backup);
  const t = lstat(target);
  if (lstat(tmp)) fs.unlinkSync(tmp);      // always our own unfinished copy
  if (!b) {
    if (t && sameInode(stamp(t), orig)) return 'old';
    // No backup means either the rename never happened or it finished and the backup was already dropped.
    // Only our own fresh copy can mean the latter; a file another program put there is not our change.
    return fresh && t && sameInode(stamp(t), fresh) ? 'new' : 'old';
  }
  if (t && sameFile(stamp(t), stamp(b))) { fs.unlinkSync(backup); return 'old'; } // never renamed
  if (!sameInode(stamp(b), orig)) return 'both';
  if (!t) { fs.linkSync(backup, target); fs.unlinkSync(backup); return 'old'; }
  const newUntouched = !!fresh && sameVersion(stamp(t), fresh);
  const oldAtRisk = keepBackup || (!shared && (preferOld || !sameVersion(stamp(b), orig)));
  if (oldAtRisk) {
    if (!newUntouched) return 'both';
    fs.renameSync(backup, target);
    return 'old';
  }
  fs.unlinkSync(backup);   // the original is unchanged and its bytes are in place, or were replaced on purpose
  return 'new';
}

/** Steps 4 to 6. `ready` must journal what recovery needs before anything is renamed. */
function swapIn({ target, tmp, backup, before, fresh, ready, point }) {
  const dir = path.dirname(target);
  const shared = before.nlink > 1n;
  const swap = { target, tmp, backup, orig: stamp(before), fresh, shared };
  ready({ fresh });
  failpoint(`${point}:ready`);
  requireIdle(openFiles(), target, before);
  const t0 = lstat(target);
  if (!t0 || !sameContentStamp(stamp(t0), swap.orig)) skip('it changed while being replaced');
  fs.linkSync(target, backup);
  failpoint(`${point}:backup`);
  const t1 = lstat(target);
  const x1 = lstat(tmp);
  if (!t1 || !sameContentStamp(stamp(t1), swap.orig)) skip('it changed while being replaced');
  if (!x1 || !sameContentStamp(stamp(x1), fresh)) skip('the new copy changed while being checked');
  fs.renameSync(tmp, target);
  failpoint(`${point}:renamed`);
  fsyncDir(dir);
  if (!shared) {
    // Anyone who opened the original just before the rename writes to the backup, not to the new file.
    const open = openFiles();
    if (!open || open.holder(backup, lstat(backup)) || !sameContentStamp(stamp(lstat(backup)), swap.orig)) {
      const settled = settle(swap, { preferOld: true });
      fsyncDir(dir);
      const e = new Skip(settled === 'both' ? `another program wrote to it during the swap; both versions are kept, the earlier one at ${backup}` : 'another program opened it during the swap');
      throw Object.assign(e, { settled });
    }
  }
  fs.unlinkSync(backup);
  failpoint(`${point}:unlinked`);
  fsyncDir(dir);
}

async function dedupeOne(j, n, item, opts) {
  const { path: target, keep, method } = item;
  const dir = realParent(target);
  realParent(keep.path);
  const t0 = lstat(target);
  const k0 = lstat(keep.path);
  if (!t0?.isFile() || !k0?.isFile()) skip('one of the two files is gone');
  if (JSON.stringify(stamp(t0)) !== JSON.stringify(item.stamp)) skip('it changed since the scan');
  if (!sameContentStamp(stamp(k0), keep.stamp)) skip('the copy that stays changed since the scan');
  if (sameFile(stamp(t0), stamp(k0))) skip('already the same file');
  if (t0.dev !== k0.dev) skip('on a different volume from the copy that stays');
  if (t0.nlink > 1n) skip('has other hard links');
  if (uid() !== 0 && Number(t0.uid) !== uid()) skip('owned by another user');
  if (uid() !== 0 && ![process.getegid(), ...process.getgroups()].includes(Number(t0.gid))) skip('it belongs to a group you are not in, which undo could not restore');
  if (Date.now() - Number(t0.mtimeMs) < (opts.recentMs ?? RECENT_MS)) skip('it was modified within the last minute');
  const odd = unusualMacMetadata(target) ?? unusualMacMetadata(keep.path);
  if (odd) skip(`${odd}, which could not be restored`);
  if (method === 'hardlink' && (t0.mode !== k0.mode || t0.uid !== k0.uid || t0.gid !== k0.gid || !sameXattrs(target, keep.path))) skip('its owner, permissions or attributes differ from the copy that stays, and a hard link cannot keep both');
  const open = openFiles();
  requireIdle(open, target, t0);
  requireIdle(open, keep.path, k0);

  const { sha256 } = await sha256File(target, opts.onBytes);
  const meta = metaOf(t0);
  const tmp = path.join(dir, `.deadweights-${j.id}-${n}.new`);
  const backup = path.join(dir, `.deadweights-${j.id}-${n}.orig`);
  if (lstat(tmp) || lstat(backup)) skip('leftover files from an earlier run are in the way');
  const orig = stamp(t0);
  j.write({ t: 'intent', n, op: 'dedupe', target, keeper: keep.path, method, sha256, size: Number(t0.size), meta, orig, tmp, backup });
  let fresh = null;
  try {
    failpoint('dedupe:intent');
    if (method === 'clone') cloneFile(keep.path, tmp); else fs.linkSync(keep.path, tmp);
    failpoint('dedupe:cloned');
    if (method === 'clone') { fs.chmodSync(tmp, 0o600); copyXattrs(target, tmp); applyMeta(tmp, meta); fsyncFile(tmp); }
    const got = await sha256File(tmp, opts.onBytes);
    if (got.sha256 !== sha256) skip('the contents are not identical');
    fresh = got.stamp;
    failpoint('dedupe:verified');
    swapIn({ target, tmp, backup, before: t0, fresh, point: 'dedupe', ready: (extra) => j.write({ t: 'state', n, state: 'ready', extra }) });
  } catch (e) {
    const end = e.settled ?? settle({ target, tmp, backup, orig, fresh });
    fsyncDir(dir);
    if (!j.broken) j.write({ t: 'state', n, state: end === 'new' ? 'done' : 'aborted' });
    throw e;
  }
  // From here the swap is complete. If this record is lost, recovery reaches the same answer.
  j.write({ t: 'state', n, state: 'done' });
  return { bytes: item.frees };
}

function compressCopy(src, dst) {
  const r = spawnSync('/usr/bin/ditto', ['--hfsCompression', src, dst], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw new Error(`ditto failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`ditto failed${r.stderr?.trim() ? `: ${r.stderr.trim()}` : ''}`);
}

/** Compresses one idle session with APFS compression, verifies every byte, and swaps it in. */
async function shrinkOne(j, n, item, opts, open) {
  const target = item.path;
  const dir = realParent(target);
  const t0 = lstat(target);
  if (!t0?.isFile()) skip('it is gone, or is not a plain file');
  if (item.stamp && JSON.stringify(stamp(t0)) !== JSON.stringify(item.stamp)) skip('it changed since the scan');
  const whyNot = shrinkBlockReason(target, t0, { now: Date.now(), days: opts.days ?? SHRINK_DAYS, open, allowSqlite: !!item.allowSqlite });
  if (whyNot) skip(whyNot);
  const odd = unusualMacMetadata(target);
  if (odd) skip(`${odd}, which could not be restored`);
  const blocksBefore = Number(t0.blocks) * 512;
  const priv = privateBytes([{ path: target, nlink: Number(t0.nlink), alloc: blocksBefore }]).get(target);
  if (priv == null) skip('its unshared size could not be measured');
  if (freeBytes(dir) < blocksBefore + 64e6) skip('there is not enough free space to make a compressed copy');
  const { sha256 } = await sha256File(target, opts.onBytes);
  const meta = metaOf(t0);
  const tmp = path.join(dir, `.deadweights-${j.id}-${n}.new`);
  const backup = path.join(dir, `.deadweights-${j.id}-${n}.orig`);
  if (lstat(tmp) || lstat(backup)) skip('leftover files from an earlier run are in the way');
  const orig = stamp(t0);
  j.write({ t: 'intent', n, op: 'shrink', target, display: item.display ?? null, tool: item.tool ?? null, sha256, size: Number(t0.size), blocksBefore, meta, orig, tmp, backup });
  let fresh = null;
  let blocksAfter = 0;
  try {
    failpoint('shrink:intent');
    compressCopy(target, tmp);
    failpoint('shrink:copied');
    const x0 = lstat(tmp);
    if (!x0?.isFile()) skip('the compressed copy was not written');
    if (Number(x0.size) !== Number(t0.size)) skip('the compressed copy has a different size');
    if (!isCompressedFlag(fileFlags([tmp]).get(tmp))) skip('the copy was not compressed');
    blocksAfter = Number(x0.blocks) * 512;
    if (blocksAfter >= blocksBefore) skip('compression did not save any blocks');
    if (priv <= blocksAfter) skip('compressing it would not free any disk blocks now');
    copyXattrs(target, tmp);
    applyMeta(tmp, meta);
    fsyncFile(tmp);
    const got = await sha256File(tmp, opts.onBytes);
    if (got.sha256 !== sha256) skip('the compressed copy is not identical');
    fresh = got.stamp;
    failpoint('shrink:verified');
    swapIn({ target, tmp, backup, before: t0, fresh, point: 'shrink', ready: (extra) => j.write({ t: 'state', n, state: 'ready', extra }) });
  } catch (e) {
    const end = e.settled ?? settle({ target, tmp, backup, orig, fresh });
    fsyncDir(dir);
    if (!j.broken) j.write({ t: 'state', n, state: end === 'new' ? 'done' : 'aborted' });
    if (e instanceof Error) e.message = redactPaths(e.message, [target, dir, tmp, backup], item.display ?? path.basename(target));
    throw e;
  }
  j.write({ t: 'state', n, state: 'done' });
  const after = Number(lstat(target).blocks) * 512;
  const saved = Math.max(0, priv - after);
  return { bytes: saved, saved, before: blocksBefore, after };
}

/** Compacts one closed SQLite database into a copy, proves equivalence, swaps atomically, and quarantines the original. */
async function compactOne(j, n, item, opts, open, procs) {
  const target = item.path;
  const dir = realParent(target);
  const t0 = lstat(target);
  if (!t0?.isFile()) skip('it is gone, or is not a plain file');
  if (item.stamp && JSON.stringify(stamp(t0)) !== JSON.stringify(item.stamp)) skip('it changed since the scan');
  const whyNot = compactBlockReason(target, t0, {
    open, running: procs.available ? procs.running : null, uses: procs.uses,
    tool: item.tool, proc: item.proc, minFree: opts.minFree ?? COMPACT_MIN_FREE,
  });
  if (whyNot) skip(whyNot);
  const odd = unusualMacMetadata(target);
  if (odd) skip(`${odd}, which could not be restored`);
  const blocksBefore = Number(t0.blocks) * 512;
  const priv = privateBytes([{ path: target, nlink: Number(t0.nlink), alloc: blocksBefore }]).get(target);
  if (priv == null) skip('its unshared size could not be measured');
  if (freeBytes(dir) < blocksBefore + (opts.spaceMargin ?? 64e6)) skip('there is not enough free space to make a compacted copy');
  const holder = path.join(stateDir(), 'quarantine', j.id);
  fs.mkdirSync(holder, { recursive: true, mode: 0o700 });
  if (lstat(holder).dev !== t0.dev) skip('it is on another volume; set DEADWEIGHTS_HOME to a folder on that volume to compact it');
  const quarantineOrig = path.join(holder, String(n));
  const { sha256 } = await sha256File(target, opts.onBytes);
  const meta = metaOf(t0);
  const tmp = path.join(dir, `.deadweights-${j.id}-${n}.new`);
  const backup = path.join(dir, `.deadweights-${j.id}-${n}.orig`);
  if (lstat(tmp) || lstat(backup) || lstat(quarantineOrig)) skip('leftover files from an earlier run are in the way');
  const orig = stamp(t0);
  j.write({
    t: 'intent', n, op: 'compact', target, display: item.display ?? null, tool: item.tool ?? null, proc: item.proc ?? null,
    to: quarantineOrig, sha256, size: Number(t0.size), blocksBefore, meta, orig, tmp, backup, weights: false,
  });
  let fresh = null;
  let compactSha256 = null;
  let blocksAfter = 0;
  try {
    failpoint('compact:intent');
    await compactToCopy(target, tmp);
    failpoint('compact:compacted');
    const x0 = lstat(tmp);
    if (!x0?.isFile()) skip('the compacted copy was not written');
    blocksAfter = Number(x0.blocks) * 512;
    if (blocksAfter >= blocksBefore) skip('compaction did not save any disk blocks');
    if (priv <= blocksAfter) skip('compacting it would not free any disk blocks now');
    copyXattrs(target, tmp);
    applyMeta(tmp, meta);
    fsyncFile(tmp);
    const got = await sha256File(tmp, opts.onBytes);
    fresh = got.stamp;
    compactSha256 = got.sha256;
    failpoint('compact:verified');

    // Re-verify app is still closed, no open handles on DB/WAL/SHM, and no sidecar appeared.
    const liveProcs = opts.procs ?? scanProcesses();
    if (!liveProcs.available) skip('running programs could not be listed');
    if (item.proc && liveProcs.running.has(item.proc.toLowerCase())) skip(`${item.tool || item.proc} is running`);
    if (liveProcs.uses(target) || liveProcs.uses(dir)) skip('a running program uses it');
    const openNow = openFiles();
    if (!openNow) skip('open files could not be listed, so it is not safe to change (is lsof available?)');
    if (sqliteOpenHolder(openNow, target, t0)) skip('it is open in another program');
    const sidecar = sqliteSidecarName(target);
    if (sidecar) skip(`leftover ${sidecar.slice(1).toUpperCase()} file present`);

    j.write({ t: 'state', n, state: 'ready', extra: { fresh, compactSha256, blocksAfter } });
    failpoint('compact:ready');
    const t1 = lstat(target);
    if (!t1 || !sameContentStamp(stamp(t1), orig)) skip('it changed while being compacted');
    fs.linkSync(target, backup);
    failpoint('compact:backup');
    fs.linkSync(backup, quarantineOrig);
    failpoint('compact:quarantined');
    const t2 = lstat(target);
    const x2 = lstat(tmp);
    if (!t2 || !sameContentStamp(stamp(t2), orig)) skip('it changed while being compacted');
    if (!x2 || !sameContentStamp(stamp(x2), fresh)) skip('the compacted copy changed while being checked');
    const openPre = openFiles();
    if (!openPre || sqliteOpenHolder(openPre, target, t2) || sqliteSidecarName(target)) skip('another program opened it before the swap');
    fs.renameSync(tmp, target);
    failpoint('compact:renamed');
    fsyncDir(dir);
    fsyncDir(holder);
    const openPost = openFiles();
    const bPost = lstat(backup);
    const tPost = lstat(target);
    if (
      !openPost
      || openPost.holder(backup, bPost)
      || sqliteOpenHolder(openPost, quarantineOrig, lstat(quarantineOrig))
      || (tPost && sqliteOpenHolder(openPost, target, tPost))
      || sqliteSidecarName(target)
      || !sameContentStamp(stamp(bPost), orig)
    ) {
      if (lstat(quarantineOrig) && sameInode(stamp(lstat(quarantineOrig)), orig)) { try { fs.unlinkSync(quarantineOrig); } catch { /* ignore */ } }
      const settled = settle({ target, tmp, backup, orig, fresh, shared: false }, { preferOld: true });
      fsyncDir(dir); fsyncDir(holder);
      const e = new Skip(settled === 'both' ? `another program wrote to it during the swap; both versions are kept, the earlier one at ${backup}` : 'another program opened it during the swap');
      throw Object.assign(e, { settled });
    }
    fs.unlinkSync(backup);
    failpoint('compact:unlinked');
    fsyncDir(dir);
  } catch (e) {
    cleanupSqliteTemps(tmp);
    const end = e.settled ?? settle({ target, tmp, backup, orig, fresh, shared: false });
    if (end !== 'new') {
      const qst = lstat(quarantineOrig);
      if (qst && sameInode(stamp(qst), orig)) { try { fs.unlinkSync(quarantineOrig); } catch { /* ignore */ } }
    }
    fsyncDir(dir);
    if (lstat(holder)) fsyncDir(holder);
    if (!j.broken) {
      const qst = lstat(quarantineOrig);
      j.write({ t: 'state', n, state: end === 'new' && fresh ? 'done' : 'aborted', extra: end === 'new' && qst ? { id: stamp(qst), compactSha256 } : undefined });
    }
    if (e instanceof Error) e.message = redactPaths(e.message, [target, dir, tmp, backup, quarantineOrig], item.display ?? path.basename(target));
    throw e;
  }
  const after = Number(lstat(target).blocks) * 512;
  const saved = Math.max(0, priv - after);
  const qst = lstat(quarantineOrig);
  j.write({ t: 'state', n, state: 'done', extra: { id: stamp(qst), compactSha256, bytes: saved, before: blocksBefore, after, saved } });
  return { bytes: saved, saved, before: blocksBefore, after, held: true, origBytes: blocksBefore };
}

/** Moves without ever overwriting. Links cannot be made to folders, nor on some filesystems. */
function moveNew(from, to, isDir) {
  if (lstat(to)) skip('something new is at its old place');
  if (!isDir) {
    try { fs.linkSync(from, to); failpoint('undoq:linked'); fs.unlinkSync(from); return; } catch (e) { if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) throw e; }
  }
  fs.renameSync(from, to);
}

async function quarantineOne(j, n, item, p) {
  const dir = realParent(p);
  const st = lstat(p);
  if (!st || (!st.isFile() && !st.isDirectory())) skip('it is gone, or is not a plain file or folder');
  if (uid() !== 0 && Number(st.uid) !== uid()) skip('owned by another user');
  const tree = measureTree(p);
  if (!tree.complete) skip('it could not be read completely');
  if (Math.floor(tree.newestMs) > Math.floor(item.newestMs)) skip('it changed since the scan');
  if (item.verifyBackup) {
    const procs = scanProcesses();
    const recheck = inspectCursorBackup({
      globalStorageDir: item.verifyBackup.globalStorageDir,
      running: procs.available ? procs.running : null,
      uses: procs.uses,
    });
    if (!recheck?.safe) skip(recheck?.why || 'backup failed pre-quarantine safety re-check');
  }
  requireIdle(openFiles(), p, st);
  const holder = path.join(stateDir(), 'quarantine', j.id);
  fs.mkdirSync(holder, { recursive: true, mode: 0o700 });
  if (lstat(holder).dev !== st.dev) skip('it is on another volume; set DEADWEIGHTS_HOME to a folder on that volume to reclaim it');
  const to = path.join(holder, String(n));
  const isDir = st.isDirectory();
  const bytes = Math.min(tree.allocated, item.frees);
  j.write({ t: 'intent', n, op: 'quarantine', target: p, to, id: stamp(st), dir: isDir, what: item.what, weights: !!item.weights, bytes, parent: metaOf(lstat(dir)) });
  failpoint('quarantine:intent');
  let moved = false;
  try {
    fs.renameSync(p, to);
    moved = true;
    failpoint('quarantine:moved');
    // What we moved must be what we checked. If anything slipped in, give it straight back.
    const now = measureTree(to);
    if (!sameFile(stamp(lstat(to)), stamp(st)) || now.logical !== tree.logical || now.files !== tree.files || now.newestMs !== tree.newestMs) skip('another program changed it at the same moment');
  } catch (e) {
    if (moved) { try { moveNew(to, p, lstat(to).isDirectory()); } catch { j.write({ t: 'state', n, state: 'done', extra: { id: stamp(lstat(to)), dir: lstat(to).isDirectory() } }); throw e; } }
    j.write({ t: 'state', n, state: 'aborted' });
    throw e;
  }
  fsyncDir(holder); fsyncDir(dir);
  j.write({ t: 'state', n, state: 'done' });
  return { bytes, held: true };
}

export const UNFINISHED = ['pending', 'ready', 'undoing', 'purging'];

/** Finishes or rolls back whatever a crash left half done. Only touches names written in our own journal. */
function recover() {
  const notes = [];
  for (const tx of listTransactions()) {
    const pending = [...tx.ops.values()].filter((o) => UNFINISHED.includes(o.state));
    if (!pending.length) continue;
    const j = Journal.reopen(tx.id);
    for (const o of pending) {
      const set = (state, extra) => j.write({ t: 'state', n: o.n, state, extra });
      try {
        if (o.op === 'dedupe' || o.op === 'shrink' || o.op === 'compact') {
          const label = labelOf(o);
          const dir = path.dirname(o.target);
          if (o.state === 'purging') {
            set(lstat(o.to) ? 'partly purged' : 'purged');
            continue;
          }
          if (!lstat(dir)) { notes.push(`${label}: its folder is not there, perhaps an unplugged disk. It will be tidied up when the folder is back.`); continue; }
          const undoing = o.state === 'undoing';
          const active = undoing ? { target: o.target, tmp: o.undoTmp, backup: o.undoBackup, orig: o.undoFrom, fresh: o.fresh, shared: o.undoShared } : o;
          if (o.op === 'compact' && !undoing) cleanupSqliteTemps(o.tmp);
          let settleOpts;
          if (active.backup) {
            const bst = lstat(active.backup);
            if (bst) {
              const open = openFiles();
              if (!open) { notes.push(`${label}: open files could not be listed, so the interrupted change was left for the next run.`); continue; }
              if (open.holder(active.backup, bst)) settleOpts = { preferOld: true, keepBackup: true };
            }
          }
          const end = settle(active, settleOpts);
          if (o.op === 'compact' && o.to) {
            const qst = lstat(o.to);
            if (undoing) {
              const tst = lstat(o.target);
              if (end === 'new' && o.fresh && qst && tst && sameInode(stamp(qst), stamp(tst))) {
                try { fs.unlinkSync(o.to); } catch { /* ignore */ }
              }
            } else if (end !== 'new' || !o.fresh) {
              if (qst && sameInode(stamp(qst), o.orig)) {
                try { fs.unlinkSync(o.to); } catch { /* ignore */ }
              }
            }
          }
          fsyncDir(dir);
          if (end === 'both') notes.push(`${label} was changed by another program after an interrupted run. Both versions are kept; the earlier one is ${path.basename(undoing ? o.undoBackup : o.backup)} in its folder.`);
          else notes.push(`Tidied up an interrupted change to ${label}. Its contents were not affected.`);
          if (undoing) set(end === 'new' && o.fresh ? 'undone' : 'done');
          else {
            const extra = o.op === 'compact' && end === 'new' && o.fresh && lstat(o.to) ? { id: stamp(lstat(o.to)) } : undefined;
            set(end === 'new' && o.fresh ? 'done' : 'aborted', extra);
          }
        } else if (o.state === 'purging') {
          set(lstat(o.to) ? 'partly purged' : 'purged');
        } else {
          const held = lstat(o.to);
          const back = lstat(o.target);
          if (held && back && sameFile(stamp(held), stamp(back))) { fs.unlinkSync(o.to); set(o.state === 'undoing' ? 'undone' : 'aborted'); } // one file, two names
          else if (held) set('done', { id: stamp(held), dir: held.isDirectory() });
          else set(o.state === 'undoing' ? 'undone' : 'aborted');
        }
      } catch (e) {
        const label = labelOf(o);
        const msg = redactPaths(e.message, [o.target, path.dirname(o.target), o.backup, o.undoBackup, o.tmp, o.undoTmp, o.to], label);
        notes.push(`Could not recover ${label}: ${msg}. Nothing was deleted.`);
      }
    }
    j.close();
  }
  return notes;
}

let lock = null;
async function withLock(fn) {
  refuseForeignRoot();
  lock = acquireLock();
  try { return await fn(recover()); } finally { lock.release(); lock = null; }
}
const stillLocked = () => { if (!lock?.held()) throw Object.assign(new Error('another run took over the lock, so this one stopped'), { lost: true }); };

/** Recovery on its own, so that what a person is asked to confirm is what will happen. */
export const tidy = () => withLock(async (notes) => notes);

export function applyPlan(items, opts = {}) {
  return withLock(async (notes) => {
    const j = Journal.create();
    const results = [];
    let n = 0;
    for (const item of items) {
      opts.onItem?.(item);
      for (const p of item.kind === 'dedupe' ? [item.path] : item.paths) {
        n++;
        try {
          stillLocked();
          const r = item.kind === 'dedupe' ? await dedupeOne(j, n, item, opts) : await quarantineOne(j, n, item, p, opts);
          results.push({ ok: true, path: p, kind: item.kind, ...r });
        } catch (e) {
          results.push({ ok: false, path: p, kind: item.kind, why: why(e) });
          if (j.broken || e.lost) { j.close(); return { id: j.id, results, notes, stopped: why(e) }; }
        }
      }
    }
    j.close();
    return { id: j.id, results, notes };
  });
}

export function shrinkPlan(items, opts = {}) {
  return withLock(async (notes) => {
    const probe = probeCompression(stateDir());
    if (!probe.ok) throw new Error(`compression is not working on this Mac: ${probe.why}. Nothing was changed.`);
    const open = openFiles();
    if (!open) throw new Error('open files could not be listed, so it is not safe to change anything (is lsof available?)');
    const j = Journal.create();
    const results = [];
    let n = 0;
    for (const item of items) {
      opts.onItem?.(item);
      n++;
      try {
        stillLocked();
        const r = await shrinkOne(j, n, item, opts, open);
        results.push({ ok: true, path: item.display ?? item.path, kind: 'shrink', ...r });
      } catch (e) {
        const label = item.display ?? path.basename(item.path);
        results.push({ ok: false, path: label, kind: 'shrink', why: redactPaths(why(e), [item.path, path.dirname(item.path)], label) });
        if (j.broken || e.lost) { j.close(); return { id: j.id, results, notes, stopped: why(e) }; }
      }
    }
    j.close();
    return { id: j.id, results, notes };
  });
}

export function compactPlan(items, opts = {}) {
  return withLock(async (notes) => {
    const open = openFiles();
    if (!open) throw new Error('open files could not be listed, so it is not safe to change anything (is lsof available?)');
    const procs = opts.procs ?? scanProcesses();
    if (!procs.available) throw new Error('running programs could not be listed, so it is not safe to compact databases');
    const j = Journal.create();
    const results = [];
    let n = 0;
    for (const item of items) {
      opts.onItem?.(item);
      n++;
      try {
        stillLocked();
        const r = await compactOne(j, n, item, opts, open, procs);
        results.push({ ok: true, path: item.display ?? item.path, kind: 'compact', ...r });
      } catch (e) {
        const label = item.display ?? path.basename(item.path);
        results.push({ ok: false, path: label, kind: 'compact', why: redactPaths(why(e), [item.path, path.dirname(item.path)], label) });
        if (j.broken || e.lost) { j.close(); return { id: j.id, results, notes, stopped: why(e) }; }
      }
    }
    j.close();
    return { id: j.id, results, notes };
  });
}

async function plainCopy(from, to, onBytes) {
  const src = fs.openSync(from, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let dst;
  try {
    dst = fs.openSync(to, 'wx', 0o600);
    // Not copyFile: it may clone, and the point of undo is a file that shares nothing.
    const buf = Buffer.allocUnsafe(8 * 1024 * 1024);
    for (let n; (n = fs.readSync(src, buf, 0, buf.length, null)) > 0;) {
      let off = 0;
      while (off < n) off += fs.writeSync(dst, buf, off, n - off);
      onBytes?.(n);
      await new Promise(setImmediate);
    }
    fs.fsyncSync(dst);
  } finally { fs.closeSync(src); if (dst !== undefined) fs.closeSync(dst); }
}

async function undoSwap(j, o, opts) {
  const verb = o.op === 'shrink' ? 'shrunk' : 'reclaimed';
  const dir = realParent(o.target);
  const st = lstat(o.target);
  if (!st?.isFile()) skip(`it was removed after it was ${verb}`);
  if (Number(st.size) !== o.size) skip(`it was modified after it was ${verb}, so it was left as it is`);
  requireIdle(openFiles(), o.target, st);
  if (freeBytes(dir) < o.size * 1.02 + 64e6) skip('there is not enough free space to give it its own copy again');
  const tmp = path.join(dir, `.deadweights-${j.id}-${o.n}.undo`);
  const backup = path.join(dir, `.deadweights-${j.id}-${o.n}.shared`);
  if (lstat(tmp) || lstat(backup)) skip('leftover files from an earlier run are in the way');
  const from = stamp(st);
  const state = (s, extra) => j.write({ t: 'state', n: o.n, state: s, extra });
  const shared = st.nlink > 1n;
  state('undoing', { undoShared: shared, undoTmp: tmp, undoBackup: backup, undoFrom: from, fresh: null });
  let fresh = null;
  try {
    failpoint('undo:intent');
    await plainCopy(o.target, tmp, opts.onBytes);
    failpoint('undo:copied');
    copyXattrs(o.target, tmp);
    applyMeta(tmp, o.meta);
    fsyncFile(tmp);
    const got = await sha256File(tmp, opts.onBytes);
    if (got.sha256 !== o.sha256) skip(`it was modified after it was ${verb}, so it was left as it is`);
    fresh = got.stamp;
    swapIn({ target: o.target, tmp, backup, before: st, fresh, point: 'undo', ready: (extra) => state('undoing', extra) });
  } catch (e) {
    const end = e.settled ?? settle({ target: o.target, tmp, backup, orig: from, fresh, shared });
    fsyncDir(dir);
    if (!j.broken) state(end === 'new' && fresh ? 'undone' : 'done');
    if (e instanceof Error) e.message = redactPaths(e.message, [o.target, dir, tmp, backup], o.op === 'shrink' && o.display ? o.display : path.basename(o.target));
    throw e;
  }
  state('undone');
}

async function undoCompact(j, o, opts) {
  if (o.state === 'partly purged') skip('part of it was already deleted for good when a purge was interrupted; what is left stays in quarantine');
  const held = lstat(o.to);
  if (!held || !o.id || !sameInode(stamp(held), o.id)) skip('the original database is no longer in quarantine');
  const dir = realParent(o.target);
  const st = lstat(o.target);
  if (!st?.isFile()) skip('it was removed after it was compacted');
  const procs = opts.procs ?? scanProcesses();
  if (!procs.available) skip('running programs could not be listed');
  if (o.proc && procs.running.has(o.proc.toLowerCase())) skip(`${o.tool || o.proc} is running`);
  if (procs.uses(o.target) || procs.uses(dir)) skip('a running program uses it');
  const open = openFiles();
  if (!open) skip('open files could not be listed, so it is not safe to change (is lsof available?)');
  if (sqliteOpenHolder(open, o.target, st)) skip('it is open in another program');
  const sidecar = sqliteSidecarName(o.target);
  if (sidecar) skip(`leftover ${sidecar.slice(1).toUpperCase()} file present`);
  const cur = await sha256File(o.target, opts.onBytes);
  if (o.compactSha256 && cur.sha256 !== o.compactSha256) skip('it was modified after it was compacted, so it was left as it is');
  const tmp = path.join(dir, `.deadweights-${j.id}-${o.n}.undo`);
  const backup = path.join(dir, `.deadweights-${j.id}-${o.n}.shared`);
  if (lstat(tmp) || lstat(backup)) skip('leftover files from an earlier run are in the way');
  const from = stamp(st);
  const state = (s, extra) => j.write({ t: 'state', n: o.n, state: s, extra });
  state('undoing', { undoShared: false, undoTmp: tmp, undoBackup: backup, undoFrom: from, fresh: null });
  let fresh = null;
  try {
    failpoint('undoc:intent');
    fs.linkSync(o.to, tmp);
    failpoint('undoc:linked');
    const got = await sha256File(tmp, opts.onBytes);
    if (got.sha256 !== o.sha256) skip('the quarantined original does not match its recorded checksum');
    fresh = got.stamp;
    state('undoing', { fresh });
    failpoint('undoc:ready');
    // Re-check app, open handles, and WAL/SHM/journal sidecars right before swap.
    const liveProcs = opts.procs ?? scanProcesses();
    if (!liveProcs.available) skip('running programs could not be listed');
    if (o.proc && liveProcs.running.has(o.proc.toLowerCase())) skip(`${o.tool || o.proc} is running`);
    if (liveProcs.uses(o.target) || liveProcs.uses(dir)) skip('a running program uses it');
    const openPre = openFiles();
    if (!openPre || sqliteOpenHolder(openPre, o.target, st) || sqliteSidecarName(o.target)) skip('another program opened it before the swap');
    const t1 = lstat(o.target);
    if (!t1 || !sameContentStamp(stamp(t1), from)) skip('it changed while being replaced');
    fs.linkSync(o.target, backup);
    failpoint('undoc:backup');
    const t2 = lstat(o.target);
    const x2 = lstat(tmp);
    if (!t2 || !sameContentStamp(stamp(t2), from)) skip('it changed while being replaced');
    if (!x2 || !sameContentStamp(stamp(x2), fresh)) skip('the original copy changed while being checked');
    const openPre2 = openFiles();
    if (!openPre2 || sqliteOpenHolder(openPre2, o.target, t2) || sqliteSidecarName(o.target)) skip('another program opened it before the swap');
    fs.renameSync(tmp, o.target);
    failpoint('undoc:renamed');
    fsyncDir(dir);
    const openPost = openFiles();
    const bPost = lstat(backup);
    const tPost = lstat(o.target);
    if (
      !openPost
      || openPost.holder(backup, bPost)
      || (tPost && sqliteOpenHolder(openPost, o.target, tPost))
      || sqliteSidecarName(o.target)
      || !sameContentStamp(stamp(bPost), from)
    ) {
      const settled = settle({ target: o.target, tmp, backup, orig: from, fresh, shared: false }, { preferOld: true });
      fsyncDir(dir);
      const e = new Skip(settled === 'both' ? `another program wrote to it during the swap; both versions are kept, the earlier one at ${backup}` : 'another program opened it during the swap');
      throw Object.assign(e, { settled });
    }
    fs.unlinkSync(backup);
    failpoint('undoc:unlinked');
    fsyncDir(dir);
    fs.unlinkSync(o.to);
    fsyncDir(path.dirname(o.to));
    try { fs.rmdirSync(path.dirname(o.to)); } catch { /* not empty */ }
  } catch (e) {
    const end = e.settled ?? settle({ target: o.target, tmp, backup, orig: from, fresh, shared: false });
    fsyncDir(dir);
    if (end === 'new' && fresh && lstat(o.to) && sameInode(stamp(lstat(o.to)), fresh)) {
      try { fs.unlinkSync(o.to); } catch { /* ignore */ }
    }
    if (!j.broken) state(end === 'new' && fresh ? 'undone' : 'done');
    if (e instanceof Error) e.message = redactPaths(e.message, [o.target, dir, tmp, backup, o.to], labelOf(o));
    throw e;
  }
  state('undone');
}

function undoQuarantine(j, o) {
  if (o.state === 'partly purged') skip('part of it was already deleted for good when a purge was interrupted; what is left stays in quarantine');
  const held = lstat(o.to);
  if (!held || !sameInode(stamp(held), o.id)) skip('it is no longer in quarantine');
  if (lstat(o.target)) skip('something new is at its old place; the original stays in quarantine');
  const dir = path.dirname(o.target);
  const recreated = !lstat(dir);
  fs.mkdirSync(dir, { recursive: true });
  realParent(o.target);
  j.write({ t: 'state', n: o.n, state: 'undoing' });
  try { moveNew(o.to, o.target, o.dir); } catch (e) { j.write({ t: 'state', n: o.n, state: 'done' }); throw e; }
  failpoint('undoq:moved');
  if (!recreated) { try { setTimes(dir, o.parent); } catch { /* cosmetic */ } }
  fsyncDir(dir);
  j.write({ t: 'state', n: o.n, state: 'undone' });
}

export function undo(id, opts = {}) {
  return withLock(async (notes) => {
    const tx = load(id);
    const ops = [...tx.ops.values()].filter((o) => ['done', 'partly purged'].includes(o.state)).reverse();
    const j = Journal.reopen(id);
    const results = [];
    for (const o of ops) {
      opts.onItem?.({ path: o.target });
      try {
        stillLocked();
        const label = labelOf(o);
        if (o.op === 'dedupe' || o.op === 'shrink') await undoSwap(j, o, opts);
        else if (o.op === 'compact') await undoCompact(j, o, opts);
        else undoQuarantine(j, o);
        results.push({ ok: true, path: label, kind: o.op });
      } catch (e) {
        const label = labelOf(o);
        results.push({ ok: false, path: label, kind: o.op, why: redactPaths(why(e), [o.target, path.dirname(o.target), o.backup, o.undoBackup, o.tmp, o.undoTmp, o.to], label) });
        if (j.broken || e.lost) break;
      }
    }
    j.close();
    return { id, results, notes, purged: [...tx.ops.values()].filter((o) => o.state === 'purged').length };
  });
}

/** True if a file marked as unfinished is in fact whole, going by its own name or header. */
async function isWholeModel(p) {
  const st = lstat(p);
  if (!st?.isFile() || st.size < 16n) return false;
  const fd = fs.openSync(p, 'r');
  try {
    const len = Buffer.alloc(8);
    fs.readSync(fd, len, 0, 8, 0);
    const n = Number(len.readBigUInt64LE());
    if (n > 2 && n < 100e6 && n + 8 <= Number(st.size)) {
      const head = Buffer.alloc(n);
      fs.readSync(fd, head, 0, n, 8);
      const ends = Object.values(JSON.parse(head.toString('utf8'))).map((t) => t?.data_offsets?.[1]).filter(Number.isFinite);
      if (ends.length && Math.max(...ends) + n + 8 <= Number(st.size)) return true;
    }
  } catch { /* not safetensors */ } finally { fs.closeSync(fd); }
  return false;
}

/**
 * Deletes quarantined data for good: only the operations a person confirmed,
 * and never what may be the last whole copy of a model.
 */
export function purge(id, { only, findTwin }) {
  return withLock(async (notes) => {
    const j = Journal.reopen(id);
    const results = [];
    const ops = [...load(id).ops.values()].filter((x) => (x.op === 'quarantine' || x.op === 'compact') && only.includes(x.n) && ['done', 'partly purged'].includes(x.state));
    for (const o of ops) {
      try {
        stillLocked();
        const held = lstat(o.to);
        const inside = path.join(stateDir(), 'quarantine', id, String(o.n));
        if (o.to !== inside || !held || !sameInode(stamp(held), o.id)) skip('it is not in quarantine');
        if (held.isFile() && o.op !== 'compact') {
          const named = /[0-9a-f]{64}/.exec(path.basename(o.target))?.[0];
          const { sha256 } = await sha256File(o.to);
          const whole = o.weights || (named && named === sha256) || (await isWholeModel(o.to));
          if (whole && !(await findTwin(o.to, sha256))) skip('this may be your last copy of these model weights, so it stays in quarantine');
        }
        j.write({ t: 'state', n: o.n, state: 'purging' });
        failpoint('purge:start');
        fs.rmSync(o.to, { recursive: true });
        j.write({ t: 'state', n: o.n, state: 'purged' });
        results.push({ ok: true, path: labelOf(o), bytes: o.op === 'compact' ? o.blocksBefore : o.bytes });
      } catch (e) {
        if (!j.broken && load(id).ops.get(o.n).state === 'purging') j.write({ t: 'state', n: o.n, state: 'partly purged' });
        results.push({ ok: false, path: labelOf(o), why: redactPaths(why(e), [o.target, path.dirname(o.target), o.to], labelOf(o)) });
        if (j.broken || e.lost) break;
      }
    }
    j.close();
    try { fs.rmdirSync(path.join(stateDir(), 'quarantine', id)); } catch { /* not empty */ }
    return { id, results, notes };
  });
}
