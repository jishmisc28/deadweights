import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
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

function makeCursorDb(home, chatIds, kvKeys = [], { bubbles = true, subagents = [], extraSql = '' } = {}) {
  const p = path.join(home, appBase('Cursor'), 'User', 'globalStorage', 'state.vscdb');
  const subSet = new Set(subagents);
  sql(p, `
    CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, isSubagent INTEGER DEFAULT 0, value TEXT);
    CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    ${chatIds.map((id) => `INSERT INTO composerHeaders VALUES ('${id}', ${subSet.has(id) ? 1 : 0}, '{"title":"${CANARY_TITLE}"}');`).join('\n')}
    ${chatIds.map((id) => `INSERT INTO cursorDiskKV VALUES ('composerData:${id}', '{"msg":"${CANARY_MSG}"}');`).join('\n')}
    ${bubbles ? chatIds.map((id) => `INSERT INTO cursorDiskKV VALUES ('bubbleId:${id}:b1', '{"msg":"${CANARY_MSG}"}');`).join('\n') : ''}
    ${kvKeys.map((k) => {
      const [key, len] = Array.isArray(k) ? k : [k, 4096];
      return `INSERT INTO cursorDiskKV VALUES ('agentKv:blob:${key}', zeroblob(${len}));`;
    }).join('\n')}
    ${extraSql}
  `);
  return p;
}

function makeGrokSession(home, id, kvKeys = [], { changedFormat = false, bubbleCount = 0 } = {}) {
  const p = path.join(home, '.grok', 'agent-host-daemon', 'sessions', id, 'session.sqlite');
  if (changedFormat) {
    sql(p, 'CREATE TABLE v2_events (id INTEGER PRIMARY KEY, payload BLOB); INSERT INTO v2_events VALUES (1, zeroblob(4096));');
    return p;
  }
  const bubSql = Array.from({ length: bubbleCount }, (_, i) => `INSERT INTO cursorDiskKV VALUES ('bubbleId:${id}:b${i + 1}', zeroblob(64));`).join('\n');
  sql(p, `
    CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    ${kvKeys.map((k) => {
      const [key, len] = Array.isArray(k) ? k : [k, 4096];
      return `INSERT INTO cursorDiskKV VALUES ('agentKv:blob:${key}', zeroblob(${len}));`;
    }).join('\n')}
    ${bubSql}
  `);
  return p;
}

test('double storage: complete migration (all old chats in new store, no chat text leaked)', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cursorDbPath = makeCursorDb(home, ['c1', 'c2'], ['k1', 'k2']);
  makeGrokSession(home, 'c1', ['k1']);
  makeGrokSession(home, 'c2', ['k2']);
  const d = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions'), projectsDir: path.join(home, '.cursor/projects'), measureKvBytes: true });
  assert.equal(d.status, 'verified');
  assert.equal(d.state, 'complete');
  assert.equal(d.inBoth.withMessages, 2);
  assert.equal(d.onlyInOld.withMessages, 0);
  assert.equal(d.onlyInOld.unclear, 0);
  assert.equal(d.onlyInNew, 0);
  assert.equal(d.duplicateKvKeys, 2);
  assert.equal(d.duplicateKvBytes, 8192);
  assert.equal(d.mismatchedKvKeys, 0);
  assert.ok(!JSON.stringify(d).includes(CANARY_TITLE));
  assert.ok(!JSON.stringify(d).includes(CANARY_MSG));
});

test('double storage: partial migration (some in both, some only in old, some only in new)', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cursorDbPath = makeCursorDb(home, ['c1', 'c2', 'c3'], ['k1']);
  makeGrokSession(home, 'c1', ['k1']);
  makeGrokSession(home, 'c4', ['k4']);
  const d = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions'), projectsDir: path.join(home, '.cursor/projects'), measureKvBytes: true });
  assert.equal(d.status, 'verified');
  assert.equal(d.state, 'partial');
  assert.equal(d.inBoth.withMessages, 1);
  assert.equal(d.onlyInOld.withMessages, 2);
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
  assert.match(rendered, /1 chat with messages in both places/);
  assert.match(rendered, /2 chats with messages exist only there/);
  assert.match(rendered, /matching data in\s+both copies/);
  assert.ok(!rendered.includes(CANARY_TITLE));
  assert.ok(!rendered.includes(CANARY_MSG));
});

