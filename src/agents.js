// Coding-agent storage. Declarative on purpose: adding a tool is adding data.
//
// kind: cache | log | temp  -> rebuilt by the tool, may be offered for reclaim when idle
//       superseded          -> old extension versions not listed in extensions.json, offered when editor is closed
//       media               -> recordings/screenshots (cannot be recreated); never preselected, quarantined with undo
//       history | work | state -> yours. Measured, never offered.
//
// Only directory entries and sizes are ever read here (plus extensions.json to
// separate active from superseded extension folders). No chat file is opened.
// Path knowledge cross-checked against hiyufan/agent-sweep (MIT) and
// outerarc-ai/agent-sweep (Apache-2.0). See NOTICE.md.
import fs from 'node:fs';
import path from 'node:path';
import { inspectCursorBackup } from './cursor-backup.js';
import { privateBytes, volume } from './platform.js';
import { allocBytes, home, isMac, isWin, lstat, readJson, shortId } from './util.js';

const h = (...p) => path.join(home(), ...p);
const env = process.env;
const app = (name) => (
  isMac ? h('Library', 'Application Support', name)
    : isWin ? path.join(env.APPDATA || h('AppData', 'Roaming'), name)
      : path.join(env.XDG_CONFIG_HOME || h('.config'), name)
);

const electron = (tool, dir, proc) => {
  const base = app(dir);
  return [
    ...['Cache', 'CachedData', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'CachedExtensionVSIXs'].map((d) => ({ tool, proc, kind: 'cache', what: 'caches', path: path.join(base, d) })),
    { tool, proc, kind: 'log', what: 'logs', path: path.join(base, 'logs') },
    { tool, proc, kind: 'history', what: 'workspace state and chat history', path: path.join(base, 'User', 'workspaceStorage') },
    { tool, proc, kind: 'history', what: 'global state and chat history', path: path.join(base, 'User', 'globalStorage') },
    { tool, proc, kind: 'history', what: 'local file history', path: path.join(base, 'User', 'History') },
  ];
};

