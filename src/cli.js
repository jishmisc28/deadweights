import path from 'node:path';
import { parseArgs } from 'node:util';
import { scan } from './scan.js';
import { buildFindings, render, shown, style, age } from './report.js';
import { applyPlan, compactPlan, purge, shrinkPlan, tidy, undo, UNFINISHED } from './apply.js';
import { listTransactions, load, unaccounted } from './journal.js';
import { choose, ask } from './ui.js';
import { scanProcesses } from './procs.js';
import { sha256File } from './hash.js';
import { readStores } from './stores.js';
import { openFiles } from './platform.js';
import { compactCandidates } from './compact.js';
import { shrinkCandidates } from './shrink.js';
import { brief, clean, home, lstat, uid, human, parseSize, tilde, VERSION } from './util.js';

const HELP = `deadweights ${VERSION}: what local AI really costs this machine, and how to get it back

  deadweights                    scan and report; changes nothing
  deadweights reclaim            choose what to recover, confirm, recover it
  deadweights compact            compact closed SQLite databases; original kept in quarantine
  deadweights shrink             compress idle old sessions on APFS; keeps every byte
  deadweights undo [id]          reverse the latest (or a given) reclaim, compact or shrink
  deadweights history            past reclaims, compacts, shrinks and what can still be undone
  deadweights purge <id>         delete quarantined data for good
  deadweights ps                 AI processes, memory and ports
  deadweights stop <pid>         ask one AI process to exit; cannot be undone

Scan options
  --json            machine-readable output
  --all             list everything, not only the largest
  --verify          hash every possible duplicate, with no time limit
  --budget <sec>    time allowed for hashing (default 40)
  --path <folder>   also look here; repeatable
  --min-size <n>    ignore duplicates smaller than this (default 1MB)
  --idle <days>     days a cache must be unchanged (default 14)
  --no-cache        do not read or write remembered hashes
  --share           print a totals-only card to share; no paths or names

Reclaim options
  --dry-run         show the plan and stop
  --select <ids>    comma-separated ids from --dry-run or --json
  --yes             skip the confirmation; needs --select
  --hardlink        allow hard links where the disk cannot clone

Shrink / compact options
  --dry-run         show eligible items and what is skipped; changes nothing
  --select <ids>    comma-separated ids from --dry-run or --json
  --yes             skip the confirmation; needs --select
`;
const EXIT = { ok: 0, error: 1, usage: 2, partial: 3 };

const options = {
  json: { type: 'boolean' }, all: { type: 'boolean' }, verify: { type: 'boolean' }, budget: { type: 'string' }, path: { type: 'string', multiple: true },
  'min-size': { type: 'string' }, idle: { type: 'string' }, 'no-cache': { type: 'boolean' }, share: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, select: { type: 'string' },
  yes: { type: 'boolean' }, hardlink: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
};
const positive = (v, name) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw new Error(`${name} needs a number`); return n; };

function progress() {
  if (!process.stderr.isTTY) return undefined;
  let last = 0;
  return (done, total) => {
    if (Date.now() - last < 200 && done < total) return;
    last = Date.now();
    process.stderr.write(done >= total ? '\r\x1b[K' : `\r\x1b[KComparing model files: ${human(done)} of ${human(total)}`);
  };
}

function scanOptions(v) {
  return {
    paths: v.path ?? [], cache: !v['no-cache'] && !(uid() === 0 && Number(lstat(home())?.uid ?? 0) !== 0), hardlink: !!v.hardlink, progress: progress(),
    budgetMs: v.verify ? Infinity : v.budget != null ? positive(v.budget, '--budget') * 1000 : 40000,
    ...(v['min-size'] != null && { minSize: parseSize(v['min-size']) }), ...(v.idle != null && { idleDays: positive(v.idle, '--idle') }),
  };
}

