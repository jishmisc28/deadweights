import fs from 'node:fs';
import path from 'node:path';
import { readStores } from './stores.js';
import { scanAgents } from './agents.js';
import { scanProcesses } from './procs.js';
import { detectDoubleStorage } from './double.js';
import { recordGrowth } from './growth.js';
import { HashCache, sampleKey, sha256File } from './hash.js';
import { freeBytes, privateBytes, volume } from './platform.js';
import { VERSION, home, lstat, shortId, uid } from './util.js';

const MB = 1000 * 1000;
export const PARTIAL_IDLE_MS = 24 * 3600 * 1000;
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
const group = (list, key) => {
  const m = new Map();
  for (const x of list) { const k = key(x); if (k != null) (m.get(k) ?? m.set(k, []).get(k)).push(x); }
  return m;
};
const stampOf = ({ dev, ino, size, mtimeNs, ctimeNs }) => ({ dev, ino, size, mtimeNs, ctimeNs });

/** The copy that stays: unwritable first (it could not be replaced), then content-addressed, then oldest. */
export function pickKeeper(files) {
  const rank = (f) => ((f.mode & 0o200) === 0 ? 0 : f.digest ? 1 : 2);
  return [...files].sort((a, b) => rank(a) - rank(b) || Number(BigInt(a.mtimeNs) - BigInt(b.mtimeNs)) || (a.path < b.path ? -1 : 1))[0];
}

/** How a copy could be replaced, or why it is left alone. */
export function planCopy(keeper, f, priv, { hardlink = false } = {}) {
  const me = uid();
  if (f.dev !== keeper.dev) return { skip: 'on a different volume from the copy that stays' };
  if (me !== 0 && f.uid !== me) return { skip: 'owned by another user' };
  if (f.nlink > 1) return { skip: 'has other hard links, so replacing one name frees nothing' };
  if ((f.mode & 0o200) === 0) return { skip: 'read-only' };
  const v = volume(f.path);
  if (!v.supported) return { skip: `its filesystem (${v.type}) is not supported` };
  if (priv == null) return { skip: 'its unshared size could not be measured' };
  if (priv < 65536) return { skip: 'already shares its disk blocks' };
  if (v.cow) return { method: 'clone', frees: priv };
  if (!hardlink) return { skip: `${v.type} cannot clone files; allow a hard link with --hardlink`, hardlinkFrees: priv };
  if (f.uid !== keeper.uid || f.gid !== keeper.gid || f.mode !== keeper.mode) return { skip: 'has a different owner or permissions from the copy that stays, which a hard link cannot keep' };
  return { method: 'hardlink', frees: priv };
}

async function findDuplicates(files, opts, cache, progress) {
  const candidates = files.filter((f) => !f.partial && f.size >= opts.minSize);
  const sizes = [...group(candidates, (f) => f.size).values()].filter((g) => g.length > 1);
  const todo = [];
  for (const g of sizes) {
    // Samples only ever rule files out.
    const buckets = group(g, (f) => { try { return sampleKey(f.path, f.size); } catch { f.unreadable = true; return null; } });
    for (const b of buckets.values()) if (b.length > 1) todo.push(b);
  }
  todo.sort((a, b) => b[0].size * (b.length - 1) - a[0].size * (a.length - 1));
  const started = Date.now();
  let read = 0;
  const need = (g) => sum(g, (f) => (cache.get(stampOf(f)) ? 0 : f.size));
  const total = sum(todo, need);
  const groups = [];
  for (const g of todo) {
    const left = opts.budgetMs - (Date.now() - started);
    const speed = read > 200 * MB ? read / Math.max(1, Date.now() - started) : 800 * MB / 1000;
    if (need(g) > 0 && need(g) / speed > left) { groups.push({ status: 'unverified', files: g }); continue; }
    for (const f of g) {
      const known = cache.get(stampOf(f));
      if (known) { f.sha256 = known; continue; }
      try {
        const r = await sha256File(f.path, (n) => { read += n; progress?.(read, total); });
        if (JSON.stringify(r.stamp) !== JSON.stringify(stampOf(f))) { f.changed = true; continue; }
        f.sha256 = r.sha256;
        cache.set(r.stamp, r.sha256);
      } catch { f.unreadable = true; }
    }
    for (const same of group(g, (f) => f.sha256).values()) if (same.length > 1) groups.push({ status: 'verified', sha256: same[0].sha256, files: same });
  }
  cache.save();
  return groups;
}

