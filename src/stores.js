// Model stores. Each entry turns a directory layout into file records. To add
// one, append to STORES: { tool, roots(env), read(root, ctx) }.
import fs from 'node:fs';
import path from 'node:path';
import { allocBytes, home, isMac, isWin, lstat, readJson, stamp } from './util.js';

const WEIGHT = /\.(gguf|ggml|safetensors|ckpt|pt|pth|bin|onnx|npz|mlmodelc|task|tflite)$/i;
const PARTIAL = /(\.incomplete|\.part|\.partial|\.download|\.crdownload|-partial(-\d+)?)$/i;
const h = (...p) => path.join(home(), ...p);
const appSupport = (...p) => (
  isMac ? h('Library', 'Application Support', ...p)
    : isWin ? path.join(process.env.APPDATA || h('AppData', 'Roaming'), ...p)
      : path.join(process.env.XDG_DATA_HOME || h('.local', 'share'), ...p)
);
const uniq = (list) => [...new Set(list.filter(Boolean).map((p) => path.resolve(p.replace(/^~(?=\/|$)/, home()))))];

function entries(dir, ctx) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') ctx.unreadable.push(dir);
    return null;
  }
}

/** Depth-first walk that never follows directory symlinks. */
function* walk(dir, ctx, depth = 12) {
  for (const e of entries(dir, ctx) ?? []) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0) yield* walk(p, ctx, depth - 1); } else yield [p, e];
  }
}

function record(p, extra) {
  const st = lstat(p);
  if (!st?.isFile()) return null;
  return {
    path: p, ...stamp(st), alloc: allocBytes(st), nlink: Number(st.nlink), uid: Number(st.uid), gid: Number(st.gid),
    mode: Number(st.mode) & 0o7777, mtimeMs: Number(st.mtimeMs), weight: false, partial: false, referenced: true, models: [], digest: null, ...extra,
  };
}

/** Notes where a symlink points, so a blob another app links to is never called unreferenced. */
function noteLink(p, ctx) {
  try { const real = fs.realpathSync(p); ctx.linked.add(real); return real; } catch { return null; }
}

/** Every { digest, mediaType } in a manifest, at any depth, so a new layout cannot hide a reference. */
function* digests(node, list = false) {
  if (Array.isArray(node)) { for (const x of node) yield* digests(x, list); } else if (node && typeof node === 'object') {
    if (typeof node.digest === 'string') yield { digest: node.digest, mediaType: String(node.mediaType ?? ''), child: list || /manifest/.test(node.mediaType ?? '') };
    for (const [k, v] of Object.entries(node)) yield* digests(v, k === 'manifests');
  }
}

// Ollama keeps names in manifests/ and, in newer versions, in manifests-v2/, where an
// entry is a symlink to a manifest blob and a manifest may list further manifests.
// Any doubt sets intact = false, and then no blob is called unreferenced.
function readOllama(root, ctx) {
  const blobs = path.join(root, 'blobs');
  const refs = new Map(); // "sha256-<hex>" -> { models, weight }
  let intact = true;
  let trees = 0;
  const before = ctx.unreadable.length;
  const doubt = (p) => { intact = false; ctx.warnings.push(`An Ollama manifest could not be read, so no Ollama blob is reported as unreferenced: ${p}`); };
  const refer = (file, name, weight) => {
    const r = refs.get(file) ?? { models: [], weight: false };
    if (name && !r.models.includes(name)) r.models.push(name);
    r.weight ||= weight;
    refs.set(file, r);
  };
  const visit = (p, name, depth) => {
    const st = fs.statSync(p, { throwIfNoEntry: false });
    const m = st?.isFile() && st.size < 32e6 && depth < 5 ? readJson(p) : null;
    const found = m ? [...digests(m)] : [];
    if (!found.length) { doubt(p); return; }
    for (const l of found) {
      const file = l.digest.toLowerCase().replace(':', '-');
      refer(file, name, /\.(model|projector|adapter|tensor)$/.test(l.mediaType));
      if (l.child) visit(path.join(blobs, file), name, depth + 1);
    }
  };
  for (const tree of ['manifests', 'manifests-v2']) {
    const base = path.join(root, tree);
    if (fs.existsSync(base)) trees++;
    for (const [p, e] of walk(base, ctx)) {
      if (e.name.startsWith('.')) continue;
      const rel = path.relative(base, p).split(path.sep);
      const name = `${rel.slice(0, -1).join('/').replace(/^(registry\.ollama\.ai|ollama\.com)\/(library\/)?/, '')}:${rel.at(-1)}`;
      if (e.isSymbolicLink()) { const real = noteLink(p, ctx); if (!real) { doubt(p); continue; } refer(path.basename(real), name, false); }
      visit(p, name, 0);
    }
  }
  if (ctx.unreadable.length > before || !trees) intact = false;
  const files = [];
  for (const e of entries(blobs, ctx) ?? []) {
    const p = path.join(blobs, e.name);
    if (e.isSymbolicLink()) { noteLink(p, ctx); continue; }
    const m = /^sha256[-:]([0-9a-f]{64})(-partial(?:-\d+)?)?$/.exec(e.name);
    if (!m) continue;
    const ref = refs.get(`sha256-${m[1]}`);
    files.push(record(p, m[2]
      ? { partial: true, partialOf: `${blobs}/${m[1]}` }
      : { digest: m[1], weight: ref ? ref.weight : null, models: ref?.models ?? [], referenced: !!ref || !intact }));
  }
  return files;
}