/** Everything in a report that reclaim is able to act on. */
export function reclaimItems(r) {
  const items = [];
  for (const d of r.duplicates) for (const c of d.copies) {
    if (c.skip) continue;
    items.push({
      id: c.id, kind: 'dedupe', path: c.path, stamp: c.stamp, keep: d.keep, method: c.method, frees: c.frees, size: d.size,
      label: `Duplicate  ${clean(c.model ?? tilde(c.path))} (${c.tool})`,
      detail: `${c.method === 'clone' ? 'clone' : 'hard link'} of ${brief(d.keep.path)}${d.status === 'verified' ? '' : ' · will be verified first'}`,
    });
  }
  for (const p of r.partials) if (!p.blocked) items.push({ id: p.id, kind: 'quarantine', what: 'unfinished download', paths: p.paths, newestMs: p.newestMs, frees: p.frees, label: `Unfinished download  ${clean(p.model ?? 'name unknown')} (${p.tool})`, detail: `last changed ${age(p.newestMs)}` });
  for (const a of r.agents) if (!a.blocked) items.push({
    id: a.id, kind: 'quarantine', what: `${a.tool} ${a.what}`, paths: a.paths ?? [a.path], newestMs: a.newestMs, frees: a.frees ?? a.allocated,
    cannotRecreate: !!a.cannotRecreate,
    ...(a.kind === 'backup' && { verifyBackup: { globalStorageDir: path.dirname(a.path) } }),
    label: `${a.tool} ${a.what}`,
    detail: a.cannotRecreate ? `${tilde(a.path)} · cannot be recreated` : tilde(a.path),
  });
  for (const u of r.unreferenced) if (!u.blocked) items.push({ id: u.id, kind: 'quarantine', what: 'unreferenced blob', weights: true, paths: [u.path], newestMs: lstat(u.path) ? Number(lstat(u.path).mtimeMs) : 0, frees: u.frees ?? 0, label: `Unreferenced blob (${u.tool})`, detail: `${brief(u.path)} · may be your only copy` });
  return items;
}

const print = (s = '') => process.stdout.write(`${s}\n`);

function showResult(r, s) {
  for (const n of r.notes) print(s.yellow(`  ! ${clean(n)}`));
  for (const x of r.results) print(x.ok ? `  ${s.green('done')}  ${shown(x.path, 9)}` : `  ${s.yellow('left')}  ${shown(x.path, 9)}\n        ${clean(x.why)}`);
  if (r.stopped) print(s.red(`\n  Stopped early: ${clean(r.stopped)}`));
}

/** Recovers from an interrupted run before anything is listed or confirmed. */
async function tidyFirst(s) {
  const needed = listTransactions().some((t) => [...t.ops.values()].some((o) => UNFINISHED.includes(o.state)));
  if (needed) { for (const n of await tidy()) process.stderr.write(`${s.yellow(`  ! ${clean(n)}`)}\n`); }
  return needed;
}

