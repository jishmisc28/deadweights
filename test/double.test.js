import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { run, snapshot, tempHome, useHome } from './helpers.js';
import { detectDoubleStorage } from '../src/double.js';
import { sqliteBin } from '../src/compact.js';
import { cloneFile, volume } from '../src/platform.js';
import { scan } from '../src/scan.js';
import { render } from '../src/report.js';

const CANARY_TITLE = 'SECRET-CHAT-TITLE-DO-NOT-READ-9911';
const CANARY_MSG = 'SECRET-MESSAGE-BODY-DO-NOT-LEAK-8822';
const appBase = (name) => (process.platform === 'darwin' ? `Library/Application Support/${name}` : `.config/${name}`);

const sql = (db, stmt) => {
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const r = spawnSync(sqliteBin(), ['-batch', '-bail', db], { input: `${stmt}\n`, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
};

function makeCursorDb(home, chatIds, kvKeys = []) {
  const p = path.join(home, appBase('Cursor'), 'User', 'globalStorage', 'state.vscdb');
  sql(p, `
    CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    ${chatIds.map((id) => `INSERT INTO composerHeaders VALUES ('${id}', '{"title":"${CANARY_TITLE}"}');`).join('\n')}
    ${chatIds.map((id) => `INSERT INTO cursorDiskKV VALUES ('composerData:${id}', '{"msg":"${CANARY_MSG}"}');`).join('\n')}
    ${kvKeys.map((k) => `INSERT INTO cursorDiskKV VALUES ('agentKv:blob:${k}', zeroblob(4096));`).join('\n')}
  `);
  return p;
}

function makeGrokSession(home, id, kvKeys = [], { changedFormat = false } = {}) {
  const p = path.join(home, '.grok', 'agent-host-daemon', 'sessions', id, 'session.sqlite');
  if (changedFormat) {
    sql(p, 'CREATE TABLE v2_events (id INTEGER PRIMARY KEY, payload BLOB); INSERT INTO v2_events VALUES (1, zeroblob(4096));');
    return p;
  }
  sql(p, `
    CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    ${kvKeys.map((k) => `INSERT INTO cursorDiskKV VALUES ('agentKv:blob:${k}', zeroblob(4096));`).join('\n')}
  `);
  return p;
}

test('double storage: complete migration (all old chats in new store, no chat text leaked)', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cursorDbPath = makeCursorDb(home, ['c1', 'c2'], ['k1', 'k2']);
  makeGrokSession(home, 'c1', ['k1']);
  makeGrokSession(home, 'c2', ['k2']);
  const d = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions'), measureKvBytes: true });
  assert.equal(d.status, 'verified');
  assert.equal(d.state, 'complete');
  assert.equal(d.inBoth, 2);
  assert.equal(d.onlyInOld, 0);
  assert.equal(d.onlyInNew, 0);
  assert.equal(d.duplicateKvKeys, 2);
  assert.equal(d.duplicateKvBytes, 8192);
  assert.ok(!JSON.stringify(d).includes(CANARY_TITLE));
  assert.ok(!JSON.stringify(d).includes(CANARY_MSG));
});

test('double storage: partial migration (some in both, some only in old, some only in new)', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cursorDbPath = makeCursorDb(home, ['c1', 'c2', 'c3'], ['k1']);
  makeGrokSession(home, 'c1', ['k1']);
  makeGrokSession(home, 'c4', ['k4']);
  const d = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions'), measureKvBytes: true });
  assert.equal(d.status, 'verified');
  assert.equal(d.state, 'partial');
  assert.equal(d.inBoth, 1);
  assert.equal(d.onlyInOld, 2);
  assert.equal(d.onlyInNew, 1);
  assert.ok(d.duplicateSessionBytes > 0);
  assert.ok(d.onlyNewSessionBytes > 0);
  const rendered = render({
    version: '0.1.0', tookMs: 10, agents: [], processes: [], processesAvailable: false,
    duplicates: [], partials: [], unreferenced: [], models: [], roots: [], warnings: [],
    totals: { modelFiles: 0, logical: 0, allocated: 0, heldAlone: 0, agentAllocated: 0, agentSharedSaved: 0, processRss: 0 },
    reclaimable: { duplicates: 0, partials: 0, agents: 0, unverifiedDuplicates: 0 },
    doubleStorage: d, vendorActions: [],
  });
  assert.match(rendered, /1 of 3 chats are in both stores/);
  assert.match(rendered, /2 chats exist nowhere else/);
  assert.ok(!rendered.includes(CANARY_TITLE));
  assert.ok(!rendered.includes(CANARY_MSG));
});