function readHuggingFace(root, ctx) {
  const files = [];
  const beforeRoot = ctx.unreadable.length;
  const sharedUse = new Map(); // real path of a shared blob -> [{ label, name }]
  for (const repo of entries(root, ctx) ?? []) {
    const m = /^(models|datasets|spaces)--(.+)$/.exec(repo.name);
    if (!m || !repo.isDirectory()) continue;
    const dir = path.join(root, repo.name);
    const name = m[2].replaceAll('--', '/');
    const label = m[1] === 'models' ? name : `${name} (${m[1].slice(0, -1)})`;
    const names = new Map(); // blob path -> snapshot file name
    const before = ctx.unreadable.length;
    for (const [p, e] of walk(path.join(dir, 'snapshots'), ctx)) {
      if (e.isSymbolicLink()) {
        const real = noteLink(p, ctx);
        if (real) {
          names.set(real, e.name);
          const uses = sharedUse.get(real) ?? [];
          uses.push({ label, name: e.name });
          sharedUse.set(real, uses);
        }
      } else if (e.isFile()) files.push(record(p, { models: [label], weight: WEIGHT.test(e.name) }));
    }
    const intact = ctx.unreadable.length === before;
    const blobs = path.join(dir, 'blobs');
    let realBlobs = blobs;
    try { realBlobs = fs.realpathSync(blobs); } catch { /* absent */ }
    for (const e of entries(blobs, ctx) ?? []) {
      if (!e.isFile()) continue;
      const p = path.join(blobs, e.name);
      if (e.name.endsWith('.incomplete')) { files.push(record(p, { partial: true, partialOf: p, models: [label] })); continue; }
      const as = names.get(path.join(realBlobs, e.name));
      files.push(record(p, {
        digest: /^[0-9a-f]{64}$/.test(e.name) ? e.name : null, models: [label],
        weight: as ? WEIGHT.test(as) : null, referenced: !!as || !intact, as,
      }));
    }
  }
  // Newer huggingface_hub stores shared blobs in hub/blobs/<xx>/<hash>, with
  // each model's blobs/<alias> and snapshot names lining up through symlinks.
  const sharedRoot = path.join(root, 'blobs');
  let shared = null;
  let sharedIsLink = false;
  try {
    const lst = fs.lstatSync(sharedRoot);
    sharedIsLink = lst.isSymbolicLink();
    if (sharedIsLink || lst.isDirectory()) {
      const realShared = fs.realpathSync(sharedRoot);
      if (fs.statSync(realShared).isDirectory()) shared = [...walk(realShared, ctx)];
    }
  } catch (e) { if (e.code !== 'ENOENT') ctx.unreadable.push(sharedRoot); }
  if (shared) {
    const intact = ctx.unreadable.length === beforeRoot;
    for (const [p, e] of shared) {
      if (e.isSymbolicLink()) { noteLink(p, ctx); continue; }
      if (!e.isFile()) continue;
      const m = /^([0-9a-f]{64})(\.incomplete)?$/.exec(e.name);
      if (!m) continue;
      const uses = sharedUse.get(p) ?? [];
      const labels = [...new Set(uses.map((u) => u.label))];
      const asNames = uses.map((u) => u.name);
      const common = {
        digest: m[1], models: labels, weight: asNames.length ? asNames.some((n) => WEIGHT.test(n)) : null,
        // A symlinked shared folder is followed only after resolving it; if anything is uncertain,
        // its blobs are never called unreferenced.
        referenced: uses.length > 0 || !intact || sharedIsLink, as: asNames[0],
      };
      if (m[2]) files.push(record(p, { ...common, partial: true, partialOf: p }));
      else files.push(record(p, common));
    }
  }
  return files;
}