async function reclaim(v) {
  const s = style();
  if (!v['dry-run']) await tidyFirst(s);
  const items = reclaimItems(await scan({ ...scanOptions(v), processes: true, recordGrowth: false, checkDoubleStorage: false }));
  let chosen;
  if (v.select != null) {
    const ids = v.select.split(',').map((x) => x.trim()).filter(Boolean);
    const bad = ids.filter((id) => !items.some((i) => i.id === id));
    if (bad.length) { process.stderr.write(`deadweights: not reclaimable right now: ${bad.map(clean).join(', ')}\n`); return EXIT.usage; }
    chosen = items.filter((i) => ids.includes(i.id));
  } else if (v.yes) { process.stderr.write('deadweights: --yes needs --select, so that nothing is chosen for you\n'); return EXIT.usage; }
  if (v['dry-run']) {
    const list = chosen ?? items;
    if (v.json) print(JSON.stringify(list.map(({ id, kind, method, what, frees, path, paths, keep }) => ({ id, kind, method, what, frees, paths: paths ?? [path], keep: keep?.path })), null, 2));
    else { for (const i of list) print(`  ${i.id}  ${human(i.frees).padStart(8)}  ${i.label}\n                      ${s.dim(i.detail)}`); print(list.length ? '\n  Nothing was changed.' : '  Nothing to reclaim.'); }
    return EXIT.ok;
  }
  if (!items.length) { print('Nothing to reclaim.'); return EXIT.ok; }
  if (!chosen) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) { process.stderr.write('deadweights: no terminal to choose in; use --dry-run, then --select <ids> --yes\n'); return EXIT.usage; }
    chosen = await choose(items, 'What do you want back? Nothing is selected yet.');
  }
  if (!chosen?.length) { print('Nothing selected. Nothing was changed.'); return EXIT.ok; }

  const dedupe = chosen.filter((i) => i.kind === 'dedupe');
  const quarantine = chosen.filter((i) => i.kind === 'quarantine');
  const total = (l) => human(l.reduce((n, i) => n + i.frees, 0));
  if (!v.yes) {
    print();
    if (dedupe.length) print(`  Replace ${dedupe.length === 1 ? '1 duplicate' : `${dedupe.length} duplicates`} with shared copies after comparing every byte. Frees about ${total(dedupe)} now.`);
    if (dedupe.some((i) => i.method === 'hardlink')) print(s.yellow('  Hard links make two paths one file: writing to either changes both.'));
    if (quarantine.length) print(`  Move ${quarantine.length === 1 ? '1 item' : `${quarantine.length} items`} to quarantine. The ${total(quarantine)} comes back only when you purge.`);
    if (quarantine.some((i) => i.cannotRecreate)) print(s.yellow('  Recordings and screenshots cannot be recreated once purged. They move to quarantine first, with undo.'));
    if (uid() !== 0) print('  Quit programs that use these files first. Those run by other users cannot be detected.');
    print('  `deadweights undo` reverses this, unless you change or purge the files first.\n');
    if (!/^y(es)?$/i.test(await ask('  Go ahead? [y/N] '))) { print('  Nothing was changed.'); return EXIT.ok; }
  }
  const r = await applyPlan(chosen, { onItem: (i) => process.stderr.isTTY && process.stderr.write(`\r\x1b[KWorking on ${i.label}`) });
  if (process.stderr.isTTY) process.stderr.write('\r\x1b[K');
  const ok = r.results.filter((x) => x.ok);
  if (v.json) print(JSON.stringify(r, null, 2));
  else {
    showResult(r, s);
    const freed = ok.filter((x) => !x.held).reduce((n, x) => n + x.bytes, 0);
    const held = ok.filter((x) => x.held).reduce((n, x) => n + x.bytes, 0);
    print();
    if (freed) print(`  Freed ${s.bold(human(freed))}. Snapshots and backups can hold on to the space for a while.`);
    if (held) print(`  ${human(held)} is in quarantine and still uses disk space.\n  To free it for good: deadweights purge ${r.id}`);
    if (ok.length) print(`  To reverse this: deadweights undo ${r.id}`);
  }
  return ok.length === r.results.length ? EXIT.ok : EXIT.partial;
}

const latest = (state, op) => listTransactions().reverse().find((t) => [...t.ops.values()].some((o) => o.state === state && (!op || o.op === op)))?.id;

const VENDOR_SQLITE_FIX = "use the vendor's own fix (quit the app and run its database repair or compaction; back up the file first); deadweights will not touch it";

function shrinkByTool(items) {
  const m = new Map();
  for (const i of items) {
    const r = m.get(i.tool) ?? m.set(i.tool, { tool: i.tool, files: 0, size: 0, allocated: 0 }).get(i.tool);
    r.files++; r.size += i.size; r.allocated += i.allocated;
  }
  return [...m.values()].sort((a, b) => b.allocated - a.allocated);
}

function showShrinkSkipped(r, s) {
  for (const k of r.skipped.slice(0, 8)) print(s.dim(`  skipped ${k.files} file${k.files === 1 ? '' : 's'}, ${human(k.allocated)}: ${k.reason}`));
  if (r.skipped.length > 8) print(s.dim(`  skipped ... ${r.skipped.length - 8} more reasons`));
  if (r.sqlite.length) {
    const live = r.sqlite.filter((x) => x.live);
    const liveBytes = live.reduce((n, x) => n + x.allocated, 0);
    const totalBytes = r.sqlite.reduce((n, x) => n + x.allocated, 0);
    print(s.dim(`  SQLite databases left alone: ${r.sqlite.length}, ${human(totalBytes)}${live.length ? `; live: ${live.length}, ${human(liveBytes)}` : ''}`));
    if (live.length) print(s.dim(`    ${live.slice(0, 4).map((x) => `${x.tool} ${age(x.mtimeMs)} ${human(x.allocated)} (${x.why})`).join('; ')}${live.length > 4 ? `; +${live.length - 4} more` : ''}`));
    print(s.dim(`    ${VENDOR_SQLITE_FIX}.`));
  }
}