test('double storage: unfinished migration (new session DBs exist but are empty)', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cursorDbPath = makeCursorDb(home, ['c1', 'c2']);
  makeGrokSession(home, 'c1', []);
  makeGrokSession(home, 'c2', []);
  const d = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions'), projectsDir: path.join(home, '.cursor/projects') });
  assert.equal(d.status, 'verified');
  assert.equal(d.state, 'unfinished');
  assert.equal(d.inBoth.total, 0);
  assert.equal(d.emptyInNew, 2);
  assert.equal(d.onlyInOld.withMessages, 2);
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
  const d = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions'), projectsDir: path.join(home, '.cursor/projects') });
  assert.equal(d.status, 'verified');
  assert.equal(d.state, 'none');
  assert.equal(d.oldChats.total, 1, 'malformed bubbleId key must not inflate total IDs');
  assert.equal(d.onlyInOld.withMessages, 1);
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

test('double storage classification: empty draft, header without body, subagent, inline composerData, fewer messages in new, unreadable DB, and mismatched KV size', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const trUuid = '11111111-2222-3333-4444-555555555555';
  const cursorDbPath = makeCursorDb(
    home,
    ['real-shared', 'sub-shared', 'real-only-old', 'unreadable-shared'],
    [['same-k', 4096], ['diff-k', 4096]],
    {
      bubbles: true,
      subagents: ['sub-shared'],
      extraSql: `
        -- Add extra bubbles to real-shared so old has 3 bubbles (new will have only 1 -> fewerInNew)
        INSERT INTO cursorDiskKV VALUES ('bubbleId:real-shared:b2', '{}');
        INSERT INTO cursorDiskKV VALUES ('bubbleId:real-shared:b3', '{}');
        -- Empty draft: small composerData <= 4096 bytes, no bubbleId
        INSERT INTO cursorDiskKV VALUES ('composerData:empty-draft', zeroblob(2048));
        -- Header without a body: composerHeaders row only, no composerData, no bubbleId
        INSERT INTO composerHeaders VALUES ('header-only', 0, '{}');
        -- Messages inline inside composerData (> 4096 bytes, no bubbleId) -> unclear
        INSERT INTO cursorDiskKV VALUES ('composerData:inline-msgs', zeroblob(9000));
        -- Transcript filename match with no bubbleId and small composerData -> unclear
        INSERT INTO cursorDiskKV VALUES ('composerData:${trUuid}', zeroblob(500));
      `,
    },
  );
  // Create agent-transcripts filename for trUuid (never opened, filename only)
  const trDir = path.join(home, '.cursor/projects/proj1/agent-transcripts');
  fs.mkdirSync(trDir, { recursive: true });
  fs.writeFileSync(path.join(trDir, `${trUuid}.jsonl`), CANARY_MSG);

  // Grok sessions: real-shared has fewer bubbles (1 vs 3) and one size-mismatched KV key; sub-shared matches (1 vs 1); unreadable-shared is corrupt
  makeGrokSession(home, 'real-shared', [['same-k', 4096], ['diff-k', 1024]], { bubbleCount: 1 });
  makeGrokSession(home, 'sub-shared', [], { bubbleCount: 1 });
  const badPath = path.join(home, '.grok/agent-host-daemon/sessions/unreadable-shared/session.sqlite');
  fs.mkdirSync(path.dirname(badPath), { recursive: true });
  fs.writeFileSync(badPath, 'not a sqlite database');

  const d = detectDoubleStorage({
    cursorDbPath,
    grokDir: path.join(home, '.grok/agent-host-daemon/sessions'),
    projectsDir: path.join(home, '.cursor/projects'),
    measureKvBytes: true,
  });
  assert.equal(d.status, 'verified');
  assert.equal(d.state, 'partial');
  assert.equal(d.inBoth.withMessages, 2);
  assert.equal(d.inBoth.subagents, 1);
  assert.equal(d.onlyInOld.withMessages, 1, 'only real-only-old has messages and is absent from new');
  assert.equal(d.onlyInOld.unclear, 2, 'inline-msgs and transcript-named ID are unclear');
  assert.equal(d.onlyInOld.empty, 2, 'empty-draft and header-only are empty and not counted as chats');
  assert.equal(d.unverifiedInNew.withMessages, 1, 'unreadable session DB must not be counted in onlyInOld');
  assert.equal(d.bubbleCompare.newStoreUsesBubbleId, true);
  assert.equal(d.bubbleCompare.fewerInNew, 1, 'real-shared has 1 bubble in new vs 3 in old');
  assert.equal(d.bubbleCompare.match, 1, 'sub-shared has 1 bubble in both');
  assert.equal(d.duplicateKvKeys, 1, 'only same-length KV key counted');
  assert.equal(d.duplicateKvBytes, 4096);
  assert.equal(d.mismatchedKvKeys, 1, 'different-length KV key flagged as mismatch');
  assert.ok(!JSON.stringify(d).includes(CANARY_MSG));

  const out = render({
    version: '0.1.0', tookMs: 10, agents: [], processes: [], processesAvailable: false,
    duplicates: [], partials: [], unreferenced: [], models: [], roots: [], warnings: [],
    totals: { modelFiles: 0, logical: 0, allocated: 0, heldAlone: 0, agentAllocated: 0, agentSharedSaved: 0, processRss: 0 },
    reclaimable: { duplicates: 0, partials: 0, agents: 0, unverifiedDuplicates: 0 },
    doubleStorage: d, vendorActions: [],
  }, { all: true });
  assert.match(out, /1 chat with messages and 2 unclear exist only in state\.vscdb/);
  assert.match(out, /2 empty old-store IDs/);
  assert.match(out, /1 shared chat has fewer messages in the new store/);
});