test('double storage: unfinished migration (new session DBs exist but are empty)', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cursorDbPath = makeCursorDb(home, ['c1', 'c2']);
  makeGrokSession(home, 'c1', []);
  makeGrokSession(home, 'c2', []);
  const d = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions') });
  assert.equal(d.status, 'verified');
  assert.equal(d.state, 'unfinished');
  assert.equal(d.inBoth, 0);
  assert.equal(d.emptyInNew, 2);
  assert.equal(d.onlyInOld, 2);
});

test('double storage: changed-format databases return unverified and never guess', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cursorDbPath = makeCursorDb(home, ['c1']);
  makeGrokSession(home, 'c1', [], { changedFormat: true });
  const d1 = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions') });
  assert.equal(d1.status, 'unverified');
  assert.match(d1.why, /format changed/i);

  // Also test changed Cursor schema
  const home2 = tempHome();
  t.after(() => fs.rmSync(home2, { recursive: true, force: true }));
  const badCursor = path.join(home2, appBase('Cursor'), 'User', 'globalStorage', 'state.vscdb');
  sql(badCursor, 'CREATE TABLE new_schema (id TEXT PRIMARY KEY);');
  makeGrokSession(home2, 'c1', ['k1']);
  const d2 = detectDoubleStorage({ cursorDbPath: badCursor, grokDir: path.join(home2, '.grok/agent-host-daemon/sessions') });
  assert.equal(d2.status, 'unverified');
  assert.match(d2.why, /schema changed/i);
});

test('agent totals count shared cloned blocks once instead of twice', async (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  useHome(home);
  const cow = volume(home).cow;
  const f1 = path.join(home, '.claude/projects/p1/big.jsonl');
  const f2 = path.join(home, '.codex/sessions/big.jsonl');
  fs.mkdirSync(path.dirname(f1), { recursive: true });
  fs.mkdirSync(path.dirname(f2), { recursive: true });
  const payload = Buffer.alloc(2 * 1024 * 1024, 65);
  fs.writeFileSync(f1, payload);
  if (cow) cloneFile(f1, f2);
  else fs.linkSync(f1, f2);

  const r = await scan({ processes: false, cache: false, checkDoubleStorage: false });
  const singleAlloc = Number(fs.lstatSync(f1, { bigint: true }).blocks) * 512;
  // Shared blocks across the two agent trees must be counted ONCE (~2 MB), not twice (~4 MB).
  assert.ok(r.totals.agentAllocated < singleAlloc * 1.5, `expected ~${singleAlloc} bytes, got ${r.totals.agentAllocated}`);
  if (cow) assert.ok(r.totals.agentSharedSaved >= singleAlloc * 0.9, `expected sharedSaved >= ${singleAlloc}, got ${r.totals.agentSharedSaved}`);
});

test('superseded IDE extensions (not in extensions.json) are quarantined with undo while active extensions stay untouched', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const extRoot = path.join(home, '.vscode/extensions');
  const activeDir = path.join(extRoot, 'vendor.pkg-2.0.0');
  const oldDir1 = path.join(extRoot, 'vendor.pkg-1.0.0');
  const oldDir2 = path.join(extRoot, 'vendor.pkg-1.5.0');
  for (const d of [activeDir, oldDir1, oldDir2]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'main.js'), Buffer.alloc(100000, 7));
  }
  fs.writeFileSync(path.join(extRoot, 'extensions.json'), JSON.stringify([
    { identifier: { id: 'vendor.pkg' }, version: '2.0.0', relativeLocation: 'vendor.pkg-2.0.0' },
  ]));
  const before = snapshot(home);

  const dry = JSON.parse(run(home, ['reclaim', '--dry-run', '--json']).stdout);
  const sup = dry.find((x) => x.what.includes('superseded extension'));
  assert.ok(sup, 'superseded extensions offered for reclaim');
  assert.equal(sup.paths.length, 2);
  assert.ok(!sup.paths.includes(activeDir), 'active extension is never offered');

  const rec = run(home, ['reclaim', '--select', sup.id, '--yes']);
  assert.equal(rec.status, 0, rec.stdout + rec.stderr);
  assert.equal(fs.existsSync(activeDir), true, 'active extension remains untouched');
  assert.equal(fs.existsSync(oldDir1), false);
  assert.equal(fs.existsSync(oldDir2), false);

  const und = run(home, ['undo', '--yes']);
  assert.equal(und.status, 0, und.stdout + und.stderr);
  assert.deepEqual(snapshot(home), before);
});