async function shrink(v) {
  const s = style();
  if (!v['dry-run'] && process.platform !== 'darwin') { process.stderr.write('deadweights: shrink needs macOS APFS; it changes nothing here\n'); return EXIT.error; }
  if (!v['dry-run']) await tidyFirst(s);
  const open = openFiles();
  if (!open) { process.stderr.write('deadweights: open files could not be listed, so shrink will not change anything\n'); return EXIT.error; }
  const found = shrinkCandidates({ open });
  const items = found.items.map((a) => ({ ...a, label: `Shrink  ${a.tool} ${a.what}`, detail: `${a.display} · last changed ${age(a.mtimeMs)}` }));
  if (v['dry-run']) {
    const ids = v.select != null ? new Set(v.select.split(',').map((x) => x.trim()).filter(Boolean)) : null;
    const list = ids ? items.filter((i) => ids.has(i.id)) : items;
    const byTool = shrinkByTool(list);
    if (v.json) print(JSON.stringify({
      items: list.map(({ id, kind, display, tool, what, size, allocated, mtimeMs, ageDays }) => ({ id, kind, display, tool, what, size, allocated, mtimeMs, ageDays })),
      byTool, skipped: found.skipped,
      sqlite: found.sqlite.map(({ path: _p, ...x }) => x),
    }, null, 2));
    else {
      if (!list.length) print('  Nothing to shrink.');
      for (const i of list) print(`  ${i.id}  ${human(i.allocated).padStart(8)}  ${i.label}\n                      ${s.dim(i.detail)}`);
      if (byTool.length) {
        print();
        print(`  ${s.bold('Eligible old sessions by tool')} ${s.dim('(current disk blocks; the real saving is measured on compression)')}`);
        for (const t of byTool) print(`  ${human(t.allocated).padStart(8)}  ${t.tool}: ${t.files} file${t.files === 1 ? '' : 's'}, ${human(t.size)} logical`);
      }
      showShrinkSkipped(found, s);
      print('\n  Nothing was changed. Real blocks saved are measured only when files are actually compressed.');
    }
    return EXIT.ok;
  }
  let chosen;
  if (v.select != null) {
    const ids = v.select.split(',').map((x) => x.trim()).filter(Boolean);
    const bad = ids.filter((id) => !items.some((i) => i.id === id));
    if (bad.length) { process.stderr.write(`deadweights: not eligible to shrink right now: ${bad.map(clean).join(', ')}\n`); return EXIT.usage; }
    chosen = items.filter((i) => ids.includes(i.id));
  } else if (v.yes) { process.stderr.write('deadweights: --yes needs --select, so that nothing is chosen for you\n'); return EXIT.usage; }
  if (!items.length) { print('Nothing to shrink.'); showShrinkSkipped(found, s); return EXIT.ok; }
  if (!chosen) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) { process.stderr.write('deadweights: no terminal to choose in; use --dry-run, then --select <ids> --yes\n'); return EXIT.usage; }
    chosen = await choose(items.map((i) => ({ ...i, frees: i.allocated })), 'Which old sessions should be compressed? Nothing is selected yet.');
  }
  if (!chosen?.length) { print('Nothing selected. Nothing was changed.'); return EXIT.ok; }
  const total = human(chosen.reduce((n, i) => n + i.allocated, 0));
  if (!v.yes) {
    print();
    print(`  Compress ${chosen.length === 1 ? '1 old session file' : `${chosen.length} old session files`} (${total} on disk) with APFS compression.`);
    print('  Every byte stays, files read as before, and undo writes plain copies back.');
    print('  Each compressed copy is hashed in full and swapped atomically; real blocks saved are measured after each file.');
    if (uid() !== 0) print('  Quit programs that use these sessions first. Files open or changed are left alone.');
    print('  `deadweights undo` reverses this, unless you change the files first.\n');
    if (!/^y(es)?$/i.test(await ask('  Go ahead? [y/N] '))) { print('  Nothing was changed.'); return EXIT.ok; }
  }
  const r = await shrinkPlan(chosen, { onItem: (i) => process.stderr.isTTY && process.stderr.write(`\r\x1b[KWorking on ${i.label}`) });
  if (process.stderr.isTTY) process.stderr.write('\r\x1b[K');
  const ok = r.results.filter((x) => x.ok);
  if (v.json) print(JSON.stringify(r, null, 2));
  else {
    showResult(r, s);
    const saved = ok.reduce((n, x) => n + x.saved, 0);
    const before = ok.reduce((n, x) => n + x.before, 0);
    const after = ok.reduce((n, x) => n + x.after, 0);
    print();
    if (saved) print(`  Saved ${s.bold(human(saved))} of real disk blocks (${human(before)} -> ${human(after)} allocated). Every file still holds the same bytes.`);
    if (ok.length) print(`  To restore plain copies: deadweights undo ${r.id}`);
  }
  return ok.length === r.results.length ? EXIT.ok : EXIT.partial;
}