test('read-only scan leaves no new -wal or -shm files beside Cursor or Grok DBs (including with non-empty -wal)', async (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cursorDbPath = makeCursorDb(home, ['c1'], ['k1']);
  const grokDbPath = makeGrokSession(home, 'c1', ['k1']);

  // Case 1: no -wal or -shm exists before scan
  assert.equal(fs.existsSync(`${cursorDbPath}-wal`), false);
  assert.equal(fs.existsSync(`${cursorDbPath}-shm`), false);
  assert.equal(fs.existsSync(`${grokDbPath}-wal`), false);
  assert.equal(fs.existsSync(`${grokDbPath}-shm`), false);
  const d1 = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions'), projectsDir: path.join(home, '.cursor/projects') });
  assert.equal(d1.status, 'verified');
  assert.equal(fs.existsSync(`${cursorDbPath}-wal`), false, 'no -wal created beside state.vscdb');
  assert.equal(fs.existsSync(`${cursorDbPath}-shm`), false, 'no -shm created beside state.vscdb');
  assert.equal(fs.existsSync(`${grokDbPath}-wal`), false, 'no -wal created beside session.sqlite');
  assert.equal(fs.existsSync(`${grokDbPath}-shm`), false, 'no -shm created beside session.sqlite');

  // Case 2: WAL mode with a real non-empty -wal file (writer connection held open so SQLite does not checkpoint on exit)
  const walPath = `${cursorDbPath}-wal`;
  const shmPath = `${cursorDbPath}-shm`;
  const writer = spawn(sqliteBin(), ['-batch', cursorDbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      let out = '';
      writer.stdout.on('data', (chunk) => {
        out += chunk.toString();
        if (out.includes('WAL_READY')) resolve();
      });
      writer.on('error', reject);
      writer.on('exit', (code) => reject(new Error(`writer exited early: ${code}`)));
      writer.stdin.write("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO cursorDiskKV VALUES ('bubbleId:c2:b1', zeroblob(8192)); SELECT 'WAL_READY';\n");
    });
    assert.equal(fs.existsSync(walPath), true, 'fixture must actually have a -wal file');
    const walBefore = fs.statSync(walPath).size;
    assert.ok(walBefore > 0, `fixture -wal must be non-empty (got ${walBefore})`);
    const filesBefore = fs.readdirSync(path.dirname(cursorDbPath)).sort();
    const grokFilesBefore = fs.readdirSync(path.dirname(grokDbPath)).sort();

    const d2 = detectDoubleStorage({ cursorDbPath, grokDir: path.join(home, '.grok/agent-host-daemon/sessions'), projectsDir: path.join(home, '.cursor/projects') });
    assert.equal(d2.status, 'verified');
    assert.equal(d2.oldChats.withMessages, 2, 'read-only scan must see uncommitted-to-main WAL row c2');
    assert.deepEqual(fs.readdirSync(path.dirname(cursorDbPath)).sort(), filesBefore, 'no new files beside state.vscdb');
    assert.deepEqual(fs.readdirSync(path.dirname(grokDbPath)).sort(), grokFilesBefore, 'no new files beside session.sqlite');
    assert.equal(fs.statSync(walPath).size, walBefore, 'WAL size unchanged after read-only scan');
  } finally {
    writer.stdin.end();
    writer.kill('SIGTERM');
  }
});