export function agentEntries() {
  const claude = env.CLAUDE_CONFIG_DIR || h('.claude');
  const codex = env.CODEX_HOME || h('.codex');
  const e = (tool, proc, kind, what, p, extra = {}) => ({ tool, proc, kind, what, path: p, ...extra });
  return [
    e('Claude Code', 'claude', 'history', 'session transcripts', path.join(claude, 'projects')),
    e('Claude Code', 'claude', 'history', 'file checkpoints (used by rewind)', path.join(claude, 'file-history')),
    e('Claude Code', 'claude', 'log', 'debug logs', path.join(claude, 'debug')),
    e('Claude Code', 'claude', 'temp', 'shell snapshots', path.join(claude, 'shell-snapshots')),
    e('Claude Code', 'claude', 'state', 'plugins', path.join(claude, 'plugins')),
    e('Claude Code', 'claude', 'state', 'installed versions', h('.local', 'share', 'claude', 'versions'), { hint: 'old versions left by auto-updates; keep only the active version' }),
    ...(isMac ? [
      e('Claude Code', 'claude', 'log', 'MCP logs', h('Library', 'Caches', 'claude-cli-nodejs')),
      e('Claude Desktop', 'Claude', 'state', 'virtual machine image', path.join(app('Claude'), 'vm_bundles')),
    ] : isWin ? [
      e('Claude Code', 'claude', 'log', 'MCP logs', path.join(env.LOCALAPPDATA || h('AppData', 'Local'), 'claude-cli-nodejs')),
    ] : [e('Claude Code', 'claude', 'log', 'MCP logs', h('.cache', 'claude-cli-nodejs'))]),
    ...['Cache', 'Code Cache', 'GPUCache'].map((d) => e('Claude Desktop', 'Claude', 'cache', 'caches', path.join(app('Claude'), d))),
    e('Codex', 'codex', 'history', 'session transcripts', path.join(codex, 'sessions')),
    e('Codex', 'codex', 'history', 'archived sessions', path.join(codex, 'archived_sessions')),
    e('Codex', 'codex', 'work', 'git worktrees (may hold uncommitted work)', path.join(codex, 'worktrees')),
    e('Codex', 'codex', 'log', 'logs', path.join(codex, 'log')),
    e('Gemini CLI', 'gemini', 'history', 'chats and checkpoints', h('.gemini', 'tmp')),
    e('Antigravity', 'antigravity', 'media', 'browser recordings (cannot be recreated)', h('.gemini', 'antigravity', 'browser_recordings')),
    e('Antigravity', 'antigravity', 'history', 'conversations and artifacts', h('.gemini', 'antigravity'), { skipNames: ['browser_recordings'] }),
    e('opencode', 'opencode', 'history', 'sessions', path.join(isWin ? (env.LOCALAPPDATA || h('AppData', 'Local')) : (env.XDG_DATA_HOME || h('.local', 'share')), 'opencode', 'storage')),
    e('opencode', 'opencode', 'log', 'logs', path.join(isWin ? (env.LOCALAPPDATA || h('AppData', 'Local')) : (env.XDG_DATA_HOME || h('.local', 'share')), 'opencode', 'log')),
    ...electron('Cursor', 'Cursor', 'cursor'),
    e('Cursor', 'cursor', 'state', 'extensions', h('.cursor', 'extensions'), { userDir: path.join(app('Cursor'), 'User'), argvPath: h('.cursor', 'argv.json'), hint: 'old extension versions can accumulate; manage via Cursor Extensions' }),
    e('Grok Build', 'grok', 'history', 'session databases', h('.grok', 'agent-host-daemon', 'sessions')),
    e('Grok Build', 'grok', 'history', 'project history', h('.grok', 'agent-host-daemon', 'projects')),
    e('Grok Build', 'grok', 'state', 'installed versions', h('.grok', 'agent-host-daemon', 'versions')),
    e('Grok Build', 'grok', 'history', 'agent session stores', h('.grok', 'agent-host-daemon', 'cursor_agent_stores')),
    e('Grok Build', 'grok', 'state', 'desktop settings', h('.grok', 'build-desktop')),
    e('Grok Build', 'grok', 'log', 'daemon log', h('.grok', 'agent-host-daemon', 'daemon.log')),
    e('Grok Build', 'grok', 'log', 'older daemon log', h('.grok', 'agent-host-daemon', 'daemon.log.1')),
    ...electron('Windsurf', 'Windsurf', 'windsurf'),
    e('Windsurf', 'windsurf', 'state', 'extensions', h('.windsurf', 'extensions'), { userDir: path.join(app('Windsurf'), 'User'), argvPath: h('.windsurf', 'argv.json') }),
    e('Windsurf', 'windsurf', 'history', 'Cascade history', h('.codeium', 'windsurf', 'cascade')),
    ...electron('VS Code', 'Code', 'code'),
    e('VS Code', 'code', 'state', 'extensions', h('.vscode', 'extensions'), { userDir: path.join(app('Code'), 'User'), argvPath: h('.vscode', 'argv.json'), hint: 'old extension versions can accumulate; manage with code --uninstall-extension' }),
    ...electron('Trae', 'Trae', 'trae'),
    ...electron('Kiro', 'Kiro', 'kiro'),
    e('MCP via npx', null, 'cache', 'package cache', path.join(env.npm_config_cache || h('.npm'), '_npx')),
  ];
}

/** Sizes a tree from metadata alone. Hard links count once and symlinks are never followed. */
export function measureTree(root, skipNames = null, { seen = new Set(), largeFiles = null } = {}) {
  const t = { logical: 0, allocated: 0, files: 0, newestMs: 0, complete: true };
  const norm = (s) => (isMac || isWin ? s.toLowerCase() : s);
  const skipSet = skipNames?.length ? new Set(skipNames.map(norm)) : null;
  const visit = (p, isRoot = false) => {
    const st = lstat(p);
    if (!st) { t.complete = false; return; }
    if (st.nlink > 1n && !st.isDirectory()) { const id = `${st.dev}:${st.ino}`; if (seen.has(id)) return; seen.add(id); }
    const alloc = allocBytes(st);
    t.allocated += alloc;
    t.newestMs = Math.max(t.newestMs, Number(st.mtimeMs));
    if (st.isDirectory()) {
      let names;
      try { names = fs.readdirSync(p); } catch { t.complete = false; return; }
      for (const n of names) {
        if (isRoot && skipSet?.has(norm(n))) continue;
        visit(path.join(p, n), false);
      }
    } else if (st.isFile()) {
      const size = Number(st.size);
      t.logical += size;
      t.files++;
      if (largeFiles && alloc >= 65536) {
        largeFiles.push({ path: p, dev: String(st.dev), size, alloc, nlink: Number(st.nlink) });
      }
    }
  };
  visit(root, true);
  return t;
}

