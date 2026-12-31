import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { buildFixture } from '../scripts/fixture.js';
import { contents, run, selectAll, snapshot, strays, tempHome, useHome } from './helpers.js';
import { scan } from '../src/scan.js';
import { applyPlan, undo } from '../src/apply.js';
import { reclaimItems } from '../src/cli.js';

const fixture = (t, scale = 0.06) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  buildFixture(home, { scale });
  return home;
};
const lm = '.lmstudio/models/lmstudio-community/Qwen3-14B-GGUF/Qwen3-14B-Q4_K_M.gguf';

test('scan finds exactly the planted duplicates and changes nothing', (t) => {
  const home = fixture(t);
  const before = snapshot(home);
  const r = JSON.parse(run(home, ['--json']).stdout);
  assert.deepEqual(snapshot(home), before);
  assert.equal(r.duplicates.length, 2);
  assert.ok(r.duplicates.every((d) => d.status === 'verified'));
  assert.ok(!JSON.stringify(r.duplicates).includes('Llama-3.2-3B-Q4_K_M'), 'a file one bit away is not a duplicate');
  assert.equal(r.partials.length, 2);
  assert.equal(r.unreferenced.length, 1);
  assert.deepEqual(r.models.filter((m) => m.tool === 'Ollama').map((m) => m.name).sort(), ['llama3.2:latest', 'qwen3:14b', 'qwen3:14b-32k']);
});

test('apply then undo restores contents, modes, owners, times and links', (t) => {
  const home = fixture(t);
  fs.chmodSync(path.join(home, lm), 0o640);
  const before = snapshot(home);
  const ids = selectAll(home).map((i) => i.id).join(',');
  const a = run(home, ['reclaim', '--select', ids, '--yes', '--hardlink']);
  assert.equal(a.status, 0, a.stdout + a.stderr);
  const mid = snapshot(home);
  assert.deepEqual(strays(mid), []);
  for (const [k, v] of Object.entries(contents(mid))) assert.equal(v, before[k].sha, k);
  const u = run(home, ['undo', '--yes']);
  assert.equal(u.status, 0, u.stdout + u.stderr);
  assert.deepEqual(snapshot(home), before);
});

const points = ['dedupe:intent', 'dedupe:cloned', 'dedupe:verified', 'dedupe:backup', 'dedupe:renamed', 'dedupe:unlinked', 'quarantine:intent', 'quarantine:moved'];
for (const point of points) {
  test(`killed at ${point}: nothing lost, next run recovers, undo restores`, (t) => {
    const home = fixture(t);
    const before = snapshot(home);
    const kind = point.split(':')[0];
    const ids = selectAll(home, kind).map((i) => i.id).join(',');
    const a = run(home, ['reclaim', '--select', ids, '--yes', '--hardlink'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: point });
    assert.equal(a.signal, 'SIGKILL');
    if (kind === 'dedupe') for (const [k, v] of Object.entries(contents(before))) assert.equal(contents(snapshot(home))[k], v, `${k} is intact right after the crash`);
    assert.match(run(home, []).stdout, /interrupted/);
    run(home, ['undo', '--yes']);                       // recovers and stops there
    run(home, ['undo', '--yes']);                       // undoes what had completed
    const h = JSON.parse(run(home, ['history', '--json', '--all']).stdout);
    assert.ok(h.every((x) => !x.interrupted));
    assert.deepEqual(snapshot(home), before);
  });
}
for (const [point, kind] of [['undo:intent', 'dedupe'], ['undo:copied', 'dedupe'], ['undo:backup', 'dedupe'], ['undo:renamed', 'dedupe'], ['undo:unlinked', 'dedupe'], ['undoq:linked', 'quarantine'], ['undoq:moved', 'quarantine']]) {
  test(`killed at ${point}: undo can be run again`, (t) => {
    const home = fixture(t);
    const before = snapshot(home);
    const ids = selectAll(home, kind).map((i) => i.id).join(',');
    assert.equal(run(home, ['reclaim', '--select', ids, '--yes', '--hardlink']).status, 0);
    assert.equal(run(home, ['undo', '--yes'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: point }).signal, 'SIGKILL');
    run(home, ['undo', '--yes']);
    run(home, ['undo', '--yes']);
    assert.deepEqual(snapshot(home), before);
  });
}

test('a new file written by another program after a crash is not overwritten', (t) => {
  const home = fixture(t);
  const [item] = selectAll(home, 'dedupe');
  run(home, ['reclaim', '--select', item.id, '--yes', '--hardlink'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: 'dedupe:renamed' });
  const p = item.paths[0];
  fs.writeFileSync(`${p}.x`, 'fresh download');
  fs.renameSync(`${p}.x`, p);
  run(home, ['undo', '--yes']);
  assert.equal(fs.readFileSync(p, 'utf8'), 'fresh download');
});