/** Builds vendor-only recovery guidance ("the app can do this") with space checks and what is lost. */
function buildVendorActions(agents) {
  const actions = [];
  const cursorGlobal = agents.find((a) => a.tool === 'Cursor' && a.what === 'global state and chat history');
  if (cursorGlobal) {
    const db = path.join(cursorGlobal.path, 'state.vscdb');
    const st = lstat(db);
    if (st?.isFile()) {
      const walSt = lstat(`${db}-wal`);
      const dbBytes = Number(st.blocks) * 512 + (walSt?.isFile() ? Number(walSt.blocks) * 512 : 0);
      if (dbBytes >= 100e6) {
        const needBytes = dbBytes * 2;
        let availBytes = null;
        try { availBytes = freeBytes(path.dirname(db)); } catch { /* ignore */ }
        actions.push({
          tool: 'Cursor / Grok Build',
          owner: 'app',
          bytes: dbBytes,
          step: 'Command Palette -> Developer: GC Agent KV Blobs (removes unused KV blobs only; does not remove migrated double copy). Delete Old Chats is permanent.',
          needFreeBytes: needBytes,
          availFreeBytes: availBytes,
          enoughSpace: availBytes == null ? null : availBytes >= needBytes,
          loses: 'Nothing for GC (lossless). Delete Old Chats permanently deletes selected chats. No safe vendor fix for the double copy yet.',
        });
      }
    }
  }
  const vm = agents.find((a) => a.tool === 'Claude Desktop' && a.what === 'virtual machine image');
  if (vm && vm.allocated >= 100e6) {
    actions.push({
      tool: 'Claude Desktop',
      owner: 'app',
      bytes: vm.allocated,
      step: 'Help -> Troubleshooting -> Delete Cowork VM Bundle and Restart',
      needFreeBytes: 0,
      availFreeBytes: null,
      enoughSpace: true,
      loses: 'Re-downloads when Cowork is next used. Files that exist only inside the VM are lost.',
    });
  }
  const claudeVers = agents.find((a) => a.tool === 'Claude Code' && a.what === 'installed versions');
  if (claudeVers) {
    let activeVer = null;
    try { activeVer = path.basename(fs.realpathSync(path.join(home(), '.local', 'bin', 'claude'))); } catch { /* ignore */ }
    try {
      const bins = [];
      for (const n of fs.readdirSync(claudeVers.path)) {
        const st = lstat(path.join(claudeVers.path, n));
        if (st?.isFile()) bins.push({ name: n, alloc: Number(st.blocks) * 512, mtimeMs: Number(st.mtimeMs) });
      }
      if (bins.length > 1) {
        if (!activeVer) activeVer = bins.sort((a, b) => b.mtimeMs - a.mtimeMs)[0].name;
        const sup = bins.filter((b) => b.name !== activeVer);
        const supBytes = sup.reduce((n, b) => n + b.alloc, 0);
        if (sup.length > 0 && supBytes >= 50e6) {
          actions.push({
            tool: 'Claude Code',
            owner: 'app',
            bytes: supBytes,
            step: `Remove ${sup.length} superseded CLI version${sup.length === 1 ? '' : 's'} in ~/.local/share/claude/versions (keep active ${activeVer})`,
            needFreeBytes: 0,
            availFreeBytes: null,
            enoughSpace: true,
            loses: 'Older CLI binaries only; active version stays intact.',
          });
        }
      }
    } catch { /* ignore */ }
  }
  return actions;
}