/**
 * Separates an IDE's extensions/ directory into active (listed in the default
 * profile OR any additional profile under User/profiles/, or sideloaded without
 * an active newer version) and superseded (not listed in any profile AND another
 * version of the same extension ID IS active).
 * Fails closed (returns null) if any profile list is missing/unreadable/corrupt,
 * or if argv.json redirects to a custom extensions directory.
 */
export function splitExtensions(extDir, { userDir = null, argvPath = null } = {}) {
  const extSt = lstat(extDir);
  if (!extSt?.isDirectory() || extSt.isSymbolicLink()) return null;

  // If argv.json configures a custom extensions-dir pointing elsewhere, fail closed.
  if (argvPath && lstat(argvPath)?.isFile()) {
    try {
      const raw = fs.readFileSync(argvPath, 'utf8').replace(/^\s*\/\/.*$/gm, '');
      const argv = JSON.parse(raw);
      if (typeof argv?.['extensions-dir'] === 'string' && argv['extensions-dir'].trim()) {
        const custom = path.resolve(argv['extensions-dir'].replace(/^~(?=\/|$)/, home()));
        if (custom !== path.resolve(extDir)) return null;
      }
    } catch { return null; }
  }

  const norm = (s) => (isMac ? s.toLowerCase() : s);
  const pkgOf = (name) => {
    const m = /^(.+?)-\d+\.\d+\.\d+/.exec(name);
    return m ? m[1].toLowerCase() : null;
  };
  const activeNames = new Set();
  const activePkgs = new Set();

  const readExtList = (jsonFile, { requireNonEmpty = false } = {}) => {
    let raw;
    try { raw = fs.readFileSync(jsonFile, 'utf8'); } catch { return false; }
    let list;
    try { list = JSON.parse(raw); } catch { return false; }
    if (!Array.isArray(list)) return false;
    if (requireNonEmpty && !list.length) return false;
    for (const item of list) {
      let loc = null;
      if (typeof item?.relativeLocation === 'string' && item.relativeLocation) loc = item.relativeLocation;
      else if (typeof item?.location?.path === 'string' && item.location.path) loc = path.basename(item.location.path);
      if (loc) {
        activeNames.add(norm(loc));
        const p = pkgOf(loc);
        if (p) activePkgs.add(p);
      }
      if (typeof item?.identifier?.id === 'string' && item.identifier.id) activePkgs.add(item.identifier.id.toLowerCase());
    }
    return true;
  };

  // 1. Default profile extensions.json must exist and be valid.
  if (!readExtList(path.join(extDir, 'extensions.json'), { requireNonEmpty: true })) return null;

  // 2. Check every additional profile under User/profiles/ and globalStorage/storage.json.
  if (userDir) {
    const checkedProfiles = new Set();
    const storageFile = path.join(userDir, 'globalStorage', 'storage.json');
    if (lstat(storageFile)?.isFile()) {
      let stor;
      try { stor = JSON.parse(fs.readFileSync(storageFile, 'utf8')); } catch { return null; }
      if (Array.isArray(stor?.userDataProfiles)) {
        for (const prof of stor.userDataProfiles) {
          if (!prof || typeof prof.location !== 'string' || !prof.location) return null;
          if (prof.useDefaultFlags?.extensions === true) continue;
          const pFile = path.join(userDir, 'profiles', prof.location, 'extensions.json');
          checkedProfiles.add(prof.location);
          if (!readExtList(pFile)) return null;
        }
      }
    }
    const profilesRoot = path.join(userDir, 'profiles');
    if (lstat(profilesRoot)?.isDirectory()) {
      let pNames;
      try { pNames = fs.readdirSync(profilesRoot); } catch { return null; }
      for (const pn of pNames) {
        if (pn.startsWith('.') || checkedProfiles.has(pn)) continue;
        const pDir = path.join(profilesRoot, pn);
        if (!lstat(pDir)?.isDirectory()) continue;
        const pFile = path.join(pDir, 'extensions.json');
        // Any profile directory present on disk with an extensions.json must parse cleanly.
        if (lstat(pFile)) {
          if (!readExtList(pFile)) return null;
        }
      }
    }
  }

  if (!activeNames.size) return null;
  let names;
  try { names = fs.readdirSync(extDir); } catch { return null; }
  const active = [];
  const superseded = [];
  for (const n of names) {
    if (n.startsWith('.') || n === 'extensions.json') continue;
    const p = path.join(extDir, n);
    if (!lstat(p)?.isDirectory()) continue;
    if (activeNames.has(norm(n))) { active.push(p); continue; }
    const pkg = pkgOf(n);
    // Only mark as superseded if another version of the same extension is actively registered.
    if (pkg && activePkgs.has(pkg)) superseded.push(p);
    else active.push(p);
  }
  return { active, superseded };
}

