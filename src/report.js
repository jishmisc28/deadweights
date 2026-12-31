import { brief, clean, human } from './util.js';

export function style(stream = process.stdout) {
  const on = !process.env.NO_COLOR && (process.env.FORCE_COLOR ? process.env.FORCE_COLOR !== '0' : stream.isTTY);
  const c = (n) => (s) => (on ? `\x1b[${n}m${s}\x1b[0m` : String(s));
  return { bold: c(1), dim: c(2), green: c(32), yellow: c(33), red: c(31), cyan: c(36) };
}
const cut = (s, n) => { const t = clean(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t.padEnd(n); };
/** Keeps both ends of a path, which are the parts that tell copies apart. */
const fit = (t, room) => (t.length <= room ? t : `${t.slice(0, Math.ceil(room / 2) - 1)}…${t.slice(-Math.floor(room / 2))}`);
export const width = () => Math.max(60, process.stdout.columns || 100);
export const shown = (p, used) => fit(brief(p), width() - used);
/** Wraps plain text at spaces so terminal output never splits a word across lines. */
export function wrap(text, maxWidth, indent = '            ') {
  const words = clean(text).split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const room = Math.max(24, maxWidth);
  const lines = [];
  let line = words[0];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (line.length + 1 + w.length <= room) line += ` ${w}`;
    else { lines.push(line); line = w; }
  }
  lines.push(line);
  return lines.map((l, idx) => (idx === 0 ? l : `${indent}${l}`));
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const size = (n) => human(n).padStart(8);
export const age = (ms, now = Date.now()) => {
  const d = Math.floor((now - ms) / 86400000);
  return d < 1 ? 'today' : d < 60 ? `${d}d ago` : `${Math.floor(d / 30)}mo ago`;
};

/** Builds the top findings for the first screen, largest first (max 3 shown by default). */
export function buildFindings(r) {
  const list = [];
  const rc = r.reclaimable;

  // 1. Cursor / Grok Build double storage ("Do not delete this" is a finding too).
  if (r.doubleStorage && r.doubleStorage.status === 'verified') {
    const ds = r.doubleStorage;
    const onlyMsg = ds.onlyInOld.withMessages;
    const onlyUnc = ds.onlyInOld.unclear;
    const bothMsg = ds.inBoth.withMessages;
    const bothUnc = ds.inBoth.unclear;
    const fewer = ds.bubbleCompare?.fewerInNew || 0;
    const onlyParts = [];
    if (onlyMsg > 0) onlyParts.push(`${plural(onlyMsg, 'chat')} with messages`);
    if (onlyUnc > 0) onlyParts.push(`${onlyUnc} more that may hold messages`);
    const onlySummary = onlyParts.join(' and ');

    if (ds.state === 'unfinished') {
      list.push({
        bytes: Math.max(ds.cursorAlloc, ds.grokAlloc),
        headline: `Cursor / Grok Build: migration looks unfinished (${ds.emptyInNew} empty new file${ds.emptyInNew === 1 ? '' : 's'}${onlySummary ? `, ${onlySummary} only in state.vscdb` : ''})`,
        safety: 'Do not delete state.vscdb. Your chats exist only in the old file. Cursor does not have a safe fix yet.',
        next: 'deadweights --all',
        kind: 'warning',
      });
    } else if (ds.inBoth.withMessages + ds.inBoth.unclear > 0) {
      const sizeStr = ds.duplicateKvBytes > 0
        ? `${human(ds.duplicateKvBytes)} of matching data in both copies`
        : `${human(ds.duplicateSessionBytes)} in overlapping session files`;
      const sharedLabel = bothMsg > 0
        ? `${plural(bothMsg, 'chat')} with messages${bothUnc > 0 ? ` (plus ${bothUnc} more that may hold messages)` : ''}`
        : `${plural(bothUnc, 'session')} that may hold messages`;
      const safetyBits = [];
      if (onlySummary) safetyBits.push(`Do not delete state.vscdb (${onlySummary} exist only there)`);
      else safetyBits.push('Do not delete state.vscdb (it still holds other app data)');
      if (fewer > 0) safetyBits.push(`${plural(fewer, 'shared chat')} ha${fewer === 1 ? 's' : 've'} fewer messages in the new copy`);
      if (ds.unverifiedInNew?.total > 0) safetyBits.push(`${ds.unverifiedInNew.total} new session file(s) could not be read`);
      safetyBits.push('Cursor does not have a safe way to remove the extra copy yet.');
      list.push({
        bytes: ds.duplicateSessionBytes > 0 ? ds.duplicateSessionBytes : ds.duplicateKvBytes,
        headline: `Cursor / Grok Build: ${sharedLabel} in both places (${sizeStr})`,
        safety: safetyBits.join('. '),
        next: 'keep state.vscdb (run `deadweights --all` for details)',
        kind: 'warning',
      });
    }
  }

  // 1b. Cursor state.vscdb.backup (Cursor only; offered only after proving live DB is healthy and nothing exists only in backup).
  for (const a of r.agents) {
    if (a.kind !== 'backup') continue;
    const bc = a.backupCheck;
    if (!a.blocked && bc?.safe) {
      const checkedNote = bc.backupChatsWithMessages > 0
        ? `all ${plural(bc.backupChatsWithMessages, 'chat')} with messages are in the live database`
        : 'no chats exist only in the backup';
      list.push({
        bytes: a.frees ?? a.allocated,
        headline: 'Cursor: old database backup (state.vscdb.backup)',
        safety: `Checked against live state.vscdb (${checkedNote}). Safe to move to quarantine with undo; space returns after \`deadweights purge <id>\`.`,
        next: 'deadweights reclaim',
        kind: 'reclaim',
      });
    } else {
      const isRunning = /is running/i.test(a.blocked || '');
      list.push({
        bytes: a.allocated,
        headline: 'Cursor: old database backup (state.vscdb.backup) - held back',
        safety: `Not offered: ${a.blocked}. Do not delete it until this is resolved.`,
        next: isRunning ? 'quit Cursor, then run `deadweights`' : 'keep state.vscdb.backup (run `deadweights --all` for details)',
        kind: 'warning',
      });
    }
  }

  // 2. Old IDE extension versions (verified across all profiles).
  for (const a of r.agents) {
    if (a.kind !== 'superseded') continue;
    const countMatch = a.what.match(/\((\d+) old\)/);
    const plainWhat = countMatch ? `old extension versions (${countMatch[1]} unused)` : 'old extension versions';
    list.push({
      bytes: a.allocated,
      headline: `${a.tool}: ${plainWhat}`,
      safety: a.blocked
        ? `${a.blocked}. Quit ${a.tool} first, then move to quarantine with undo (space returns after purge).`
        : 'Safe to move to quarantine with undo. Space returns after `deadweights purge <id>`.',
      next: a.blocked ? `quit ${a.tool}, then run \`deadweights reclaim\`` : 'deadweights reclaim',
      kind: 'reclaim',
    });
  }

  // 3. Duplicate local AI models (both ready-to-reclaim and held-back on non-clone volumes like ext4).
  const verifiedCopies = (r.duplicates || []).filter((d) => d.status === 'verified').flatMap((d) => d.copies);
  const hardlinkReady = verifiedCopies.some((c) => !c.skip && c.method === 'hardlink');
  const heldBackBytes = verifiedCopies.filter((c) => c.skip && c.hardlinkFrees > 0).reduce((n, c) => n + c.hardlinkFrees, 0);
  if (rc.duplicates > 0) {
    list.push({
      bytes: rc.duplicates,
      headline: 'Duplicate local AI models (verified byte for byte)',
      safety: hardlinkReady
        ? 'Uses hard links on this disk. Editing either path changes both; undo works until either file is edited.'
        : 'Safe to share one copy on disk; every app keeps its own path, and you can undo it.',
      next: hardlinkReady ? 'deadweights reclaim --hardlink' : 'deadweights reclaim',
      kind: 'reclaim',
    });
  } else if (heldBackBytes > 0) {
    list.push({
      bytes: heldBackBytes,
      headline: 'Duplicate local AI models (held back on this disk)',
      safety: 'This disk cannot clone files, so duplicates are held back. A hard link ties both paths into one file; undo works until either file is edited.',
      next: 'deadweights reclaim --hardlink',
      kind: 'warning',
    });
  }

  // 4. Claude Desktop Cowork VM bundle (app-managed).
  const vm = r.agents.find((a) => a.tool === 'Claude Desktop' && a.what === 'virtual machine image');
  if (vm && vm.allocated >= 200e6) {
    list.push({
      bytes: vm.allocated,
      headline: 'Claude Desktop: Cowork virtual machine image (vm_bundles)',
      safety: 'App-managed. Re-downloads when Cowork is next used; files kept only inside the VM are lost.',
      next: 'in Claude Desktop: Help -> Troubleshooting -> Delete Cowork VM Bundle and Restart',
      kind: 'app',
    });
  }

  // 5. Idle caches, logs, recordings, or unfinished downloads.
  const otherReclaim = rc.partials + r.agents.filter((a) => !a.blocked && a.kind !== 'superseded' && a.kind !== 'backup').reduce((n, a) => n + (a.frees ?? a.allocated), 0);
  if (otherReclaim >= 1024 * 1024) {
    list.push({
      bytes: otherReclaim,
      headline: 'Idle caches, logs or unfinished downloads',
      safety: 'Moved to quarantine with undo. Space returns after `deadweights purge <id>`.',
      next: 'deadweights reclaim',
      kind: 'reclaim',
    });
  }

  // 6. Pre-rename Cursor database (no Grok Build double storage detected).
  if (!r.doubleStorage) {
    const curVa = r.vendorActions?.find((v) => v.tool === 'Cursor / Grok Build');
    if (curVa && curVa.bytes >= 50e6) {
      list.push({
        bytes: curVa.bytes,
        headline: 'Cursor: chat database (state.vscdb)',
        safety: `Holds your chats and other app data (do not delete it). GC removes unused KV blobs only (needs ~${human(curVa.needFreeBytes)} free).`,
        next: 'in Cursor: Developer: GC Agent KV Blobs (Delete Old Chats is permanent)',
        kind: 'warning',
      });
    }
  }

  // 7. Old Claude Code / Codex session transcripts (useful when no larger findings exist).
  for (const tool of ['Claude Code', 'Codex']) {
    const sess = r.agents.filter((a) => a.tool === tool && a.what.includes('session')).reduce((n, a) => n + a.allocated, 0);
    if (sess >= 1024 * 1024) {
      list.push({
        bytes: sess,
        headline: `${tool}: session transcripts on disk`,
        safety: 'Your chat history (never deleted). On macOS APFS, old closed sessions can be compressed in place with undo.',
        next: 'deadweights shrink --dry-run',
        kind: 'info',
      });
    }
  }

  return list.sort((a, b) => b.bytes - a.bytes);
}

export function render(r, { all = false } = {}) {
  const s = style();
  const o = [];
  const top = all ? Infinity : 8;
  const more = (n) => { if (n > top) o.push(s.dim(`            … ${n - top} more (--all)`)); };
  const head = (t, x = '') => o.push('', s.bold(t) + (x ? s.dim(`  ${x}`) : ''));
  const t = r.totals;
  const rc = r.reclaimable;
  const now = rc.duplicates + rc.partials + rc.agents;
  const findings = buildFindings(r);

  o.push('', `${s.bold('deadweights')} ${s.dim(`${r.version} · read-only scan · ${(r.tookMs / 1000).toFixed(1)}s`)}`);

  if (!all) {
    const colRoom = width() - 12;
    if (findings.length) {
      head('Top findings', 'largest first; run `deadweights --all` for full tables');
      for (const f of findings.slice(0, 3)) {
        const badge = f.kind === 'warning' ? s.yellow(size(f.bytes)) : f.kind === 'reclaim' ? s.green(size(f.bytes)) : s.cyan(size(f.bytes));
        const headLines = wrap(f.headline, colRoom, '            ');
        o.push(`  ${badge}  ${s.bold(headLines[0])}`);
        for (const extra of headLines.slice(1)) o.push(s.bold(extra));
        for (const line of wrap(f.safety, colRoom, '            ')) o.push(line.startsWith('            ') ? line : `            ${line}`);
        const nextLines = wrap(f.next, colRoom - 6, '                  ');
        o.push(`            ${s.dim('Next:')} ${nextLines[0]}`);
        for (const extra of nextLines.slice(1)) o.push(extra);
        o.push('');
      }
    } else if (t.agentAllocated === 0 && t.allocated === 0) {
      o.push('', '  Nothing worth clearing found on this machine.');
      o.push(s.dim('  No coding-agent or local model folders were found in the usual places. Add a folder with --path <folder>.'));
    } else {
      o.push('', '  Nothing worth clearing right now.');
    }
    if (r.growth && (r.growth.grew.length || Math.abs(r.growth.agentDelta) >= 1e6 || Math.abs(r.growth.modelDelta) >= 1e6)) {
      const signed = (n) => `${n >= 0 ? '+' : '-'}${human(Math.abs(n))}`;
      head(`Changed since last scan (${age(r.growth.sinceMs)})`, `agents ${signed(r.growth.agentDelta)} · models ${signed(r.growth.modelDelta)}`);
      for (const g of r.growth.grew.slice(0, 3)) {
        o.push(`  ${s.yellow(`+${human(g.delta)}`.padStart(8))}  ${cut(g.tool, 14)} ${cut(g.what, 38)} ${s.dim(`${human(g.before)} -> ${human(g.after)}`)}`);
      }
    }
    for (const w of r.warnings) o.push('', s.yellow(`  ! ${clean(w)}`));
    head('In total');
    o.push(`  ${s.bold(size(t.agentAllocated))}  coding-agent storage${t.agentSharedSaved > 1e6 ? s.dim(` (${human(t.agentSharedSaved)} shared between cloned files, counted once)`) : ''}`);
    o.push(`  ${s.bold(size(t.allocated))}  models on disk ${s.dim(`(${plural(t.modelFiles, 'file')})`)}`);
    if (now > 0) o.push(`  ${s.green(s.bold(`${size(now)}  deadweights can reclaim`))} ${s.dim('(quarantined items free space after purge)')}`);
    o.push(s.dim('  Run `deadweights --all` for the full breakdown, processes and vendor steps.'), '');
    return o.join('\n');
  }
  if (r.doubleStorage) {
    const ds = r.doubleStorage;
    head('Cursor / Grok Build double storage', 'opens DBs read-only for chat IDs, key names and sizes; never chat text');
    if (ds.status === 'unverified') {
      o.push(`  ${s.yellow('!')} ${clean(ds.why)}`);
    } else if (ds.state === 'unfinished') {
      o.push(`  ${s.yellow('!')} Cursor migration looks unfinished: ${ds.emptyInNew} migrated session database${ds.emptyInNew === 1 ? ' is' : 's are'} empty, ${plural(ds.onlyInOld.withMessages, 'chat')} with messages${ds.onlyInOld.unclear > 0 ? ` and ${ds.onlyInOld.unclear} unclear` : ''} exist only in state.vscdb.`);
      o.push(s.dim('    Do not delete state.vscdb.'));
    } else if (ds.inBoth.total > 0) {
      const kvNote = ds.duplicateKvBytes > 0
        ? `${human(ds.duplicateKvBytes)} blobs with same key and size (${ds.duplicateKvKeys.toLocaleString()} keys)`
        : `${human(ds.duplicateSessionBytes)} in overlapping session files`;
      const sharedNote = ds.sharedBlocks ? ' (note: some blocks are shared on this volume)' : '';
      const subNote = ds.inBoth.subagents > 0 ? `, including ${ds.inBoth.subagents} subagents` : '';
      o.push(`  ${s.yellow(`${human(ds.duplicateSessionBytes > 0 ? ds.duplicateSessionBytes : ds.duplicateKvBytes).padStart(8)}`)}  Cursor / Grok Build: ${plural(ds.inBoth.withMessages, 'chat')} with messages${ds.inBoth.unclear > 0 ? ` (+${ds.inBoth.unclear} unclear)` : ''} in both stores${subNote} (${kvNote})${sharedNote}.`);
      const onlyBits = [];
      if (ds.onlyInOld.withMessages > 0) onlyBits.push(`${plural(ds.onlyInOld.withMessages, 'chat')} with messages`);
      if (ds.onlyInOld.unclear > 0) onlyBits.push(`${ds.onlyInOld.unclear} unclear`);
      if (onlyBits.length) {
        o.push(`            ${s.bold(`${onlyBits.join(' and ')} exist only in state.vscdb.`)} Do not delete state.vscdb. No safe vendor fix for the double copy yet.`);
      } else if (ds.unreadableNew === 0 && ds.changedFormatNew === 0) {
        o.push(s.dim('            No chats with messages or unclear entries exist only in state.vscdb; it still holds other app data. No safe vendor fix yet.'));
      }
      if (ds.oldChats.empty > 0) o.push(s.dim(`            ${ds.oldChats.empty} empty old-store IDs (drafts/headers with no messages) were not counted as chats.`));
      if (ds.bubbleCompare?.fewerInNew > 0) {
        o.push(`            ${s.yellow('!')} ${plural(ds.bubbleCompare.fewerInNew, 'shared chat')} ha${ds.bubbleCompare.fewerInNew === 1 ? 's' : 've'} fewer messages in the new store than in state.vscdb.`);
      } else if (ds.bubbleCompare && !ds.bubbleCompare.newStoreUsesBubbleId) {
        o.push(s.dim(`            Per-chat message counts could not be compared across stores (${ds.bubbleCompare.cannotCompare} shared IDs; new store does not use bubbleId keys).`));
      }
      if (ds.onlyInNew > 0) o.push(s.dim(`            ${plural(ds.onlyInNew, 'newer session')} (${human(ds.onlyNewSessionBytes)}) exist only in Grok Build sessions.`));
      if (ds.unreadableNew > 0 || ds.changedFormatNew > 0) o.push(s.dim(`            ${ds.unreadableNew + ds.changedFormatNew} Grok session DB(s) could not be read or changed format (excluded from "only in state.vscdb" counts).`));
    } else {
      o.push(s.dim(`  No overlapping chat IDs found between Cursor (${ds.oldChats.withMessages} with messages, ${ds.oldChats.unclear} unclear) and Grok Build (${ds.onlyInNew}).`));
    }
  }
  if (r.agents.length) {
    head('Coding agents', 'sizes by metadata; SQLite headers, Cursor/Grok DB keys, and IDE extension lists read-only; never chat text');
    for (const a of r.agents.slice(0, top)) {
      const status = a.blocked ? s.dim(a.blocked) : a.cannotRecreate ? s.yellow('reclaimable (cannot be recreated)') : s.green('reclaimable');
      o.push(`  ${size(a.allocated)}  ${cut(a.tool, 14)} ${cut(a.what, 38)} ${status}`);
      if (a.hint) o.push(s.dim(`            ${a.hint}`));
    }
    more(r.agents.length);
  }
  if (r.growth && (r.growth.grew.length || Math.abs(r.growth.agentDelta) >= 1e6 || Math.abs(r.growth.modelDelta) >= 1e6)) {
    const signed = (n) => `${n >= 0 ? '+' : '-'}${human(Math.abs(n))}`;
    head(`Changed since last scan (${age(r.growth.sinceMs)})`, `agents ${signed(r.growth.agentDelta)} · models ${signed(r.growth.modelDelta)}`);
    for (const g of r.growth.grew.slice(0, top)) {
      o.push(`  ${s.yellow(`+${human(g.delta)}`.padStart(8))}  ${cut(g.tool, 14)} ${cut(g.what, 38)} ${s.dim(`${human(g.before)} -> ${human(g.after)}`)}`);
    }
  }
  if (r.processes.length) {
    head('Running now');
    for (const p of r.processes.slice(0, top)) {
      const tags = [p.ports.length ? `port ${p.ports.join(', ')}` : '', p.startedBy ? `started by ${p.startedBy}` : '', p.mine ? '' : 'another user'].filter(Boolean).join(' · ');
      o.push(`  ${size(p.rss)}  ${cut(p.label, 13)} pid ${String(p.pid).padEnd(7)} ${p.abandoned ? s.yellow('looks abandoned ') : ''}${s.dim(tags)}`);
    }
    more(r.processes.length);
  }
  if (r.duplicates.length) {
    head('Duplicate models', `${human(rc.duplicates)} verified by full SHA-256${rc.unverifiedDuplicates ? `, up to ${human(rc.unverifiedDuplicates)} not checked yet` : ''}`);
    for (const d of r.duplicates.slice(0, top)) {
      o.push(`  ${size(d.size)}  ${s.dim('keep')} ${d.keep.tool.padEnd(12)} ${shown(d.keep.path, 31)}`);
      for (const c of d.copies) {
        const verdict = c.skip ? s.dim(`left alone: ${c.skip}`)
          : d.status === 'verified' ? s.green(`frees ${human(c.frees)} by ${c.method === 'clone' ? 'cloning' : 'hard link'}`) : s.yellow(`may free ${human(c.frees)}; not verified yet`);
        o.push(`            ${s.dim('copy')} ${c.tool.padEnd(12)} ${shown(c.path, 31)}`, `                 ${verdict}`);
      }
    }
    more(r.duplicates.length);
    if (rc.unverifiedDuplicates) o.push(s.dim('            Run `deadweights --verify` to hash the rest, however long it takes.'));
  }
  if (r.partials.length) {
    head('Unfinished downloads');
    for (const p of r.partials.slice(0, top)) o.push(`  ${size(p.allocated)}  ${cut(p.tool, 13)} ${cut(p.model ?? '(model name unknown)', 34)} ${s.dim(p.blocked ?? age(p.newestMs))}`);
    more(r.partials.length);
  }
  if (r.unreferenced.length) {
    head('Blobs no installed model refers to', 'not counted in the total: one may be your only copy');
    for (const u of r.unreferenced.slice(0, top)) o.push(`  ${size(u.allocated)}  ${cut(u.tool, 13)} ${s.dim(shown(u.path, 27))}`);
    more(r.unreferenced.length);
  }
  if (r.models.length) {
    head('Installed models', 'size on disk · freed if you remove just that model');
    for (const m of r.models.slice(0, top)) {
      o.push(`  ${size(m.allocated)}  ${cut(m.tool, 13)} ${cut(m.name, 40)} ${s.dim(`${m.removing == null ? 'unknown' : human(m.removing)} · ${age(m.newestMs)}`)}`);
    }
    more(r.models.length);
  }
  if (r.vendorActions?.length) {
    head('The app can do this', 'vendor-only steps; not added to deadweights reclaimable total');
    for (const va of r.vendorActions) {
      o.push(`  ${size(va.bytes)}  ${cut(va.tool, 18)} ${va.step}`);
      if (va.needFreeBytes > 0) {
        const spaceLine = va.enoughSpace === false
          ? s.yellow(`Needs about ${human(va.needFreeBytes)} free first (only ${human(va.availFreeBytes)} available now).`)
          : s.dim(`Needs about ${human(va.needFreeBytes)} free first${va.availFreeBytes != null ? ` (${human(va.availFreeBytes)} available)` : ''}.`);
        o.push(`            ${spaceLine}`);
      }
      o.push(s.dim(`            Loses: ${va.loses}`));
    }
  }
  for (const w of r.warnings) o.push('', s.yellow(`  ! ${clean(w)}`));
  // The totals come last: a long report scrolls, and this is the part to end up looking at.
  head('In total');
  o.push(`  ${s.bold(size(t.agentAllocated))}  coding-agent storage${t.agentSharedSaved > 1e6 ? s.dim(` (${human(t.agentSharedSaved)} shared between cloned files, counted once)`) : ''}`);
  o.push(`  ${s.bold(size(t.allocated))}  models on disk ${s.dim(`(${plural(t.modelFiles, 'file')}; their sizes add up to ${human(t.logical)})`)}`);
  if (t.allocated - t.heldAlone > 1e6) o.push(s.dim(`            ${human(t.allocated - t.heldAlone)} of that is shared between files (clones or hard links) or could not be measured`));
  if (r.processesAvailable) o.push(`  ${s.bold(size(t.processRss))}  memory in ${plural(r.processes.length, 'AI process', 'AI processes')} ${s.dim('(resident; shared pages count more than once)')}`);
  o.push('', `  ${s.green(s.bold(`${size(now)}  deadweights can reclaim`))} ${s.dim('(quarantined items free space after purge)')}`);
  o.push('');
  if (now > 0) o.push(`  Next: ${s.bold('deadweights reclaim')} ${s.dim('to choose what to recover. You can undo it.')}`);
  if (r.processes.some((p) => p.abandoned)) o.push(`  Next: ${s.bold('deadweights stop <pid>')} ${s.dim('to end an abandoned process. This cannot be undone.')}`);
  if (!r.roots.length) o.push(s.dim('  No model folders found in the usual places. Add one with --path <folder>.'));
  o.push('');
  return o.join('\n');
}