async function compact(v) {
  const s = style();
  if (!v['dry-run']) await tidyFirst(s);
  const open = openFiles();
  if (!open) { process.stderr.write('deadweights: open files could not be listed, so compact will not change anything\n'); return EXIT.error; }
  const procs = scanProcesses();
  if (!procs.available) { process.stderr.write('deadweights: running programs could not be listed, so compact will not change anything\n'); return EXIT.error; }
  const found = compactCandidates({ open, running: procs.running, uses: procs.uses });
  const items = found.items.map((a) => ({
    ...a, frees: a.freeBytes,
    label: `Compact  ${a.tool} ${a.what}`,
    detail: `${a.display} · ${human(a.freeBytes)} free pages${a.estimate ? ' (estimate, WAL mode)' : ''}`,
  }));
  if (v['dry-run']) {
    const ids = v.select != null ? new Set(v.select.split(',').map((x) => x.trim()).filter(Boolean)) : null;
    const list = ids ? items.filter((i) => ids.has(i.id)) : items;
    if (v.json) print(JSON.stringify({
      items: list.map(({ id, kind, display, tool, what, size, allocated, pageSize, pageCount, freePages, freeBytes, estimate, mtimeMs, ageDays }) => ({
        id, kind, display, tool, what, size, allocated, pageSize, pageCount, freePages, freeBytes, estimate, mtimeMs, ageDays,
      })),
      skipped: found.skipped,
      summary: found.summary,
    }, null, 2));
    else {
      if (!list.length) print('  Nothing to compact.');
      for (const i of list) print(`  ${i.id}  ${human(i.freeBytes).padStart(8)}  ${i.label}\n                      ${s.dim(i.detail)}`);
      const sm = found.summary;
      print();
      print(s.dim(`  Databases scanned: ${sm.totalDbs} (${human(sm.totalAllocated)}), free pages: ${human(sm.totalFreeBytes)} (${human(sm.exactFreeBytes)} exact, ${human(sm.walFreeBytes)} WAL estimate)`));
      for (const k of found.skipped.slice(0, 8)) print(s.dim(`  skipped ${k.files} database${k.files === 1 ? '' : 's'}, ${human(k.allocated)}: ${k.reason}`));
      print('\n  Nothing was changed. Compaction keeps the original in quarantine; space returns at `deadweights purge <id>`.');
    }
    return EXIT.ok;
  }
  let chosen;
  if (v.select != null) {
    const ids = v.select.split(',').map((x) => x.trim()).filter(Boolean);
    const bad = ids.filter((id) => !items.some((i) => i.id === id));
    if (bad.length) { process.stderr.write(`deadweights: not eligible to compact right now: ${bad.map(clean).join(', ')}\n`); return EXIT.usage; }
    chosen = items.filter((i) => ids.includes(i.id));
  } else if (v.yes) { process.stderr.write('deadweights: --yes needs --select, so that nothing is chosen for you\n'); return EXIT.usage; }
  if (!items.length) { print('Nothing to compact.'); return EXIT.ok; }
  if (!chosen) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) { process.stderr.write('deadweights: no terminal to choose in; use --dry-run, then --select <ids> --yes\n'); return EXIT.usage; }
    chosen = await choose(items, 'Which closed databases should be compacted? Nothing is selected yet.');
  }
  if (!chosen?.length) { print('Nothing selected. Nothing was changed.'); return EXIT.ok; }
  const total = human(chosen.reduce((n, i) => n + i.freeBytes, 0));
  if (!v.yes) {
    print();
    print(`  Compact ${chosen.length === 1 ? '1 closed database' : `${chosen.length} closed databases`} (about ${total} of free pages) with VACUUM INTO.`);
    print('  Every schema, pragma, row count and table content hash is verified before swapping.');
    print('  The original database stays in quarantine so undo is byte for byte; disk space returns only when you purge.');
    print('  `deadweights undo` reverses this, unless the database is modified or purged first.\n');
    if (!/^y(es)?$/i.test(await ask('  Go ahead? [y/N] '))) { print('  Nothing was changed.'); return EXIT.ok; }
  }
  const r = await compactPlan(chosen, { onItem: (i) => process.stderr.isTTY && process.stderr.write(`\r\x1b[KWorking on ${i.label}`) });
  if (process.stderr.isTTY) process.stderr.write('\r\x1b[K');
  const ok = r.results.filter((x) => x.ok);
  if (v.json) print(JSON.stringify(r, null, 2));
  else {
    showResult(r, s);
    const saved = ok.reduce((n, x) => n + x.saved, 0);
    const origBytes = ok.reduce((n, x) => n + x.origBytes, 0);
    print();
    if (ok.length) {
      print(`  Compacted ${ok.length} database${ok.length === 1 ? '' : 's'} (${human(saved)} smaller).`);
      print(`  Original (${human(origBytes)}) is in quarantine and still uses disk space until purged.`);
      print(`  To free the space for good: deadweights purge ${r.id}`);
      print(`  To restore byte for byte:   deadweights undo ${r.id}`);
    }
  }
  return ok.length === r.results.length ? EXIT.ok : EXIT.partial;
}

