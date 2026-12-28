import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const BIN = fileURLToPath(new URL('../bin/deadweights.js', import.meta.url));
/** Point DW_TEST_DIR at a btrfs, XFS or APFS folder to exercise clones; elsewhere hard links are exercised. */
export const BASE = process.env.DW_TEST_DIR || os.tmpdir();
export const tempHome = () => fs.realpathSync(fs.mkdtempSync(path.join(BASE, 'dw-test-')));

export function useHome(home) {
  for (const k of ['OLLAMA_MODELS', 'HF_HOME', 'HF_HUB_CACHE', 'HUGGINGFACE_HUB_CACHE', 'MODELSCOPE_CACHE', 'MS_CACHE_HOME', 'TORCH_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'LLAMA_CACHE', 'COMFYUI_PATH', 'npm_config_cache']) delete process.env[k];
  process.env.HOME = home;
  process.env.DEADWEIGHTS_HOME = path.join(home, '.dw');
}
export const run = (home, args, env = {}) => spawnSync(process.execPath, [BIN, ...args], {
  encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, DEADWEIGHTS_HOME: path.join(home, '.dw'), ...env },
});

/** Everything about a tree that a user could notice: names, types, contents, modes, owners, times, links. */
export function snapshot(root) {
  const out = {};
  const inodes = new Map();
  const visit = (p) => {
    const rel = path.relative(root, p);
    if (rel === '.dw') return;
    const st = fs.lstatSync(p, { bigint: true });
    const base = { mode: Number(st.mode), uid: Number(st.uid), gid: Number(st.gid) };
    if (st.isSymbolicLink()) out[rel] = { ...base, link: fs.readlinkSync(p) };
    else if (st.isDirectory()) { out[rel] = { ...base, dir: true }; for (const n of fs.readdirSync(p).sort()) visit(path.join(p, n)); } else {
      const k = `${st.dev}:${st.ino}`;
      if (!inodes.has(k)) inodes.set(k, rel);
      out[rel] = { ...base, mtimeNs: String(st.mtimeNs), size: Number(st.size), sha: crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'), sameInodeAs: inodes.get(k) };
    }
  };
  visit(root);
  return out;
}
export const contents = (snap) => Object.fromEntries(Object.entries(snap).filter(([, v]) => v.sha).map(([k, v]) => [k, v.sha]));
export const strays = (snap) => Object.keys(snap).filter((k) => k.includes('.deadweights-'));
export const selectAll = (home, kind) => JSON.parse(run(home, ['reclaim', '--dry-run', '--json', '--hardlink']).stdout).filter((i) => !kind || i.kind === kind);
