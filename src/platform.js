import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMac, isWin, stateDir } from './util.js';

const HELPER = fileURLToPath(new URL('../helper/fsprobe.pl', import.meta.url));

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  return { ok: !r.error && r.status === 0, out: r.stdout ?? '', err: (r.stderr || r.error?.message || '').trim(), status: r.status };
}
const perl = (args, input) => run('/usr/bin/perl', [HELPER, ...args], { input });

const LINUX_COW = new Map([[0x9123683e, 'btrfs'], [0x58465342, 'xfs'], [0xca451a4e, 'bcachefs'], [0x2fc12fc1, 'zfs']]);
const LINUX_PLAIN = new Map([[0xef53, 'ext4'], [0x01021994, 'tmpfs'], [0xf2f52010, 'f2fs']]);
const NETWORK = new Map([[0x6969, 'nfs'], [0xff534d42, 'cifs'], [0xfe534d42, 'smb2'], [0x01021997, '9p'], [0x65735546, 'fuse'], [0x794c7630, 'overlay']]);

let macMounts;
/** { type, cow, supported }: whether copy-on-write clones are expected on the volume holding `p`. */
export function volume(p) {
  if (isWin) return { type: 'windows', cow: false, supported: false };
  if (isMac) {
    macMounts ??= run('/sbin/mount', []).out.split('\n').map((l) => /^.* on (.*) \((\w+)/.exec(l)).filter(Boolean)
      .map((m) => ({ at: m[1], type: m[2] })).sort((a, b) => b.at.length - a.at.length);
    // The data volume is mounted at /System/Volumes/Data but reached through firmlinks at /.
    const m = macMounts.find((x) => p === x.at || p.startsWith(x.at === '/' ? '/' : `${x.at}/`));
    const type = m?.type ?? 'unknown';
    return { type, cow: type === 'apfs', supported: type === 'apfs' || type === 'hfs' };
  }
  let t;
  try { t = fs.statfsSync(p).type >>> 0; } catch { return { type: 'unknown', cow: false, supported: false }; }
  if (LINUX_COW.has(t)) return { type: LINUX_COW.get(t), cow: true, supported: true };
  if (LINUX_PLAIN.has(t)) return { type: LINUX_PLAIN.get(t), cow: false, supported: true };
  return { type: NETWORK.get(t) ?? `0x${t.toString(16)}`, cow: false, supported: false };
}

export function freeBytes(p) {
  const s = fs.statfsSync(p);
  return s.bavail * s.bsize;
}

/**
 * Bytes that only this file holds: a floor on what replacing or removing it frees.
 * null means the platform could not tell us, which callers must not treat as a saving.
 */
export function privateBytes(files) {
  const out = new Map();
  const ask = [];
  for (const f of files) {
    if (f.nlink > 1) out.set(f.path, 0);
    else if (!volume(f.path).cow) out.set(f.path, f.alloc);
    else ask.push(f);
  }
  if (ask.length) {
    const r = perl(['private'], ask.map((f) => `${f.path}\0`).join(''));
    const lines = r.ok ? r.out.split('\n') : [];
    ask.forEach((f, i) => {
      const m = /^ok (\d+) (\S+)$/.exec(lines[i] ?? '');
      // Compressed extents report uncompressed lengths, so no figure is better than a wrong one.
      out.set(f.path, m && m[2] === '-' ? Math.min(Number(m[1]), f.alloc) : null);
    });
  }
  return out;
}

/** A real copy-on-write clone or an exception. Never falls back to copying bytes. */
export function cloneFile(src, dst) {
  if (!isMac) {
    try {
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE);
    } catch (e) { if (e.code !== 'EEXIST') fs.rmSync(dst, { force: true }); throw e; }
    return;
  }
  const r = perl(['clone', src, dst]);
  if (r.ok) return;
  if (fs.existsSync(dst)) throw new Error(`clone failed: ${r.err}`);
  const js = 'function run(a){ObjC.bindFunction("clonefile",["int",["string","string","unsigned int"]]);return $.clonefile(a[0],a[1],1)}';
  const j = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', js, src, dst]);
  if (!(j.ok && j.out.trim() === '0' && fs.existsSync(dst))) throw new Error(`clone failed: ${r.err || j.err}`);
}

export const sameXattrs = (a, b) => perl(['same', a, b]).ok;

const UF_COMPRESSED = 0x20;
/** macOS file flags for many paths at once; null where they could not be read. */
export function fileFlags(paths) {
  const out = new Map();
  if (!isMac) { for (const p of paths) out.set(p, 0); return out; }
  for (let i = 0; i < paths.length; i += 256) {
    const chunk = paths.slice(i, i + 256);
    const r = run('/usr/bin/stat', ['-f', '%f', ...chunk]);
    const lines = r.out.split('\n').filter((l) => l !== '');
    if (!r.ok || lines.length !== chunk.length) { for (const p of chunk) out.set(p, null); continue; }
    chunk.forEach((p, j) => { const n = Number(lines[j]); out.set(p, Number.isInteger(n) ? n : null); });
  }
  return out;
}
export const isCompressedFlag = (flags) => flags != null && (flags & UF_COMPRESSED) !== 0;