async function runUndo(v, id) {
  const s = style();
  if (await tidyFirst(s) && !id) {
    // The run they mean is the interrupted one. Reversing an older one instead would be a surprise.
    print('  The interrupted run has been tidied up. To undo what it finished, or an earlier run, run undo again.');
    return EXIT.ok;
  }
  id ??= latest('done');
  if (!id) { print('Nothing to undo.'); return EXIT.ok; }
  const ops = [...load(id).ops.values()].filter((o) => o.state === 'done');
  const copies = ops.filter((o) => o.op === 'dedupe' || o.op === 'shrink').reduce((n, o) => n + o.size, 0);
  if (!v.yes) {
    if (!process.stdin.isTTY) { process.stderr.write('deadweights: add --yes to undo without a terminal\n'); return EXIT.usage; }
    print(`  Undo ${id}: ${ops.length} change${ops.length === 1 ? '' : 's'}${copies ? `, using ${human(copies)} of disk space again` : ''}.`);
    if (!/^y(es)?$/i.test(await ask('  Go ahead? [y/N] '))) { print('  Nothing was changed.'); return EXIT.ok; }
  }
  const r = await undo(id);
  if (v.json) print(JSON.stringify(r, null, 2)); else { showResult(r, s); if (r.purged) print(`  ${r.purged} purged item(s) cannot be restored.`); if (!r.results.length) print('  Nothing left to undo.'); }
  return r.results.every((x) => x.ok) ? EXIT.ok : EXIT.partial;
}