test('adversarial edge cases: malformed bubbleId key, sideloaded extension, and zero-overlap rendering', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cursorDbPath = makeCursorDb(home, ['c1']);
  // Inject malformed bubbleId without second colon (must not add ':' as a fake chat ID)
  sql(cursorDbPath, "INSERT INTO cursorDiskKV VALUES ('bubbleId:malformed-no-colon', '{}');");
  makeGrokSession(home, 'c99', ['k99']);
  const d = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions') });
  assert.equal(d.status, 'verified');
  assert.equal(d.state, 'none');
  assert.equal(d.totalOldChats, 1, 'malformed bubbleId key must not inflate totalOldChats');
  assert.equal(d.onlyInOld, 1);
  assert.equal(d.onlyInNew, 1);

  const rendered = render({
    version: '0.1.0', tookMs: 10, agents: [], processes: [], processesAvailable: false,
    duplicates: [], partials: [], unreferenced: [], models: [], roots: [], warnings: [],
    totals: { modelFiles: 0, logical: 0, allocated: 0, heldAlone: 0, agentAllocated: 0, agentSharedSaved: 0, processRss: 0 },
    reclaimable: { duplicates: 0, partials: 0, agents: 0, unverifiedDuplicates: 0 },
    doubleStorage: d, vendorActions: [],
  }, { all: true });
  assert.match(rendered, /No overlapping chat IDs found/);

  // Sideloaded extension without any active version in extensions.json must NOT be marked superseded
  const extRoot = path.join(home, '.vscode/extensions');
  const activeDir = path.join(extRoot, 'vendor.pkg-2.0.0');
  const sideloadDir = path.join(extRoot, 'my.dev-ext-0.0.1');
  for (const d2 of [activeDir, sideloadDir]) {
    fs.mkdirSync(d2, { recursive: true });
    fs.writeFileSync(path.join(d2, 'main.js'), Buffer.alloc(10000, 1));
  }
  fs.writeFileSync(path.join(extRoot, 'extensions.json'), JSON.stringify([
    { identifier: { id: 'vendor.pkg' }, version: '2.0.0', relativeLocation: 'vendor.pkg-2.0.0' },
  ]));
  const dry = JSON.parse(run(home, ['reclaim', '--dry-run', '--json']).stdout);
  assert.ok(!dry.some((x) => x.what.includes('superseded extension')), 'sideloaded extension must never be offered as superseded');
});

test('multi-profile IDE extensions: second profile protects its version, broken profile list or custom extensions-dir fails closed, and Cursor profiles work', async (t) => {
  const { splitExtensions } = await import('../src/agents.js');

  // 1. Second VS Code profile uses v1.0.0; default uses v2.0.0; v0.9.0 is unused by both -> ONLY v0.9.0 is superseded.
  const h1 = tempHome();
  t.after(() => fs.rmSync(h1, { recursive: true, force: true }));
  const ext1 = path.join(h1, '.vscode/extensions');
  const user1 = path.join(h1, appBase('Code'), 'User');
  for (const v of ['vendor.pkg-0.9.0', 'vendor.pkg-1.0.0', 'vendor.pkg-2.0.0']) {
    fs.mkdirSync(path.join(ext1, v), { recursive: true });
    fs.writeFileSync(path.join(ext1, v, 'a.js'), 'x');
  }
  fs.writeFileSync(path.join(ext1, 'extensions.json'), JSON.stringify([
    { identifier: { id: 'vendor.pkg' }, relativeLocation: 'vendor.pkg-2.0.0' },
  ]));
  fs.mkdirSync(path.join(user1, 'globalStorage'), { recursive: true });
  fs.writeFileSync(path.join(user1, 'globalStorage/storage.json'), JSON.stringify({
    userDataProfiles: [{ location: 'prof-work', name: 'Work' }],
  }));
  fs.mkdirSync(path.join(user1, 'profiles/prof-work'), { recursive: true });
  fs.writeFileSync(path.join(user1, 'profiles/prof-work/extensions.json'), JSON.stringify([
    { identifier: { id: 'vendor.pkg' }, relativeLocation: 'vendor.pkg-1.0.0' },
  ]));
  const sp1 = splitExtensions(ext1, { userDir: user1 });
  assert.ok(sp1);
  assert.deepEqual(sp1.superseded.map((p) => path.basename(p)), ['vendor.pkg-0.9.0']);
  assert.ok(sp1.active.some((p) => path.basename(p) === 'vendor.pkg-1.0.0'), 'version used by second profile is protected');

  // 2. Broken profile list -> fail closed (returns null, offers nothing).
  fs.writeFileSync(path.join(user1, 'profiles/prof-work/extensions.json'), '{broken json');
  assert.equal(splitExtensions(ext1, { userDir: user1 }), null);

  // 3. Custom extensions-dir in argv.json -> fail closed (returns null, offers nothing).
  fs.writeFileSync(path.join(user1, 'profiles/prof-work/extensions.json'), '[]');
  const argvPath = path.join(h1, '.vscode/argv.json');
  fs.writeFileSync(argvPath, '// comment\n{"extensions-dir": "/custom/vscode/exts"}\n');
  assert.equal(splitExtensions(ext1, { userDir: user1, argvPath }), null);

  // 4. Cursor's own profiles protect versions in use by a second Cursor profile.
  const h2 = tempHome();
  t.after(() => fs.rmSync(h2, { recursive: true, force: true }));
  const cExt = path.join(h2, '.cursor/extensions');
  const cUser = path.join(h2, appBase('Cursor'), 'User');
  for (const v of ['openai.chatgpt-1.0.0', 'openai.chatgpt-2.0.0']) {
    fs.mkdirSync(path.join(cExt, v), { recursive: true });
    fs.writeFileSync(path.join(cExt, v, 'a.js'), 'x');
  }
  fs.writeFileSync(path.join(cExt, 'extensions.json'), JSON.stringify([
    { identifier: { id: 'openai.chatgpt' }, relativeLocation: 'openai.chatgpt-2.0.0' },
  ]));
  fs.mkdirSync(path.join(cUser, 'profiles/p2'), { recursive: true });
  fs.writeFileSync(path.join(cUser, 'profiles/p2/extensions.json'), JSON.stringify([
    { identifier: { id: 'openai.chatgpt' }, relativeLocation: 'openai.chatgpt-1.0.0' },
  ]));
  const sp2 = splitExtensions(cExt, { userDir: cUser });
  assert.ok(sp2);
  assert.deepEqual(sp2.superseded, [], 'Cursor second-profile extension is protected');
});