export async function scan(opts = {}) {
  const o = { minSize: MB, budgetMs: 40000, idleDays: 14, paths: [], cache: true, hardlink: false, processes: true, now: Date.now(), ...opts };
  const ctx = { linked: new Set(), unreadable: [], warnings: [] };
  const t0 = Date.now();
  const { files, roots } = readStores(o.paths, ctx);
  const procs = o.processes ? scanProcesses() : { processes: [], running: new Set(), available: false, uses: () => false };
  const priv = privateBytes(files.filter((f) => f.size >= o.minSize || f.partial));
  for (const f of files) f.priv = priv.has(f.path) ? priv.get(f.path) : f.nlink > 1 ? 0 : f.alloc;

  const dupes = await findDuplicates(files, o, new HashCache(o.cache), o.progress);
  const duplicates = dupes.map(({ status, sha256, files: g }) => {
    const keeper = pickKeeper(g);
    return {
      status, sha256: sha256 ?? null, size: keeper.size, keep: { path: keeper.path, tool: keeper.tool, stamp: stampOf(keeper) },
      copies: g.filter((f) => f !== keeper).map((f) => ({
        id: shortId('dupe', f.path), path: f.path, tool: f.tool, model: f.models[0] ?? null, stamp: stampOf(f), ...planCopy(keeper, f, f.priv, o),
      })),
    };
  }).sort((a, b) => sum(b.copies, (c) => c.frees ?? 0) - sum(a.copies, (c) => c.frees ?? 0));

  const partials = [...group(files.filter((f) => f.partial), (f) => f.partialOf).values()].map((g) => ({
    id: shortId('partial', g[0].partialOf), tool: g[0].tool, model: g[0].models[0] ?? null, paths: g.map((f) => f.path), logical: sum(g, (f) => f.size),
    allocated: sum(g, (f) => f.alloc), frees: sum(g, (f) => f.priv ?? 0), newestMs: Math.max(...g.map((f) => f.mtimeMs)),
    blocked: o.now - Math.max(...g.map((f) => f.mtimeMs)) < PARTIAL_IDLE_MS ? 'changed in the last 24 hours, may still be downloading' : null,
  })).sort((a, b) => b.allocated - a.allocated);

  const unreferenced = files.filter((f) => !f.partial && !f.referenced).map((f) => ({
    id: shortId('unref', f.path), tool: f.tool, model: f.models[0] ?? null, path: f.path, logical: f.size, allocated: f.alloc, frees: f.priv,
    blocked: o.now - f.mtimeMs < PARTIAL_IDLE_MS ? 'created in the last 24 hours, may still be installing' : null,
  })).sort((a, b) => b.allocated - a.allocated);

  const byModel = new Map();
  for (const f of files) {
    if (f.partial || !f.referenced) continue;
    for (const name of f.models.length ? f.models : ['(unnamed)']) {
      const k = `${f.tool}\0${name}`;
      const m = byModel.get(k) ?? byModel.set(k, { tool: f.tool, name, files: 0, logical: 0, allocated: 0, removing: 0, newestMs: 0 }).get(k);
      m.files++; m.logical += f.size; m.allocated += f.alloc; m.newestMs = Math.max(m.newestMs, f.mtimeMs);
      if (f.models.length <= 1 && m.removing != null) m.removing = f.priv == null ? null : m.removing + f.priv;
    }
  }
  const { agents, physicalAllocated, sharedSaved } = scanAgents({ idleDays: o.idleDays, running: procs.available ? procs.running : null, uses: procs.uses, now: o.now, withTotals: true });
  const doubleStorage = o.checkDoubleStorage === false ? null : detectDoubleStorage({ measureKvBytes: o.budgetMs === Infinity });
  const vendorActions = buildVendorActions(agents);
  const good = duplicates.filter((d) => d.status === 'verified').flatMap((d) => d.copies);
  const maybe = duplicates.filter((d) => d.status !== 'verified').flatMap((d) => d.copies);
  const ready = (list, f) => sum(list.filter((x) => !x.blocked), f);
  const report = {
    schema: 1, version: VERSION, platform: process.platform, scannedAt: new Date(o.now).toISOString(), tookMs: Date.now() - t0,
    roots: roots.map((r) => ({ ...r, volume: volume(r.path).type })),
    totals: {
      modelFiles: files.length, logical: sum(files, (f) => f.size), allocated: sum(files, (f) => f.alloc),
      heldAlone: sum(files, (f) => f.priv ?? 0), agentAllocated: physicalAllocated, agentSharedSaved: sharedSaved, processRss: sum(procs.processes, (p) => p.rss),
    },
    reclaimable: {
      duplicates: sum(good, (c) => c.frees ?? 0), partials: ready(partials, (p) => p.frees), agents: ready(agents, (a) => a.frees ?? a.allocated),
      unverifiedDuplicates: sum(maybe, (c) => c.frees ?? 0),
    },
    doubleStorage,
    vendorActions,
    models: [...byModel.values()].sort((a, b) => b.allocated - a.allocated), duplicates, partials, unreferenced, agents,
    processes: procs.processes.map(({ startKey, ...p }) => p), processesAvailable: procs.available,
    warnings: [...ctx.warnings, ...ctx.unreadable.slice(0, 20).map((p) => `Could not read ${p}`)],
  };
  report.growth = recordGrowth(report, { enabled: o.cache && o.recordGrowth !== false, now: o.now, ...(o.growthMinDelta != null && { minDelta: o.growthMinDelta }) });
  return report;
}