test('first screen handles non-clone volumes, --hardlink wording, --share consistency, and clean word wrapping', async (t) => {
  const { buildFindings, wrap } = await import('../src/report.js');
  const baseReport = {
    version: '0.1.0', tookMs: 10, agents: [], processes: [], processesAvailable: false,
    partials: [], unreferenced: [], models: [], roots: [], warnings: [],
    totals: { modelFiles: 2, logical: 244e6, allocated: 244e6, heldAlone: 244e6, agentAllocated: 0, agentSharedSaved: 0, processRss: 0 },
    reclaimable: { duplicates: 0, partials: 0, agents: 0, unverifiedDuplicates: 0 },
    doubleStorage: null, vendorActions: [],
  };

  // Fault 1: on ext4 (cannot clone, no --hardlink), duplicates must appear on the first screen as held back with --hardlink option.
  const ext4Report = {
    ...baseReport,
    duplicates: [{
      status: 'verified', size: 122e6, keep: { path: '/a', tool: 'Ollama' },
      copies: [{ path: '/b', tool: 'LM Studio', skip: 'ext4 cannot clone files; allow a hard link with --hardlink', hardlinkFrees: 122e6 }],
    }],
  };
  const f1 = buildFindings(ext4Report);
  assert.equal(f1.length, 1);
  assert.equal(f1[0].bytes, 122e6);
  assert.match(f1[0].headline, /Duplicate local AI models/);
  assert.match(f1[0].safety, /cannot clone/i);
  assert.match(f1[0].next, /--hardlink/);

  // Fault 2: with --hardlink enabled, text must NOT promise copy-on-write clones and Next must include --hardlink.
  const hlReport = {
    ...baseReport,
    reclaimable: { ...baseReport.reclaimable, duplicates: 122e6 },
    duplicates: [{
      status: 'verified', size: 122e6, keep: { path: '/a', tool: 'Ollama' },
      copies: [{ path: '/b', tool: 'LM Studio', method: 'hardlink', frees: 122e6 }],
    }],
  };
  const f2 = buildFindings(hlReport);
  assert.equal(f2.length, 1);
  assert.ok(!/copy-on-write|clone/i.test(f2[0].safety), 'must not promise clones when using hard links');
  assert.match(f2[0].safety, /hard link/i);
  assert.match(f2[0].next, /deadweights reclaim --hardlink/);

  // Fault 3: --share and scan must agree on the top finding and use OS-neutral wording on Linux.
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cacheFile = path.join(home, '.cache/huggingface/hub/old.tmp');
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, Buffer.alloc(2 * 1024 * 1024, 1));
  const oldDate = new Date(Date.now() - 30 * 86400000);
  fs.utimesSync(cacheFile, oldDate, oldDate);
  const scanJson = JSON.parse(run(home, ['--json']).stdout);
  const shareJson = JSON.parse(run(home, ['--share', '--json']).stdout);
  assert.equal(shareJson.agents, scanJson.totals.agentAllocated);
  assert.equal(shareJson.models, scanJson.totals.allocated);
  const expectedTop = buildFindings(scanJson)[0];
  if (expectedTop) assert.ok(shareJson.topFinding.includes(expectedTop.headline));

  // Word-wrap check: long lines wrap at spaces, never breaking words across lines.
  const wrapped = wrap('Cursor / Grok Build: 594 chats with messages in both places (5.6 GB in overlapping session files)', 60, '            ');
  assert.ok(wrapped.length >= 2);
  for (const line of wrapped) {
    assert.ok(!/sess$|f$/.test(line.trim()), `word split across lines: ${line}`);
  }
});