test('a file held open by another program is left alone', async (t) => {
  const home = fixture(t);
  const p = path.join(home, lm);
  const child = spawn(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(p)},'r+');console.log('up');setInterval(()=>{},1e3)`]);
  t.after(() => child.kill());
  await new Promise((r) => child.stdout.once('data', r));
  const id = selectAll(home, 'dedupe').find((i) => i.paths[0] === p).id;
  const r = run(home, ['reclaim', '--select', id, '--yes', '--hardlink']);
  child.kill();
  assert.equal(r.status, 3);
  assert.match(r.stdout, /open in another program/);
});

test('files edited after the reclaim keep the edit when undone', (t) => {
  const home = fixture(t);
  const item = selectAll(home, 'dedupe').find((i) => i.method === 'clone');
  if (!item) return t.skip('needs a filesystem that clones');
  run(home, ['reclaim', '--select', item.id, '--yes']);
  const fd = fs.openSync(item.paths[0], 'r+'); fs.writeSync(fd, 'EDIT', 100); fs.closeSync(fd);
  const r = run(home, ['undo', '--yes']);
  assert.equal(r.status, 3);
  assert.equal(fs.readFileSync(item.paths[0]).subarray(100, 104).toString(), 'EDIT');
  assert.notEqual(fs.readFileSync(item.keep).subarray(100, 104).toString(), 'EDIT', 'the kept copy is unaffected');
});

test('undo of a quarantined file never overwrites something new', (t) => {
  const home = fixture(t);
  const item = selectAll(home, 'quarantine').find((i) => i.what === 'unreferenced blob');
  run(home, ['reclaim', '--select', item.id, '--yes']);
  fs.writeFileSync(item.paths[0], 'new');
  assert.equal(run(home, ['undo', '--yes']).status, 3);
  assert.equal(fs.readFileSync(item.paths[0], 'utf8'), 'new');
  fs.rmSync(item.paths[0]);
  assert.equal(run(home, ['undo', '--yes']).status, 0);
});

test('purge refuses the last copy of model weights and deletes the rest', (t) => {
  const home = fixture(t);
  const items = selectAll(home, 'quarantine');
  run(home, ['reclaim', '--select', items.map((i) => i.id).join(','), '--yes']);
  const id = JSON.parse(run(home, ['history', '--json']).stdout)[0].id;
  const r = run(home, ['purge', id, '--yes']);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /last copy/);
  assert.equal(run(home, ['undo', id, '--yes']).status, 0);
  assert.ok(fs.existsSync(items.find((i) => i.what === 'unreferenced blob').paths[0]));
});

test('nothing is chosen for you', (t) => {
  const home = fixture(t);
  const before = snapshot(home);
  assert.equal(run(home, ['reclaim', '--yes']).status, 2);
  assert.equal(run(home, ['reclaim']).status, 2);
  assert.equal(run(home, ['reclaim', '--select', 'ffffffff', '--yes']).status, 2);
  assert.equal(run(home, ['stop', '1']).status, 2);
  assert.deepEqual(snapshot(home), before);
});

test('a second writer is refused while one is running, and a dead lock is taken over', (t) => {
  const home = fixture(t);
  const [item] = selectAll(home, 'dedupe');
  fs.mkdirSync(path.join(home, '.dw'), { recursive: true });
  fs.writeFileSync(path.join(home, '.dw/lock'), String(process.pid));
  const r = run(home, ['reclaim', '--select', item.id, '--yes', '--hardlink']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /another deadweights run/);
  fs.writeFileSync(path.join(home, '.dw/lock'), '999999999');
  assert.equal(run(home, ['reclaim', '--select', item.id, '--yes', '--hardlink']).status, 0);
});

test('a damaged journal line is ignored, never acted on', (t) => {
  const home = fixture(t);
  const [item] = selectAll(home, 'dedupe');
  run(home, ['reclaim', '--select', item.id, '--yes', '--hardlink']);
  const dir = path.join(home, '.dw/transactions');
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const victim = path.join(home, 'precious'); fs.writeFileSync(victim, 'x');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(item.paths[0], victim));
  assert.match(run(home, ['undo', '--yes']).stdout, /Nothing to undo/);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'x');
});

test('an edit made after a crash and before recovery is kept', (t) => {
  const home = fixture(t);
  const item = selectAll(home, 'dedupe').find((i) => i.method === 'clone');
  if (!item) return t.skip('needs a filesystem that clones');
  run(home, ['reclaim', '--select', item.id, '--yes'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: 'dedupe:renamed' });
  const fd = fs.openSync(item.paths[0], 'r+'); fs.writeSync(fd, 'EDIT', 100); fs.closeSync(fd);
  run(home, ['undo', '--yes']);
  assert.equal(fs.readFileSync(item.paths[0]).subarray(100, 104).toString(), 'EDIT');
});

test('a hard-link undo killed midway keeps the restored copy when the kept file is edited', (t) => {
  const home = fixture(t);
  const item = selectAll(home, 'dedupe').find((i) => i.method === 'hardlink');
  if (!item) return t.skip('needs a filesystem that cannot clone');
  const original = fs.readFileSync(item.paths[0]);
  run(home, ['reclaim', '--select', item.id, '--yes', '--hardlink']);
  run(home, ['undo', '--yes'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: 'undo:renamed' });
  fs.appendFileSync(item.keep, 'EDIT');
  run(home, ['undo', '--yes']);
  assert.ok(fs.readFileSync(item.paths[0]).equals(original));
  assert.deepEqual(strays(snapshot(home)), []);
});

test('a hard-link undo killed midway keeps the restored copy on any filesystem', async (t) => {
  const home = fixture(t);
  useHome(home);
  const before = fs.readFileSync(path.join(home, lm));
  const report = await scan({ ...scanOptionsFor(), hardlink: true, processes: false });
  const item = reclaimItems(report).find((i) => i.kind === 'dedupe' && ['clone', 'hardlink'].includes(i.method));
  assert.ok(item, 'fixture has a clone or hard-link duplicate');
  item.method = 'hardlink';
  const a = await applyPlan([item], { recentMs: 0 });
  assert.equal(a.results[0].ok, true, a.results[0].why);
  const mod = new URL('../src/apply.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `const { undo } = await import(${JSON.stringify(mod)}); await undo(${JSON.stringify(a.id)});`], {
    env: { ...process.env, HOME: home, DEADWEIGHTS_HOME: path.join(home, '.dw'), DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: 'undo:renamed' },
  });
  assert.equal(child.signal, 'SIGKILL');
  fs.appendFileSync(item.keep.path, 'EDIT');
  await undo(a.id);
  assert.ok(fs.readFileSync(item.path).equals(before), 'the restored copy keeps its own bytes, not the edited keeper');
  assert.deepEqual(strays(snapshot(home)), []);
});

function scanOptionsFor() {
  return { minSize: 1000000, cache: false };
}

test('a file put in place while the new copy is verified is kept with nothing left behind', async (t) => {
  const home = fixture(t);
  useHome(home);
  const report = await scan({ ...scanOptionsFor(), hardlink: true, processes: false });
  const item = reclaimItems(report).find((i) => i.kind === 'dedupe' && ['clone', 'hardlink'].includes(i.method));
  assert.ok(item);
  let seen = 0;
  let replaced = false;
  const r = await applyPlan([item], {
    onBytes: (n) => {
      seen += n;
      if (replaced || seen <= item.size + 1000) return;
      replaced = true;
      fs.writeFileSync(`${item.path}.x`, 'NEW DOWNLOAD');
      fs.renameSync(`${item.path}.x`, item.path);
    },
  });
  assert.equal(r.results[0].ok, false);
  assert.equal(fs.readFileSync(item.path, 'utf8'), 'NEW DOWNLOAD');
  assert.deepEqual(strays(snapshot(home)), []);
  assert.equal(JSON.parse(run(home, ['history', '--json']).stdout).reduce((n, x) => n + x.replaced, 0), 0, 'nothing was replaced');
});

test('a file put in place while undo copies is kept and undo is not reported as done', async (t) => {
  const home = fixture(t);
  useHome(home);
  const report = await scan({ ...scanOptionsFor(), hardlink: true, processes: false });
  const item = reclaimItems(report).find((i) => i.kind === 'dedupe' && ['clone', 'hardlink'].includes(i.method));
  assert.ok(item);
  const a = await applyPlan([item], { recentMs: 0 });
  assert.equal(a.results[0].ok, true, a.results[0].why);
  let replaced = false;
  const u = await undo(a.id, {
    onBytes: () => {
      if (replaced) return;
      replaced = true;
      fs.writeFileSync(`${item.path}.x`, 'NEW UNDO FILE');
      fs.renameSync(`${item.path}.x`, item.path);
    },
  });
  assert.equal(u.results[0].ok, false);
  assert.equal(fs.readFileSync(item.path, 'utf8'), 'NEW UNDO FILE');
  assert.deepEqual(strays(snapshot(home)), []);
  const h = JSON.parse(run(home, ['history', '--json']).stdout)[0];
  assert.equal(h.undone, 0, 'undo did not finish');
});

test('undo works when the disk has a new device number after a restart', async (t) => {
  const home = fixture(t);
  run(home, ['reclaim', '--select', selectAll(home, 'quarantine')[0].id, '--yes']);
  const before = JSON.parse(run(home, ['history', '--json']).stdout)[0];
  assert.equal(before.quarantined, 1);
  useHome(home);
  const { Journal, load } = await import('../src/journal.js');
  const op = [...load(before.id).ops.values()][0];
  const j = Journal.reopen(before.id);
  j.write({ t: 'state', n: op.n, state: 'done', extra: { id: { ...op.id, dev: '999999' } } });
  j.close();
  assert.equal(run(home, ['undo', '--yes']).status, 0);
});

test('undo after an interrupted run does not reverse an older one', (t) => {
  const home = fixture(t);
  const items = selectAll(home, 'dedupe');
  run(home, ['reclaim', '--select', items[0].id, '--yes', '--hardlink']);
  run(home, ['reclaim', '--select', items[1].id, '--yes', '--hardlink'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: 'dedupe:cloned' });
  assert.match(run(home, ['undo', '--yes']).stdout, /tidied up/);
  assert.equal(JSON.parse(run(home, ['history', '--json']).stdout).reduce((n, x) => n + x.replaced, 0), 1);
});

test('a purge killed midway is never reported as undone', (t) => {
  const home = fixture(t);
  const item = selectAll(home, 'quarantine').find((i) => i.what.startsWith('Codex'));
  run(home, ['reclaim', '--select', item.id, '--yes']);
  const id = JSON.parse(run(home, ['history', '--json']).stdout)[0].id;
  assert.equal(run(home, ['purge', id, '--yes'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: 'purge:start' }).signal, 'SIGKILL');
  const r = run(home, ['undo', id, '--yes']);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /already deleted/);
});

test('an unfinished download that is really a whole model is not purged', (t) => {
  const home = fixture(t);
  const head = Buffer.from(JSON.stringify({ w: { dtype: 'U8', shape: [2000000], data_offsets: [0, 2000000] } }));
  const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(head.length));
  const p = path.join(home, '.cache/huggingface/hub/models--black-forest-labs--FLUX.1-dev/blobs/whole.incomplete');
  fs.writeFileSync(p, Buffer.concat([len, head, Buffer.alloc(2000000, 7)]));
  fs.utimesSync(p, 1.7e9, 1.7e9);
  const item = selectAll(home, 'quarantine').find((i) => i.paths[0] === p);
  run(home, ['reclaim', '--select', item.id, '--yes']);
  assert.match(run(home, ['purge', JSON.parse(run(home, ['history', '--json']).stdout)[0].id, '--yes']).stdout, /last copy/);
});

test('Ollama models named only in manifests-v2, through links and lists, count as installed', (t) => {
  const home = fixture(t);
  const root = path.join(home, '.ollama/models');
  const orphan = path.basename(JSON.parse(run(home, ['--json']).stdout).unreferenced[0].path);
  const put = (obj) => { const b = Buffer.from(JSON.stringify(obj)); const d = crypto.createHash('sha256').update(b).digest('hex'); fs.writeFileSync(path.join(root, 'blobs', `sha256-${d}`), b); return d; };
  const child = put({ schemaVersion: 2, mediaType: 'application/vnd.docker.distribution.manifest.v2+json', layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: orphan.replace('-', ':') }] });
  const list = put({ schemaVersion: 2, mediaType: 'application/vnd.ollama.manifest.list.v2+json', manifests: [{ digest: `sha256:${child}`, runner: 'mlx' }] });
  const dir = path.join(root, 'manifests-v2/ollama.com/library/newer');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(`../../../../blobs/sha256-${list}`, path.join(dir, 'latest'));
  let r = JSON.parse(run(home, ['--json']).stdout);
  assert.equal(r.unreferenced.length, 0);
  assert.ok(r.models.some((m) => m.name === 'newer:latest'));
  fs.rmSync(path.join(root, 'blobs', `sha256-${child}`));
  r = JSON.parse(run(home, ['--json']).stdout);
  assert.equal(r.unreferenced.length, 0, 'a broken list means doubt, not orphans');
  assert.equal(r.warnings.length, 1);
});

test('the npx cache of a running server is not offered', async (t) => {
  const home = fixture(t);
  const js = path.join(home, '.npm/_npx/123/node_modules/x/run.js');
  fs.writeFileSync(js, "console.log('up');setInterval(()=>{},1e3)");
  const old = (d) => { fs.utimesSync(d, 1.7e9, 1.7e9); if (d !== home) old(path.dirname(d)); };
  old(js);
  assert.ok(selectAll(home).some((i) => i.what?.startsWith('MCP via npx')));
  const child = spawn(process.execPath, [js]);
  t.after(() => child.kill());
  await new Promise((r) => child.stdout.once('data', r));
  assert.ok(!selectAll(home).some((i) => i.what?.startsWith('MCP via npx')));
});

test('an aria2 download in progress is one unfinished item, model file included', (t) => {
  const home = fixture(t);
  const base = path.join(home, 'models/big.gguf');
  for (const p of [base, `${base}.aria2`]) { fs.writeFileSync(p, Buffer.alloc(70000, 1)); fs.utimesSync(p, 1.7e9, 1.7e9); }
  const r = JSON.parse(run(home, ['--json']).stdout);
  assert.ok(r.partials.some((x) => x.paths.length === 1 && x.paths[0] === base));
});

test('quarantined data whose journal is lost is still reported', (t) => {
  const home = fixture(t);
  run(home, ['reclaim', '--select', selectAll(home, 'quarantine')[0].id, '--yes']);
  const dir = path.join(home, '.dw/transactions');
  fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'garbage\n');
  assert.match(run(home, []).stdout, /Quarantined data without a readable journal/);
});

test('Hugging Face shared blobs are counted, attributed, and unreferenced ones are reported', (t) => {
  const home = fixture(t);
  const hub = path.join(home, '.cache/huggingface/hub');
  const old = new Date(Date.now() - 60 * 86400000);
  const putShared = (buf) => {
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    const dir = path.join(hub, 'blobs', digest.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, digest);
    fs.writeFileSync(p, buf);
    fs.utimesSync(p, old, old);
    return { digest, p, hex: digest };
  };
  const weight = putShared(crypto.randomBytes(1500000));
  const orphan = putShared(crypto.randomBytes(120000));
  const repo = path.join(hub, 'models--org--shared');
  const alias = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.join(repo, 'blobs'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'snapshots/rev'), { recursive: true });
  fs.symlinkSync(`../../blobs/${weight.hex.slice(0, 2)}/${weight.hex}`, path.join(repo, 'blobs', alias));
  fs.symlinkSync(`../../blobs/${alias}`, path.join(repo, 'snapshots/rev/model.safetensors'));
  const r = JSON.parse(run(home, ['--json']).stdout);
  const m = r.models.find((x) => x.tool === 'Hugging Face' && x.name === 'org/shared');
  assert.ok(m, 'the model using the shared blob is listed');
  assert.equal(m.files, 1);
  assert.ok(m.allocated >= 1500000, 'shared weight size is counted');
  assert.ok(!r.unreferenced.some((u) => u.path === weight.p), 'a referenced shared blob is not listed as unreferenced');
  assert.ok(r.unreferenced.some((u) => u.path === orphan.p), 'an unreferenced shared blob is listed');
});

test('models in newer Mac model apps are listed', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  useHome(home);
  const put = (rel, buf = crypto.randomBytes(20000)) => { const p = path.join(home, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf); };
  put('.omlx/models/mlx-community/omlx-model/model.safetensors');
  put('.mtplx/models/mtplx-model/model.safetensors');
  put('.mlx-serve/models/mlx-served/model.safetensors');
  if (process.platform === 'darwin') {
    put('Library/Containers/ie.numen.personalgpt/Data/Library/Application Support/ie.numen.personalgpt/models/private.gguf');
    put('Library/Application Support/com.google.AIEdgeGallery/gemma.task');
  }
  const r = JSON.parse(run(home, ['--json']).stdout);
  for (const [tool, needle] of [['oMLX', 'mlx-community/omlx-model'], ['MTPLX', 'mtplx-model'], ['mlx-serve', 'models/mlx-served']]) {
    const m = r.models.find((x) => x.tool === tool);
    assert.ok(m, `${tool} model is listed`);
    assert.match(m.name, new RegExp(needle));
    assert.ok(m.allocated > 0);
  }
  if (process.platform === 'darwin') {
    assert.ok(r.models.some((m) => m.tool === 'Private LLM' && m.name.includes('private.gguf')));
    assert.ok(r.models.some((m) => m.tool === 'Google AI Edge Gallery' && m.name.includes('gemma.task')));
  }
});

test('ModelScope cache layouts and a custom cache folder are scanned', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  useHome(home);
  const bytes = crypto.randomBytes(1500000);
  const put = (p, buf) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf); return p; };
  const current = put(path.join(home, '.cache/modelscope/models/Qwen--Qwen3-0.6B/snapshots/master/model.safetensors'), bytes);
  put(path.join(home, '.cache/modelscope/models/Qwen--Qwen3-0.6B/snapshots/master/shard.safetensors.incomplete'), crypto.randomBytes(200000));
  put(path.join(home, '.cache/modelscope/hub/models/org/old___model/pytorch_model.bin'), crypto.randomBytes(300000));
  const compat = path.join(home, '.cache/modelscope/models/Qwen/Qwen3-0.6B');
  fs.mkdirSync(path.dirname(compat), { recursive: true });
  fs.symlinkSync('../Qwen--Qwen3-0.6B/snapshots/master', compat);
  const dup = put(path.join(home, '.omlx/models/copy/dup.gguf'), bytes);
  const r = JSON.parse(run(home, ['--json']).stdout);
  const ms = r.models.filter((m) => m.tool === 'ModelScope');
  const cur = ms.find((m) => m.name === 'Qwen/Qwen3-0.6B');
  assert.ok(cur, 'current snapshot layout is attributed to the model');
  assert.equal(cur.files, 1, 'compat symlink did not add a copy');
  assert.ok(cur.allocated >= 1500000);
  assert.ok(ms.some((m) => m.name === 'org/old.model'), 'older layout is listed');
  const part = r.partials.find((p) => p.tool === 'ModelScope');
  assert.ok(part, 'ModelScope partial is listed');
  assert.equal(r.partials.length, 1);
  const d = r.duplicates.find((x) => [x.keep.path, ...x.copies.map((c) => c.path)].includes(current));
  assert.ok(d, 'a ModelScope model that matches an oMLX model is found as a duplicate');
  assert.ok([d.keep.path, ...d.copies.map((c) => c.path)].includes(dup));
  const custom = put(path.join(home, 'custom-cache/models/org--custom/snapshots/main/w.gguf'), crypto.randomBytes(30000));
  const rc = JSON.parse(run(home, ['--json'], { MODELSCOPE_CACHE: path.join(home, 'custom-cache') }).stdout);
  assert.ok(rc.models.some((m) => m.tool === 'ModelScope' && m.name === 'org/custom'));
  assert.ok(!rc.models.some((m) => m.tool === 'ModelScope' && m.name === 'Qwen/Qwen3-0.6B'), 'setting the cache folder replaces the default');
  assert.ok(fs.existsSync(custom));
});

test('an unreadable Ollama manifest means nothing is called unreferenced', (t) => {
  const home = fixture(t);
  fs.writeFileSync(path.join(home, '.ollama/models/manifests/registry.ollama.ai/library/qwen3/14b'), '{');
  const r = JSON.parse(run(home, ['--json']).stdout);
  assert.equal(r.unreferenced.filter((u) => u.tool === 'Ollama').length, 0);
  assert.equal(r.warnings.length, 1);
});

test('a blob another app links to is not unreferenced', (t) => {
  const home = fixture(t);
  const blob = JSON.parse(run(home, ['--json']).stdout).unreferenced[0].path;
  fs.symlinkSync(blob, path.join(home, '.lmstudio/models/linked.gguf'));
  assert.equal(JSON.parse(run(home, ['--json']).stdout).unreferenced.length, 0);
});

test('file-open trace: scan opens only Cursor/Grok DBs read-only (never transcripts) and no output leaks contents', (t) => {
  if (process.platform !== 'linux' || spawnSync('strace', ['-V']).error) return t.skip('needs strace');
  const home = fixture(t);
  const bin = new URL('../bin/deadweights.js', import.meta.url).pathname;
  // Add a Cursor state.vscdb and Grok session.sqlite alongside transcripts so the trace covers DB reads too.
  const cDb = path.join(home, '.config/Cursor/User/globalStorage/state.vscdb');
  const gDb = path.join(home, '.grok/agent-host-daemon/sessions/c1/session.sqlite');
  fs.mkdirSync(path.dirname(cDb), { recursive: true });
  fs.mkdirSync(path.dirname(gDb), { recursive: true });
  const hasSqlite = !spawnSync('sqlite3', ['--version']).error;
  if (hasSqlite) {
    spawnSync('sqlite3', ['-batch', cDb], { input: "CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB); INSERT INTO cursorDiskKV VALUES ('bubbleId:c1:b1', 'CANARY-DB-TEXT');\n", encoding: 'utf8' });
    spawnSync('sqlite3', ['-batch', gDb], { input: "CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB); INSERT INTO cursorDiskKV VALUES ('agentKv:blob:k1', 'CANARY-DB-TEXT');\n", encoding: 'utf8' });
  }
  const traced = (args, allowDbReadOnly) => {
    const log = path.join(home, 'trace.log');
    const r = spawnSync('strace', ['-f', '-e', 'trace=open,openat,openat2', '-o', log, process.execPath, bin, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, DEADWEIGHTS_HOME: `${home}/.dw` } });
    assert.equal(r.status, 0, r.stderr);
    const lines = fs.readFileSync(log, 'utf8').split('\n').filter((l) => /\.claude|\.codex|Cursor|\.grok|_npx/.test(l) && !/O_DIRECTORY|ENOENT/.test(l));
    const openedPaths = [];
    for (const l of lines) {
      const m = l.match(/"([^"]+)"/);
      if (m) openedPaths.push({ path: m[1], line: l });
    }
    const disallowed = openedPaths.filter(({ path: p, line }) => {
      if (allowDbReadOnly && (p.endsWith('state.vscdb') || p.endsWith('state.vscdb.backup') || p.endsWith('session.sqlite'))) {
        return /O_WRONLY|O_RDWR|O_CREAT/.test(line);
      }
      return true;
    });
    assert.deepEqual(disallowed, [], `unexpected agent file opens during ${args.join(' ')}: ${JSON.stringify(disallowed)}`);
    return r;
  };
  const r = traced(['--json'], true);
  const dry = traced(['shrink', '--dry-run', '--json'], false);
  const ids = selectAll(home).map((i) => i.id).join(',');
  const reclaimed = traced(['reclaim', '--select', ids, '--yes', '--json', '--hardlink'], false);
  const all = r.stdout + dry.stdout + run(home, ['--all']).stdout + run(home, ['shrink', '--dry-run']).stdout + reclaimed.stdout
    + fs.readdirSync(path.join(home, '.dw/transactions')).map((f) => fs.readFileSync(path.join(home, '.dw/transactions', f), 'utf8')).join('');
  assert.ok(!all.includes('CANARY'));
  assert.ok(!all.includes('secret-project'), 'project names in transcript paths are not shown either');
});

test('Grok Build folders beside Cursor are scanned, and --share prints totals only', (t) => {
  const home = fixture(t);
  const g = path.join(home, '.grok');
  const put = (rel, text) => { const p = path.join(g, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  put('agent-host-daemon/sessions/s1/session.sqlite', 'x'.repeat(50000));
  put('agent-host-daemon/sessions/s1/meta.json', '{}');
  put('agent-host-daemon/projects/p1/notes.txt', 'y'.repeat(20000));
  put('agent-host-daemon/versions/v1/worker.js', 'z'.repeat(10000));
  put('agent-host-daemon/cursor_agent_stores/s1/index.sqlite', 'w'.repeat(4000));
  put('build-desktop/model-catalog.json', '{}');
  put('agent-host-daemon/daemon.log', 'l'.repeat(30000));
  put('agent-host-daemon/daemon.log.1', 'o'.repeat(25000));
  const r = JSON.parse(run(home, ['--json']).stdout);
  const grok = r.agents.filter((a) => a.tool === 'Grok Build');
  assert.ok(grok.some((a) => a.what === 'session databases' && a.allocated >= 50000 && a.blocked === 'your history'));
  assert.ok(grok.some((a) => a.what === 'project history' && a.allocated >= 20000));
  assert.ok(grok.some((a) => a.what === 'installed versions' && a.allocated >= 10000));
  assert.ok(grok.some((a) => a.what === 'daemon log' && a.allocated >= 30000));
  const grokTotal = grok.reduce((n, a) => n + a.allocated, 0);
  assert.ok(grokTotal > 100000);
  assert.ok(r.totals.agentAllocated >= grokTotal);

  const shareJson = JSON.parse(run(home, ['--share', '--json']).stdout);
  assert.deepEqual(Object.keys(shareJson).sort(), ['agents', 'models', 'topFinding', 'total']);
  assert.equal(shareJson.agents, r.totals.agentAllocated);
  assert.equal(shareJson.models, r.totals.allocated);
  assert.equal(shareJson.total, r.totals.agentAllocated + r.totals.allocated);
  const share = run(home, ['--share']).stdout;
  const sharePrefix = process.platform === 'darwin' ? /^AI on my Mac: .* · agents .* · models .*\n/ : /^AI on this machine: .* · agents .* · models .*\n/;
  assert.match(share, sharePrefix);
  assert.match(share, /npx (github:jishmisc28\/)?deadweights\n$/);
  assert.ok(!share.includes(home) && !share.includes('~/') && !share.includes('secret-project'));

  const text = run(home, ['--all']).stdout;
  assert.ok(text.indexOf('Coding agents') < text.indexOf('Installed models'), 'agents come before models');
  assert.ok(text.indexOf('coding-agent storage') < text.indexOf('models on disk'), 'totals put agents before models');
});

test('Grok Build is classified as an agent and a plain file used by a process blocks reclaim', async (t) => {
  const { classify, scanProcesses } = await import('../src/procs.js');
  const r = classify([{ pid: 424242, ppid: 1, uid: process.getuid(), rss: 1024, startedMs: Date.now() - 5000, startKey: 'x', args: '/Users/me/.grok/bin/grok daemon', comm: 'grok' }]);
  assert.equal(r.processes[0].label, 'Grok Build');
  assert.ok(r.running.has('grok'));
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const p = path.join(home, 'used-by-args.log');
  fs.writeFileSync(p, 'x');
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e3)', p], { stdio: 'ignore' });
  t.after(() => child.kill());
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(scanProcesses().uses(p), true, 'a command line naming the file directly counts as use');
  child.kill();
});

test('a Hugging Face shared blob under a symlinked blobs folder stays referenced and attributed', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  useHome(home);
  const old = new Date(Date.now() - 60 * 86400000);
  const external = path.join(home, 'external-blobs');
  const buf = Buffer.alloc(1500000, 7);
  const hex = crypto.createHash('sha256').update(buf).digest('hex');
  const realBlob = path.join(external, hex.slice(0, 2), hex);
  fs.mkdirSync(path.dirname(realBlob), { recursive: true });
  fs.writeFileSync(realBlob, buf);
  fs.utimesSync(realBlob, old, old);
  const hub = path.join(home, '.cache/huggingface/hub');
  fs.mkdirSync(hub, { recursive: true });
  fs.symlinkSync(external, path.join(hub, 'blobs'));
  const repo = path.join(hub, 'models--org--symlinked');
  const alias = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.join(repo, 'blobs'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'snapshots/rev'), { recursive: true });
  fs.symlinkSync(`../../blobs/${hex.slice(0, 2)}/${hex}`, path.join(repo, 'blobs', alias));
  fs.symlinkSync(`../../blobs/${alias}`, path.join(repo, 'snapshots/rev/model.safetensors'));
  const r = JSON.parse(run(home, ['--json']).stdout);
  const m = r.models.find((x) => x.tool === 'Hugging Face' && x.name === 'org/symlinked');
  assert.ok(m, 'the model using the symlinked shared blob is listed');
  assert.ok(m.allocated >= 1500000, 'the shared weight size is counted');
  assert.ok(!r.unreferenced.some((u) => u.path === realBlob || u.allocated >= 1500000), 'a referenced shared blob is not listed as unreferenced');
});

test('purge --json prints only parseable JSON', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  useHome(home);
  const cache = path.join(home, '.npm/_npx');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'pkg.txt'), 'x'.repeat(2000));
  const old = new Date(Date.now() - 40 * 86400000);
  fs.utimesSync(cache, old, old);
  fs.utimesSync(path.join(cache, 'pkg.txt'), old, old);
  const list = JSON.parse(run(home, ['reclaim', '--dry-run', '--json']).stdout);
  assert.ok(list.length >= 1, 'cache is offered for reclaim');
  const reclaim = JSON.parse(run(home, ['reclaim', '--select', list[0].id, '--json', '--yes']).stdout);
  const id = reclaim.id;
  const out = run(home, ['purge', id, '--yes', '--json']);
  assert.equal(out.status, 0, out.stderr);
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.id, id);
  assert.equal(parsed.results[0].ok, true);
});

test('recordings are listed as their own type marked cannot be recreated, never double-counted, and quarantined with undo', async (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  useHome(home);
  const recDir = path.join(home, '.gemini/antigravity/browser_recordings');
  const convDir = path.join(home, '.gemini/antigravity/conversations');
  fs.mkdirSync(recDir, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });
  const recFile = path.join(recDir, 'clip.webm');
  const convFile = path.join(convDir, 'chat.pb');
  fs.writeFileSync(recFile, Buffer.alloc(60000, 1));
  fs.writeFileSync(convFile, Buffer.alloc(40000, 2));
  const old = new Date(Date.now() - 20 * 86400000);
  fs.utimesSync(recFile, old, old); fs.utimesSync(recDir, old, old);
  fs.utimesSync(convFile, old, old); fs.utimesSync(convDir, old, old);

  const before = snapshot(home);
  const r = await scan({ processes: false, cache: false });
  // Simulate Antigravity closed via scanAgents directly
  const { scanAgents } = await import('../src/agents.js');
  const agents = scanAgents({ idleDays: 14, running: new Set(), uses: () => false });
  const media = agents.find((a) => a.kind === 'media');
  const hist = agents.find((a) => a.tool === 'Antigravity' && a.kind === 'history');
  assert.ok(media, 'browser_recordings is its own media entry');
  assert.equal(media.cannotRecreate, true);
  assert.match(media.what, /cannot be recreated/);
  assert.equal(media.blocked, null);
  assert.ok(hist && hist.logical < 50000, 'browser_recordings is not double-counted in history');

  // Reclaim and undo the media entry via applyPlan
  const items = reclaimItems({ ...r, agents });
  const mediaItem = items.find((i) => i.cannotRecreate);
  assert.ok(mediaItem && mediaItem.detail.includes('cannot be recreated'));
  const a = await applyPlan([mediaItem]);
  assert.equal(a.results[0].ok, true);
  assert.equal(fs.existsSync(recDir), false);
  const u = await undo(a.id);
  assert.equal(u.results[0].ok, true);
  assert.deepEqual(snapshot(home), before);
});

test('repeat scans report folder growth and save sizes only without private paths', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projDir = path.join(home, '.claude/projects/-Users-me-top-secret-client');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'a.jsonl'), Buffer.alloc(100000, 65));

  const r1 = JSON.parse(run(home, ['--json']).stdout);
  assert.equal(r1.growth, null, 'first scan has no prior baseline');

  // Verify scans.json stores sizes only, never private paths or project names
  const saved = fs.readFileSync(path.join(home, '.dw/scans.json'), 'utf8');
  assert.ok(!saved.includes('top-secret-client'), 'scans.json must not store project names');
  assert.ok(!saved.includes(home), 'scans.json must not store home paths');

  // Grow the folder by > 1 MB
  fs.writeFileSync(path.join(projDir, 'b.jsonl'), Buffer.alloc(2 * 1024 * 1024, 66));
  const r2 = JSON.parse(run(home, ['--json']).stdout);
  assert.ok(r2.growth, 'second scan reports growth');
  assert.ok(r2.growth.agentDelta >= 2 * 1000 * 1000);
  assert.ok(r2.growth.grew.some((g) => g.tool === 'Claude Code' && g.delta >= 2 * 1000 * 1000));
  const txt = run(home, []).stdout;
  assert.match(txt, /Changed since last scan|coding-agent storage/);
});