test('five user profiles get a useful or honest first screen with no empty tables or errors', (t) => {
  const mk = () => {
    const h = tempHome();
    t.after(() => fs.rmSync(h, { recursive: true, force: true }));
    return h;
  };
  const old = (p) => { const d = new Date(Date.now() - 30 * 86400000); fs.utimesSync(p, d, d); };

  // 1. Claude Code only
  const h1 = mk();
  const cSess = path.join(h1, '.claude/projects/-tmp-p1/s1.jsonl');
  fs.mkdirSync(path.dirname(cSess), { recursive: true });
  fs.writeFileSync(cSess, Buffer.alloc(2 * 1024 * 1024, 65)); old(cSess);
  const r1 = run(h1, []);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /Claude Code: session transcripts/);
  assert.match(r1.stdout, /deadweights shrink --dry-run/);

  // 2. Codex only
  const h2 = mk();
  const xSess = path.join(h2, '.codex/sessions/2026/01/r1.jsonl');
  fs.mkdirSync(path.dirname(xSess), { recursive: true });
  fs.writeFileSync(xSess, Buffer.alloc(2 * 1024 * 1024, 66)); old(xSess);
  const r2 = run(h2, []);
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /Codex: session transcripts/);

  // 3. Cursor before the rename (state.vscdb only, no Grok Build)
  const h3 = mk();
  const db3 = path.join(h3, appBase('Cursor'), 'User/globalStorage/state.vscdb');
  fs.mkdirSync(path.dirname(db3), { recursive: true });
  fs.writeFileSync(db3, Buffer.alloc(105 * 1024 * 1024, 0));
  const r3 = run(h3, []);
  assert.equal(r3.status, 0, r3.stderr);
  assert.match(r3.stdout, /Cursor: chat database \(state\.vscdb\)/);
  assert.match(r3.stdout, /do not delete it/);

  // 4. Local models only (duplicate GGUF)
  const h4 = mk();
  const m1 = path.join(h4, '.lmstudio/models/org/m1.gguf');
  const m2 = path.join(h4, 'models/copy/m1.gguf');
  fs.mkdirSync(path.dirname(m1), { recursive: true });
  fs.mkdirSync(path.dirname(m2), { recursive: true });
  const blob = Buffer.alloc(2 * 1024 * 1024, 42);
  fs.writeFileSync(m1, blob); old(m1);
  fs.writeFileSync(m2, blob); old(m2);
  const r4 = run(h4, ['--hardlink']);
  assert.equal(r4.status, 0, r4.stderr);
  assert.match(r4.stdout, /Duplicate local AI models/);
  assert.match(r4.stdout, /deadweights reclaim/);

  // 5. None of these (empty home)
  const h5 = mk();
  const r5 = run(h5, []);
  assert.equal(r5.status, 0, r5.stderr);
  assert.match(r5.stdout, /Nothing worth clearing found on this machine/);
  assert.ok(!r5.stdout.includes('Top findings'), 'no empty findings section');
});