test('state.vscdb wording says chats and other app data, never claiming editor settings', async () => {
  const { buildFindings, render } = await import('../src/report.js');
  const base = {
    version: '0.1.2', tookMs: 10, agents: [], processes: [], processesAvailable: false,
    duplicates: [], partials: [], unreferenced: [], models: [], roots: [], warnings: [],
    totals: { modelFiles: 0, logical: 0, allocated: 0, heldAlone: 0, agentAllocated: 0, agentSharedSaved: 0, processRss: 0 },
    reclaimable: { duplicates: 0, partials: 0, agents: 0, unverifiedDuplicates: 0 },
    doubleStorage: null, vendorActions: [],
  };

  // 1. Pre-rename Cursor (no Grok Build double storage)
  const preRename = buildFindings({
    ...base,
    vendorActions: [{ tool: 'Cursor / Grok Build', bytes: 200e6, needFreeBytes: 400e6 }],
  });
  assert.equal(preRename.length, 1);
  assert.match(preRename[0].safety, /chats and other app data/);
  assert.ok(!/settings/i.test(preRename[0].safety));

  // 2. Complete migration (0 chats only in state.vscdb) — both default screen and --all
  const completeDs = {
    status: 'verified', state: 'complete', sharedBlocks: false,
    cursorAlloc: 100e6, grokAlloc: 100e6,
    oldChats: { withMessages: 2, unclear: 0, empty: 0, subagents: 0, total: 2 },
    inBoth: { withMessages: 2, unclear: 0, empty: 0, subagents: 0, total: 2 },
    onlyInOld: { withMessages: 0, unclear: 0, empty: 0, subagents: 0, total: 0 },
    unverifiedInNew: { withMessages: 0, unclear: 0, empty: 0, subagents: 0, total: 0 },
    bubbleCompare: { match: 0, fewerInNew: 0, moreInNew: 0, cannotCompare: 2, newStoreUsesBubbleId: false },
    onlyInNew: 0, emptyInNew: 0, unreadableNew: 0, changedFormatNew: 0,
    duplicateSessionBytes: 50e6, onlyNewSessionBytes: 0, duplicateKvKeys: 0, duplicateKvBytes: 0,
  };
  const completeFindings = buildFindings({ ...base, doubleStorage: completeDs });
  assert.match(completeFindings[0].safety, /other app data/);
  assert.ok(!/settings/i.test(completeFindings[0].safety));

  const allText = render({ ...base, doubleStorage: completeDs }, { all: true });
  assert.match(allText, /other app data/);
  assert.ok(!/settings/i.test(allText));
});