// ModelScope's current cache keeps files in models/<org>--<name>/snapshots/<rev>/,
// with an older layout in models/<org>/<name___>/ and hub/models for older SDKs.
// Path knowledge cross-checked against descoped/dedupd (MIT) and
// modelscope_hub; see NOTICE.md.
function readModelScope(root, ctx) {
  const files = [];
  for (const type of ['models', 'datasets']) {
    for (const base of [path.join(root, type), path.join(root, 'hub', type)]) {
      for (const repo of entries(base, ctx) ?? []) {
        if (!repo.isDirectory() || repo.name.startsWith('.')) continue;
        const dir = path.join(base, repo.name);
        const repos = repo.name.includes('--')
          ? [[repo.name.replaceAll('--', '/'), dir]]
          : (entries(dir, ctx) ?? []).filter((c) => c.isDirectory() && !c.name.startsWith('.'))
            .map((c) => [`${repo.name}/${c.name.replaceAll('___', '.')}`, path.join(dir, c.name)]);
        for (const [label, repoDir] of repos) {
          for (const [p, e] of walk(repoDir, ctx)) {
            if (e.isSymbolicLink()) { noteLink(p, ctx); continue; }
            if (!e.isFile()) continue;
            const partial = PARTIAL.test(e.name) || e.name.endsWith('.parallel_tmp');
            if (!partial && !WEIGHT.test(e.name)) continue;
            files.push(record(p, { models: [label], partial, partialOf: partial ? p : undefined, weight: !partial }));
          }
        }
      }
    }
  }
  return files;
}

function readPlain(root, ctx) {
  const files = [];
  const all = [...walk(root, ctx)];
  const names = new Set(all.map(([p]) => p));
  for (const [p, e] of all) {
    if (e.isSymbolicLink()) { noteLink(p, ctx); continue; }
    if (!e.isFile()) continue;
    // aria2 downloads under the final name; only its control file says the model is unfinished.
    const partial = PARTIAL.test(e.name) || names.has(`${p}.aria2`);
    if (!partial && !WEIGHT.test(e.name)) continue;
    const rel = path.relative(root, p).split(path.sep);
    const model = rel.length > 2 ? rel.slice(0, 2).join('/') : rel.join('/');
    files.push(record(p, { models: [model], partial, partialOf: partial ? p : undefined, weight: !partial }));
  }
  return files;
}

function hfHub() {
  const e = process.env;
  return uniq([e.HF_HUB_CACHE || e.HUGGINGFACE_HUB_CACHE
    || path.join(e.HF_HOME || path.join(e.XDG_CACHE_HOME || h('.cache'), 'huggingface'), 'hub')]);
}

function lmStudio() {
  let pointer = null;
  try { pointer = fs.readFileSync(h('.lmstudio-home-pointer'), 'utf8').trim(); } catch { /* default home */ }
  const bases = uniq([pointer, h('.lmstudio'), h('.cache', 'lm-studio')]);
  return uniq(bases.flatMap((b) => [path.join(b, 'models'), readJson(path.join(b, 'settings.json'))?.downloadsFolder]).filter((x) => typeof x === 'string'));
}

