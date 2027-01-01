import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { allocBytes } from '../src/util.js';

const BIN = fileURLToPath(new URL('../bin/deadweights.js', import.meta.url));
const FIXTURE = fileURLToPath(new URL('../scripts/fixture.js', import.meta.url));

test('allocBytes falls back cleanly when st.blocks is absent (Windows stat shape)', () => {
  assert.equal(allocBytes({ size: 0n }), 0);
  assert.equal(allocBytes({ size: 1n }), 4096);
  assert.equal(allocBytes({ size: 4096n }), 4096);
  assert.equal(allocBytes({ size: 4097n }), 8192);
});

test('read-only scan works on Windows and destructive commands refuse cleanly', (t) => {
  if (process.platform !== 'win32') return t.skip('Windows-only runtime test');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-win-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    DEADWEIGHTS_HOME: path.join(home, '.dw'),
  };
  const mk = spawnSync(process.execPath, [FIXTURE, home], { encoding: 'utf8', env });
  assert.equal(mk.status, 0, mk.stderr);

  // Add a Windows Cursor state.vscdb so APPDATA path discovery is exercised
  const cursorDb = path.join(env.APPDATA, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  fs.mkdirSync(path.dirname(cursorDb), { recursive: true });
  fs.writeFileSync(cursorDb, Buffer.alloc(1024 * 1024, 0));

  const scanRes = spawnSync(process.execPath, [BIN, '--json'], { encoding: 'utf8', env });
  assert.equal(scanRes.status, 0, scanRes.stderr);
  const report = JSON.parse(scanRes.stdout);
  assert.ok(report.totals.allocated > 0, 'models measured on Windows');
  assert.ok(report.totals.agentAllocated >= 1024 * 1024, 'Windows APPDATA Cursor storage measured');
  assert.equal(report.reclaimable.agents, 0, 'Windows scan marks agent items read-only');

  const humanRes = spawnSync(process.execPath, [BIN], { encoding: 'utf8', env });
  assert.equal(humanRes.status, 0, humanRes.stderr);
  assert.match(humanRes.stdout, /deadweights/);

  const shareRes = spawnSync(process.execPath, [BIN, '--share'], { encoding: 'utf8', env });
  assert.equal(shareRes.status, 0, shareRes.stderr);
  assert.match(shareRes.stdout, /^AI on Windows:/);

  for (const cmd of ['reclaim', 'compact', 'shrink', 'undo', 'purge', 'stop']) {
    const r = spawnSync(process.execPath, [BIN, cmd], { encoding: 'utf8', env });
    assert.equal(r.status, 2, `${cmd} must exit 2 on Windows`);
    assert.match(r.stderr, /Windows is read-only for now/);
  }
});