/**
 * Counts shared copy-on-write clone blocks across agent files ONCE instead of
 * once per clone. Purely metadata-only (uses privateBytes / getattrlist / FIEMAP).
 */
export function agentPhysicalTotal(rawAllocated, largeFiles) {
  if (largeFiles.length < 2) return { physical: rawAllocated, sharedSaved: 0 };
  // Only probe files that share (dev, size, alloc) with at least one other file:
  // avoids opening unrelated agent files for Linux FIEMAP and speeds up APFS scans.
  const byShape = new Map();
  for (const f of largeFiles) {
    if (f.nlink !== 1 || !volume(f.path).cow) continue;
    const key = `${f.dev}:${f.size}:${f.alloc}`;
    (byShape.get(key) ?? byShape.set(key, []).get(key)).push(f);
  }
  const candidates = [...byShape.values()].filter((g) => g.length > 1).flat();
  if (!candidates.length) return { physical: rawAllocated, sharedSaved: 0 };
  const privMap = privateBytes(candidates.map((f) => ({ path: f.path, nlink: f.nlink, alloc: f.alloc })));
  // Group cloned files (priv < alloc) by (dev, size, alloc) so shared extents count once per group.
  const groups = new Map();
  let sumSharedOvercount = 0;
  for (const f of candidates) {
    const priv = privMap.get(f.path);
    if (priv == null || priv >= f.alloc) continue;
    const shared = f.alloc - priv;
    const key = `${f.dev}:${f.size}:${f.alloc}`;
    const g = groups.get(key) ?? groups.set(key, { count: 0, totalShared: 0, maxShared: 0 }).get(key);
    g.count++;
    g.totalShared += shared;
    if (shared > g.maxShared) g.maxShared = shared;
  }
  for (const g of groups.values()) {
    if (g.count > 1) sumSharedOvercount += g.totalShared - g.maxShared;
  }
  return { physical: Math.max(0, rawAllocated - sumSharedOvercount), sharedSaved: sumSharedOvercount };
}

const RECLAIMABLE = new Set(['cache', 'log', 'temp', 'media', 'superseded', 'backup']);