function comfy() {
  const bases = [process.env.COMFYUI_PATH, h('ComfyUI')];
  // The desktop app records its base folder here; reading it avoids probing ~/Documents, which macOS guards with a prompt.
  for (const f of [isMac ? h('Library', 'Application Support', 'ComfyUI', 'extra_models_config.yaml') : h('.config', 'ComfyUI', 'extra_models_config.yaml')]) {
    try { for (const m of fs.readFileSync(f, 'utf8').matchAll(/^\s*base_path:\s*["']?(.+?)["']?\s*$/gm)) bases.push(m[1]); } catch { /* not installed */ }
  }
  return uniq(bases.filter(Boolean).map((b) => path.join(b, 'models')));
}

export const STORES = [
  { tool: 'Ollama', read: readOllama, roots: () => (process.env.OLLAMA_MODELS ? uniq([process.env.OLLAMA_MODELS]) : uniq([h('.ollama', 'models'), ...(isMac ? [] : ['/usr/share/ollama/.ollama/models', '/var/lib/ollama/.ollama/models'])])) },
  { tool: 'Hugging Face', read: readHuggingFace, roots: hfHub },
  { tool: 'ModelScope', read: readModelScope, roots: () => uniq([process.env.MODELSCOPE_CACHE || process.env.MS_CACHE_HOME || h('.cache', 'modelscope')]) },
  { tool: 'LM Studio', read: readPlain, roots: lmStudio },
  { tool: 'oMLX', read: readPlain, roots: () => uniq([h('.omlx', 'models')]) },
  { tool: 'MTPLX', read: readPlain, roots: () => uniq([h('.mtplx', 'models')]) },
  { tool: 'mlx-serve', read: readPlain, roots: () => uniq([h('.mlx-serve')]) },
  ...(isMac ? [
    { tool: 'Private LLM', read: readPlain, roots: () => uniq([h('Library', 'Containers', 'ie.numen.personalgpt', 'Data', 'Library', 'Application Support', 'ie.numen.personalgpt', 'models')]) },
    { tool: 'Google AI Edge Gallery', read: readPlain, roots: () => uniq([appSupport('com.google.AIEdgeGallery')]) },
  ] : []),
  { tool: 'ComfyUI', read: readPlain, roots: comfy },
  { tool: 'llama.cpp', read: readPlain, roots: () => uniq([process.env.LLAMA_CACHE, isMac ? h('Library', 'Caches', 'llama.cpp') : h('.cache', 'llama.cpp')]) },
  { tool: 'GPT4All', read: readPlain, roots: () => uniq([appSupport('nomic.ai', 'GPT4All')]) },
  { tool: 'Jan', read: readPlain, roots: () => uniq([appSupport('Jan', 'data'), h('jan', 'models')]) },
  { tool: 'Whisper', read: readPlain, roots: () => uniq([h('.cache', 'whisper')]) },
  { tool: 'PyTorch Hub', read: readPlain, roots: () => uniq([path.join(process.env.TORCH_HOME || h('.cache', 'torch'), 'hub')]) },
  { tool: 'Local files', read: readPlain, roots: () => uniq([h('models'), h('.mlx'), h('mlx_models')]) },
];

export function readStores(extraPaths, ctx) {
  const files = new Map(); // dev:ino -> record; a second path to the same inode is not a second file
  const roots = [];
  const list = [...STORES, { tool: 'Local files', read: readPlain, roots: () => uniq(extraPaths) }];
  const seen = new Set();
  for (const s of list) {
    for (const root of s.roots()) {
      let real;
      try { real = fs.realpathSync(root); if (!fs.statSync(real).isDirectory()) continue; } catch { continue; }
      if (seen.has(real)) continue;
      seen.add(real);
      roots.push({ tool: s.tool, path: root });
      for (const f of s.read(real, ctx)) {
        if (!f) continue;
        f.tool = s.tool;
        const id = `${f.dev}:${f.ino}`;
        const prev = files.get(id);
        if (prev) { if (prev.path !== f.path) prev.otherNames = (prev.otherNames ?? 0) + 1; prev.referenced ||= f.referenced; } else files.set(id, f);
      }
    }
  }
  for (const f of files.values()) if (ctx.linked.has(f.path)) f.referenced = true;
  return { files: [...files.values()], roots };
}
