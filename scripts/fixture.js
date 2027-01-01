#!/usr/bin/env node
// Builds a fake home folder full of realistic AI storage. Every byte is random
// data made here; no real model, transcript or key is involved.
//   node scripts/fixture.js <empty-folder> [--scale 1]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const CANARY = 'CANARY-SECRET-sk-do-not-read-7f3a';
const DAY = 86400000;

export function buildFixture(home, { scale = 1, mac = process.platform === 'darwin' } = {}) {
  if (fs.existsSync(home) && fs.readdirSync(home).length) throw new Error(`${home} is not empty`);
  const MB = 1000 * 1000;
  const old = (p, days = 60) => { const t = new Date(Date.now() - days * DAY); fs.utimesSync(p, t, t); };
  const put = (rel, data, days) => { const p = path.join(home, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); old(p, days); return p; };
  const blob = (mb, magic = 'GGUF') => { const b = crypto.randomBytes(Math.round(mb * scale * MB)); b.write(magic); return b; };
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

  const qwen = blob(48), llama = blob(30), mlx = blob(22, 'safe'), orphan = blob(14), sdxl = blob(26, 'safe');
  const nearly = Buffer.from(llama); nearly[Math.floor(nearly.length * 0.3)] ^= 1; // same size, same samples, one bit apart

  const ollama = '.ollama/models';
  const install = (name, tag, model) => {
    const cfg = Buffer.from(JSON.stringify({ model_format: 'gguf', name, tag }));
    for (const b of [model, cfg]) put(`${ollama}/blobs/sha256-${sha(b)}`, b, 90);
    put(`${ollama}/manifests/registry.ollama.ai/library/${name}/${tag}`, JSON.stringify({ schemaVersion: 2, config: { mediaType: 'application/vnd.docker.container.image.v1+json', digest: `sha256:${sha(cfg)}`, size: cfg.length }, layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${sha(model)}`, size: model.length }] }));
  };
  install('qwen3', '14b', qwen); install('qwen3', '14b-32k', qwen); install('llama3.2', 'latest', llama);
  put(`${ollama}/blobs/sha256-${sha(orphan)}`, orphan, 120);
  put(`${ollama}/blobs/sha256-${'ab'.repeat(32)}-partial`, blob(12), 45);
  put(`${ollama}/blobs/sha256-${'ab'.repeat(32)}-partial-0`, '{"N":0}', 45);

  const hf = (repo, file, data) => {
    const dir = path.join(home, '.cache/huggingface/hub', `models--${repo.replaceAll('/', '--')}`);
    put(path.relative(home, path.join(dir, 'blobs', sha(data))), data, 70);
    fs.mkdirSync(path.join(dir, 'snapshots/0a1b'), { recursive: true });
    const link = path.join(dir, 'snapshots/0a1b', file);
    try { fs.symlinkSync(`../../blobs/${sha(data)}`, link); }
    catch (e) { if (process.platform === 'win32' && e?.code === 'EPERM') fs.copyFileSync(path.join(dir, 'blobs', sha(data)), link); else throw e; }
  };
  hf('Qwen/Qwen3-14B-GGUF', 'Qwen3-14B-Q4_K_M.gguf', qwen);
  hf('mlx-community/Llama-3.2-3B-4bit', 'model.safetensors', mlx);
  put('.cache/huggingface/hub/models--black-forest-labs--FLUX.1-dev/blobs/9f9f9f.incomplete', blob(18, 'safe'), 30);

  put('.lmstudio/models/lmstudio-community/Qwen3-14B-GGUF/Qwen3-14B-Q4_K_M.gguf', qwen, 20);
  put('.lmstudio/models/bartowski/Llama-3.2-3B-GGUF/Llama-3.2-3B-Q4_K_M.gguf', nearly, 20);
  put('ComfyUI/models/checkpoints/sd_xl_base_1.0.safetensors', sdxl, 50);
  put('models/old-copies/sd_xl_base_1.0 (1).safetensors', sdxl, 50);

  const secret = (kb) => Buffer.from(`${CANARY} ${'x'.repeat(kb * 1000 * scale)}`);
  put('.claude/projects/-Users-me-secret-project/a.jsonl', secret(9000), 40);
  put('.claude/file-history/x/1', secret(2500), 40);
  put('.claude/debug/old.txt', secret(6000), 40);
  put('.claude/.credentials.json', CANARY, 40);
  put('.codex/sessions/2026/01/rollout.jsonl', secret(5000), 30);
  put('.codex/auth.json', CANARY, 40);
  put('.codex/log/codex.log', secret(3000), 30);
  const cursor = mac ? 'Library/Application Support/Cursor' : '.config/Cursor';
  put(`${cursor}/CachedData/abc/bundle.js`, secret(11000), 35);
  put(`${cursor}/User/globalStorage/state.vscdb`, secret(8000), 3);
  put('.npm/_npx/123/node_modules/x/index.js', secret(4000), 60);
  const settle = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) settle(path.join(d, e.name)); old(d); };
  settle(home);
  return { home, sizes: { qwen: qwen.length, sdxl: sdxl.length, llama: llama.length }, duplicateBytes: qwen.length * 2 + sdxl.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: node scripts/fixture.js <empty-folder> [--scale 1]'); process.exit(2); }
  const i = process.argv.indexOf('--scale');
  const r = buildFixture(path.resolve(dir), { scale: i > 0 ? Number(process.argv[i + 1]) : 1 });
  console.log(`Fixture ready. Try it:\n  HOME="${r.home}" DEADWEIGHTS_HOME="${r.home}/.dw" node bin/deadweights.js`);
}