export function scanAgents({ idleDays, running, uses, now = Date.now(), withTotals = false }) {
  const out = [];
  const seen = new Set();
  const largeFiles = [];
  const blockReason = (a, m, targetPath) => {
    if (!RECLAIMABLE.has(a.kind)) return a.kind === 'history' ? 'your history' : a.kind === 'work' ? 'may hold unsaved work' : 'in use by the tool';
    if (isWin) return 'Windows is read-only for now';
    if (!m.complete) return 'could not be read completely';
    if (!running) return 'running programs could not be listed';
    if (a.proc && running.has(a.proc.toLowerCase())) return `${a.tool} is running`;
    if (uses(targetPath)) return 'a running program uses it';
    if (a.kind !== 'media' && a.kind !== 'superseded' && now - m.newestMs < idleDays * 86400000) return `changed in the last ${idleDays} days`;
    return null;
  };

  for (const a of agentEntries()) {
    const st = lstat(a.path);
    if (!st?.isDirectory() && !st?.isFile()) continue;

    // For IDE extension folders, separate active vs superseded versions using all profiles' extensions.json.
    if (a.what === 'extensions' && st.isDirectory()) {
      const split = splitExtensions(a.path, { userDir: a.userDir, argvPath: a.argvPath });
      if (split) {
        if (split.superseded.length) {
          const m = { logical: 0, allocated: 0, files: 0, newestMs: 0, complete: true };
          for (const sp of split.superseded) {
            const sub = measureTree(sp, null, { seen, largeFiles });
            m.logical += sub.logical; m.allocated += sub.allocated; m.files += sub.files;
            m.newestMs = Math.max(m.newestMs, sub.newestMs); m.complete &&= sub.complete;
          }
          if (m.files) {
            const supEntry = { ...a, kind: 'superseded', what: `superseded extension versions (${split.superseded.length} old)` };
            const blocked = blockReason(supEntry, m, a.path);
            out.push({
              id: shortId('agent-superseded', a.path), tool: a.tool, kind: 'superseded', what: supEntry.what,
              path: a.path, paths: split.superseded, supersededCount: split.superseded.length, ...m, blocked,
            });
          }
        }
        if (split.active.length) {
          const m = { logical: 0, allocated: 0, files: 0, newestMs: 0, complete: true };
          for (const ap of split.active) {
            const sub = measureTree(ap, null, { seen, largeFiles });
            m.logical += sub.logical; m.allocated += sub.allocated; m.files += sub.files;
            m.newestMs = Math.max(m.newestMs, sub.newestMs); m.complete &&= sub.complete;
          }
          if (m.files) {
            out.push({
              id: shortId('agent', a.path), tool: a.tool, kind: 'state', what: `active extensions (${split.active.length})`,
              path: a.path, ...m, blocked: 'in use by the tool',
            });
          }
        }
        continue;
      }
    }

    // For Cursor globalStorage, inspect state.vscdb.backup separately (Cursor only; never *.corrupted*).
    let skipNames = a.skipNames;
    if (a.tool === 'Cursor' && a.what === 'global state and chat history' && st.isDirectory()) {
      const b = inspectCursorBackup({ globalStorageDir: a.path, running, uses });
      if (b) {
        skipNames = [...(a.skipNames || []), 'state.vscdb.backup'];
        const bSt = lstat(b.path);
        if (bSt && b.allocated >= 65536) {
          largeFiles.push({ path: b.path, dev: String(bSt.dev), size: b.logical, alloc: b.allocated, nlink: Number(bSt.nlink) });
        }
        out.push({
          id: shortId('agent-backup', b.path),
          tool: 'Cursor',
          kind: 'backup',
          what: 'old database backup (state.vscdb.backup)',
          path: b.path,
          paths: [b.path],
          logical: b.logical,
          allocated: b.allocated,
          frees: b.frees,
          files: 1,
          newestMs: b.newestMs,
          complete: true,
          blocked: b.safe ? null : b.why,
          backupCheck: {
            safe: b.safe,
            why: b.why,
            backupChatsWithMessages: b.backupChatsWithMessages,
            onlyInBackupWithMessages: b.onlyInBackupWithMessages,
            missingBubbleKeys: b.missingBubbleKeys,
            shorterBubbleKeys: b.shorterBubbleKeys,
            missingComposerData: b.missingComposerData,
            shorterInlineChats: b.shorterInlineChats,
            missingHeaders: b.missingHeaders,
            missingItemChatKeys: b.missingItemChatKeys,
            missingRemote: b.missingRemote,
          },
        });
      }
    }

    const m = measureTree(a.path, skipNames, { seen, largeFiles });
    if (!m.files) continue;
    const blocked = blockReason(a, m, a.path);
    out.push({
      id: shortId('agent', a.path), tool: a.tool, kind: a.kind, what: a.what, path: a.path, ...m, blocked,
      ...(a.kind === 'media' && { cannotRecreate: true }),
      ...(a.hint && { hint: a.hint }),
    });
  }
  out.sort((x, y) => y.allocated - x.allocated);
  if (!withTotals) return out;
  const raw = out.reduce((n, a) => n + a.allocated, 0);
  const { physical, sharedSaved } = agentPhysicalTotal(raw, largeFiles);
  return { agents: out, rawAllocated: raw, physicalAllocated: physical, sharedSaved };
}