/** Proves ditto really writes compressed files; some macOS versions exit 0 without compressing. */
export function probeCompression(base = stateDir()) {
  if (!isMac) return { ok: false, why: 'shrink needs macOS APFS compression' };
  const dir = path.join(base, `.deadweights-shrink-probe-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  try {
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true, mode: 0o700 });
    const src = path.join(dir, 'probe.txt');
    fs.writeFileSync(src, 'deadweights compression probe\n'.repeat(40000), { mode: 0o600 });
    const before = fs.lstatSync(src, { bigint: true });
    const r = run('/usr/bin/ditto', ['--hfsCompression', src, path.join(dir, 'out')]);
    if (!r.ok) return { ok: false, why: `ditto failed${r.err ? `: ${r.err}` : ''}` };
    const dst = path.join(dir, 'out', 'probe.txt');
    let st;
    try { st = fs.lstatSync(dst, { bigint: true }); } catch { return { ok: false, why: 'ditto did not write the compressed copy' }; }
    if (Number(st.size) !== Number(before.size)) return { ok: false, why: 'ditto changed the file size' };
    const flags = fileFlags([dst]).get(dst);
    if (!isCompressedFlag(flags) || Number(st.blocks) >= Number(before.blocks)) {
      return { ok: false, why: 'ditto did not compress the probe file; this macOS version may skip compression' };
    }
    return { ok: true };
  } catch (e) { return { ok: false, why: e.message }; } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
}

export function copyXattrs(from, to) {
  const r = perl(['xattrs', from, to]);
  if (!r.ok) throw new Error(`could not preserve extended attributes: ${r.err}`);
}

/** macOS file flags (locked, hidden) and ACLs are not something we can restore, so such files are skipped. */
export function unusualMacMetadata(p) {
  if (!isMac) return null;
  const r = run('/bin/ls', ['-ldO', p], { env: { ...process.env, LC_ALL: 'C' } });
  const m = /^(\S{10})([+@ ]?)\s+\d+\s+\S+\s+.*?\s+(\S+)\s+\d+\s/.exec(r.out);
  if (!r.ok || !m) return 'its flags could not be read';
  const acl = run('/bin/ls', ['-lde', p]).out.split('\n').slice(1).some((l) => /^\s+\d+:/.test(l));
  if (acl) return 'it has an access control list';
  return m[3] === '-' ? null : `it has file flags (${m[3]})`;
}

const devKey = (dev, ino) => `${BigInt.asUintN(32, BigInt(dev))}:${ino}`;
/** One spelling per file on macOS, where case, accents and the data-volume prefix can vary. */
const canon = (p) => (isMac ? p.replace(/^\/System\/Volumes\/Data(?=\/)/, '').normalize('NFC').toLowerCase() : p);

/**
 * Who has which files open. Returns null when that cannot be determined fully,
 * and callers must then refuse to change anything.
 */
export function openFiles() {
  if (isWin) return null;
  const byId = new Map();
  const paths = new Map();
  const commands = [];
  if (isMac) {
    const env = { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
    const r = run('/usr/sbin/lsof', ['-nP', '-w', '-F', 'pfDin'], { timeout: 120000, env });
    // lsof exits 1 over harmless warnings. A signal, a timeout or a full buffer means a partial list.
    if (r.status == null || !r.out.includes('\nn/')) return null;
    let pid = 0;
    let dev = null;
    for (const l of r.out.split('\n')) {
      const v = l.slice(1);
      if (l[0] === 'p') { pid = Number(v); dev = null; } else if (l[0] === 'f') dev = null;
      else if (pid === process.pid) continue;
      else if (l[0] === 'D') dev = v;
      else if (l[0] === 'i' && dev && /^\d+$/.test(v)) byId.set(devKey(dev, v), pid);
      else if (l[0] === 'n' && l[1] === '/') paths.set(canon(v), pid);
    }
    const ps = run('/bin/ps', ['-axww', '-o', 'pid=,args='], { env });
    if (!ps.ok) return null;
    for (const l of ps.out.split('\n')) { const m = /^\s*(\d+)\s+(.*)$/.exec(l); if (m && Number(m[1]) !== process.pid) commands.push([Number(m[1]), canon(m[2])]); }
  } else {
    let pids;
    try { pids = fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x)); } catch { return null; }
    if (!pids.length) return null;
    for (const d of pids) {
      const pid = Number(d);
      if (pid === process.pid) continue;
      for (const l of ['cwd', 'exe']) { try { paths.set(fs.readlinkSync(`/proc/${d}/${l}`), pid); } catch { /* other user */ } }
      try { commands.push([pid, fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').replaceAll('\0', ' ')]); } catch { /* exited */ }
      try {
        for (const fd of fs.readdirSync(`/proc/${d}/fd`)) {
          try {
            const link = `/proc/${d}/fd/${fd}`;
            const st = fs.statSync(link, { bigint: true });
            if (st.isFile() || st.isDirectory()) { byId.set(devKey(st.dev, st.ino), pid); paths.set(fs.readlinkSync(link), pid); }
          } catch { /* closed meanwhile */ }
        }
        for (const l of fs.readFileSync(`/proc/${d}/maps`, 'utf8').split('\n')) { const i = l.indexOf('/'); if (i > 0) paths.set(l.slice(i), pid); }
      } catch { /* other user */ }
    }
  }
  return {
    /** pid using this file; for a directory, also anything open, running or named on a command line below it. */
    holder(p, st) {
      const c = canon(p);
      const hit = byId.get(devKey(st.dev, st.ino)) ?? paths.get(c);
      if (hit) return hit;
      if (st.isDirectory()) {
        for (const [q, pid] of paths) if (q.startsWith(c + path.sep)) return pid;
        for (const [pid, args] of commands) if (args.includes(c + path.sep)) return pid;
      }
      return null;
    },
  };
}