async function runPurge(v, id) {
  if (!id) { process.stderr.write('deadweights: purge needs a transaction id; see `deadweights history`\n'); return EXIT.usage; }
  await tidyFirst(style());
  const ops = [...load(id).ops.values()].filter((o) => (o.op === 'quarantine' || o.op === 'compact') && ['done', 'partly purged'].includes(o.state));
  if (!ops.length) {
    if (v.json) print(JSON.stringify({ id, results: [], notes: [] }));
    else print('Nothing in quarantine for that id.');
    return EXIT.ok;
  }
  if (!v.json) for (const o of ops) print(`  ${human(o.op === 'compact' ? o.blocksBefore : o.bytes).padStart(8)}  ${o.op === 'compact' ? (o.display || clean(o.target)) : tilde(o.target)}`);
  if (!v.yes) {
    if (!process.stdin.isTTY) { process.stderr.write('deadweights: add --yes to purge without a terminal\n'); return EXIT.usage; }
    if (await ask('\n  This deletes them permanently. There is no undo. Type purge to continue: ') !== 'purge') { print('  Nothing was changed.'); return EXIT.ok; }
  }
  const r = await purge(id, {
    only: ops.map((o) => o.n),
    findTwin: async (p, sha256) => {
      const mine = lstat(p);
      const { files } = readStores(v.path ?? [], { linked: new Set(), unreadable: [], warnings: [] });
      for (const f of files) {
        if (f.partial || f.size !== Number(mine.size) || (f.dev === String(mine.dev) && f.ino === String(mine.ino))) continue;
        try { if ((await sha256File(f.path)).sha256 === sha256) return f.path; } catch { /* unreadable is not a twin */ }
      }
      return null;
    },
  });
  if (v.json) print(JSON.stringify(r, null, 2));
  else showResult(r, style());
  return r.results.every((x) => x.ok) ? EXIT.ok : EXIT.partial;
}

function history(v) {
  const list = listTransactions().reverse().map((t) => {
    const ops = [...t.ops.values()];
    const n = (st, op) => ops.filter((o) => o.state === st && (!op || o.op === op)).length;
    return { id: t.id, replaced: n('done', 'dedupe'), compacted: n('done', 'compact'), shrunk: n('done', 'shrink'), quarantined: n('done', 'quarantine'), undone: n('undone'), purged: n('purged') + n('partly purged'), interrupted: ops.filter((o) => UNFINISHED.includes(o.state)).length, damagedLines: t.damaged };
  }).filter((t) => v.all || t.replaced + t.compacted + t.shrunk + t.quarantined + t.undone + t.purged + t.interrupted);
  if (v.json) print(JSON.stringify(list, null, 2));
  else if (!list.length) print('No reclaims, compacts or shrinks yet.');
  else for (const t of list) print(`  ${t.id}  ${['replaced', 'compacted', 'shrunk', 'quarantined', 'undone', 'purged', 'interrupted'].filter((k) => t[k]).map((k) => `${t[k]} ${k}`).join(', ')}`);
  return EXIT.ok;
}

function ps(v) {
  const r = scanProcesses();
  if (!r.available) throw new Error('could not list processes');
  if (v.json) { print(JSON.stringify(r.processes.map(({ startKey, ...p }) => p), null, 2)); return EXIT.ok; }
  const s = style();
  if (!r.processes.length) print('No AI processes found.');
  for (const p of r.processes) print(`  ${human(p.rss).padStart(8)}  pid ${String(p.pid).padEnd(7)} ${p.label.padEnd(12)} up ${age(p.startedMs).replace(' ago', '').replace('today', '<1d').padEnd(6)} ${p.abandoned ? s.yellow('looks abandoned ') : ''}${s.dim([p.ports.length && `port ${p.ports.join(', ')}`, p.startedBy && `started by ${p.startedBy}`].filter(Boolean).join(' · '))}`);
  return EXIT.ok;
}

async function stop(pidText) {
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid < 2) { process.stderr.write('deadweights: stop needs one pid from `deadweights ps`\n'); return EXIT.usage; }
  const find = () => scanProcesses().processes.find((p) => p.pid === pid);
  const p = find();
  if (!p) { process.stderr.write(`deadweights: ${pid} is not an AI process this tool recognises, so it will not touch it\n`); return EXIT.usage; }
  if (!p.mine) { process.stderr.write(`deadweights: ${pid} belongs to another user\n`); return EXIT.usage; }
  // No --yes here, by design: a person has to answer.
  if (!process.stdin.isTTY) { process.stderr.write('deadweights: stop only works in a terminal, where you can confirm it\n'); return EXIT.usage; }
  print(`  ${p.label}, pid ${pid}, ${human(p.rss)}${p.startedBy ? `, started by ${p.startedBy}` : ''}${p.abandoned ? ', looks abandoned' : ''}`);
  if (await ask(`  This cannot be undone, and unsaved work in it is lost. Type ${pid} to stop it: `) !== String(pid)) { print('  Nothing was stopped.'); return EXIT.ok; }
  const again = find();
  if (!again || again.startKey !== p.startKey) { print('  It exited in the meantime. Nothing was stopped.'); return EXIT.ok; }
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (find()?.startKey !== p.startKey) { print('  It exited.'); return EXIT.ok; }
  }
  print('  It was asked to exit but is still running. deadweights does not force-kill.');
  return EXIT.partial;
}

export async function main(argv) {
  let a;
  try { a = parseArgs({ args: argv, options, allowPositionals: true }); } catch (e) { process.stderr.write(`deadweights: ${e.message}\n`); return EXIT.usage; }
  const { values: v, positionals: [cmd = 'scan', arg, ...rest] } = a;
  if (v.help) { process.stdout.write(HELP); return EXIT.ok; }
  if (v.version) { print(VERSION); return EXIT.ok; }
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) throw new Error('macOS, Linux, and Windows (read-only) only; see docs/windows.md');
  if (process.platform === 'win32' && ['reclaim', 'compact', 'shrink', 'undo', 'purge', 'stop'].includes(cmd)) {
    process.stderr.write(`deadweights: Windows is read-only for now (${cmd} requires macOS or Linux). See docs/windows.md.\n`);
    return EXIT.usage;
  }
  if (rest.length || (arg != null && !['undo', 'purge', 'stop'].includes(cmd))) { process.stderr.write(`deadweights: unexpected argument ${clean(rest[0] ?? arg)}\n`); return EXIT.usage; }
  switch (cmd) {
    case 'scan': {
      if (v.share) {
        const r = await scan({ ...scanOptions(v), recordGrowth: false });
        const agents = r.totals.agentAllocated;
        const models = r.totals.allocated;
        const total = agents + models;
        const top = buildFindings(r)[0] ?? null;
        const topFinding = top ? `${human(top.bytes)} - ${clean(top.headline)}` : null;
        const hostLabel = process.platform === 'darwin' ? 'AI on my Mac' : process.platform === 'win32' ? 'AI on Windows' : 'AI on this machine';
        if (v.json) print(JSON.stringify({ total, agents, models, topFinding }));
        else {
          print(`${hostLabel}: ${human(total)} · agents ${human(agents)} · models ${human(models)}`);
          if (topFinding) print(`Top finding: ${topFinding}`);
          print('npx deadweights');
        }
        return EXIT.ok;
      }
      const r = await scan(scanOptions(v));
      try {
        const past = listTransactions();
        if (past.some((t) => [...t.ops.values()].some((o) => UNFINISHED.includes(o.state)))) r.warnings.push('An earlier change was interrupted. Your files are intact; the next reclaim, shrink or undo will tidy up.');
        for (const t of past) if (t.damaged) r.warnings.push(`The journal of ${t.id} is damaged, so undo may not cover all of it.`);
        for (const p of unaccounted()) r.warnings.push(`Quarantined data without a readable journal entry is safe at ${p}. Move it back by hand.`);
      } catch (e) { r.warnings.push(`Past reclaims could not be read: ${e.message}`); }
      if (v.json) print(JSON.stringify(r, null, 2)); else process.stdout.write(render(r, { all: v.all }));
      return EXIT.ok;
    }
    case 'reclaim': return reclaim(v);
    case 'compact': return compact(v);
    case 'shrink': return shrink(v);
    case 'undo': return runUndo(v, arg);
    case 'purge': return runPurge(v, arg);
    case 'history': return history(v);
    case 'ps': return ps(v);
    case 'stop': return stop(arg);
    case 'help': process.stdout.write(HELP); return EXIT.ok;
    default: process.stderr.write(`deadweights: unknown command ${clean(cmd)}\n\n${HELP}`); return EXIT.usage;
  }
}
