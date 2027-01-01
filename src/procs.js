// Processes that belong to local AI work. Command lines are read to classify a
// process and then dropped: they can hold API keys, so they never leave here.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMac, isWin, uid } from './util.js';

const RUNTIMES = [
  ['Ollama', /(^|\/)ollama( |$)|Ollama\.app\//], ['LM Studio', /LM Studio\.app\/|^\S*\/\.lmstudio\/|(^|\/)(lms|llmster|lm-studio)( |$)/i],
  ['llama.cpp', /(^|\/)llama-(server|cli)( |$)/], ['MLX', /mlx_lm(\.|_| |$)/], ['vLLM', /(^|\/| )vllm( |$)|vllm\.entrypoints/],
  ['ComfyUI', /ComfyUI\/main\.py|ComfyUI\.app\//], ['Jan', /Jan\.app\//],
];
const AGENTS = [
  ['claude', /(^|\/)claude( |$)|@anthropic-ai\/claude-code|\/claude\/versions\//], ['claude', /Claude\.app\//], ['codex', /(^|\/)codex( |$)|@openai\/codex|Codex\.app\//],
  ['gemini', /(^|\/)gemini( |$)|@google\/gemini-cli/], ['cursor', /Cursor\.app\/|(^|\/)cursor(-agent)?( |$)|\/cursor\/cursor|Cursor-[^/\s]*\.AppImage/i], ['windsurf', /Windsurf\.app\/|(^|\/)windsurf( |$)/],
  ['code', /Visual Studio Code\.app\/|(^|\/)code( |$)|\/share\/code\//], ['opencode', /(^|\/)opencode( |$)/], ['trae', /Trae\.app\/|(^|\/)trae( |$)/], ['kiro', /Kiro\.app\/|(^|\/)kiro( |$)/],
  ['antigravity', /Antigravity\.app\/|(^|\/)antigravity( |$)/], ['aider', /(^|\/)aider( |$)/], ['goose', /(^|\/)goosed?( |$)/], ['grok', /(^|\/)grok( |$)|Grok(?: Build)?\.app\/|\/\.grok\/agent-host-daemon\//],
];
const HELPER = /@modelcontextprotocol\/|(^|[\s/@_-])mcp([-_./\s]|$)|mcp-server|server-mcp/i;
const LABELS = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini CLI', cursor: 'Cursor', windsurf: 'Windsurf', code: 'VS Code', opencode: 'opencode', trae: 'Trae', kiro: 'Kiro', antigravity: 'Antigravity', aider: 'Aider', goose: 'Goose', grok: 'Grok Build' };

function listLinux() {
  const out = [];
  const hz = 100;
  let boot = 0;
  try { boot = Number(/^btime (\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'))[1]); } catch { return null; }
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const status = fs.readFileSync(`/proc/${d}/status`, 'utf8');
      const cg = fs.readFileSync(`/proc/${d}/cgroup`, 'utf8');
      out.push({
        pid: Number(d), ppid: Number(f[1]), uid: Number(/^Uid:\s+(\d+)/m.exec(status)[1]), rss: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024,
        startedMs: (boot + Number(f[19]) / hz) * 1000, startKey: f[19], managed: /\.service\/?$/m.test(cg) && !/user@\d+\.service\/?$/m.test(cg),
        args: fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').replaceAll('\0', ' ').trim(), comm: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')),
      });
    } catch { /* exited, or not ours to read */ }
  }
  return out;
}

function listMac() {
  const r = spawnSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,uid=,rss=,lstart=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
  if (r.status !== 0) return null;
  const managed = new Set((spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8' }).stdout ?? '').split('\n').map((l) => Number(l.split('\t')[0])).filter(Boolean));
  return parsePs(r.stdout, managed);
}

export function parsePs(text, managed = new Set()) {
  const out = [];
  for (const l of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/.exec(l);
    if (m) out.push({ pid: +m[1], ppid: +m[2], uid: +m[3], rss: m[4] * 1024, startedMs: Date.parse(m[5]), startKey: m[5], managed: managed.has(+m[1]), args: m[6], comm: path.basename(m[6].split(' ')[0]) });
  }
  return out;
}

function listeningPorts() {
  const byPid = new Map();
  const add = (pid, port) => { const s = byPid.get(pid) ?? new Set(); s.add(port); byPid.set(pid, s); };
  if (isMac) {
    let pid = 0;
    for (const l of (spawnSync('/usr/sbin/lsof', ['-nP', '-w', '-iTCP', '-sTCP:LISTEN', '-F', 'pn'], { encoding: 'utf8', timeout: 20000 }).stdout ?? '').split('\n')) {
      if (l[0] === 'p') pid = Number(l.slice(1)); else if (l[0] === 'n') add(pid, Number(l.split(':').at(-1)));
    }
    return byPid;
  }
  const inodes = new Map();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const l of fs.readFileSync(f, 'utf8').split('\n').slice(1)) {
        const c = l.trim().split(/\s+/);
        if (c[3] === '0A') inodes.set(c[9], parseInt(c[1].split(':').at(-1), 16));
      }
    } catch { /* no ipv6 */ }
  }
  byPid.lookup = (pid) => {
    try {
      for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
        try { const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`)); if (m && inodes.has(m[1])) add(pid, inodes.get(m[1])); } catch { /* closed */ }
      }
    } catch { /* other user */ }
  };
  return byPid;
}

const INTERPRETER = /(^|\/)(node|npm|npx|bun|bunx|deno|python[\d.]*|uv|uvx|docker|ruby|java)( |$)/i;
const SHELL = /^-?(\S*\/)?(ba|z|da|fi|k)?sh( |$)/;
/** The program part of a command line. Options come later and may mention anything ("claude --mcp-config x"). */
const headOf = (args) => (INTERPRETER.test(args.split(' ')[0]) ? args.replace(/^(\S+)((?: -(?!m )\S*)*)/, '$1') : args).split(/ --?(?!m )/)[0];
const agentOf = (args) => (SHELL.test(args) ? undefined : AGENTS.find(([, re]) => re.test(headOf(args)))?.[0]);
const isHelper = (args) => !SHELL.test(args) && !agentOf(args) && HELPER.test(INTERPRETER.test(headOf(args)) ? args : headOf(args));

/** Pure classification, so it can be tested without real processes. */
export function classify(procs, { me = uid(), self = process.pid, now = Date.now() } = {}) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const running = new Set();
  const found = [];
  for (const p of procs) {
    if (p.pid === self || !p.args) continue;
    const helper = isHelper(p.args);
    const agent = helper ? null : agentOf(p.args);
    if (agent) running.add(agent);
    const runtime = helper || agent ? null : (SHELL.test(p.args) ? undefined : RUNTIMES.find(([, re]) => re.test(p.args)))?.[0];
    if (!helper && !agent && !runtime) continue;
    let host = null;
    let cur = byPid.get(p.ppid);
    const seen = new Set([p.pid]);
    while (cur && cur.pid > 1 && !seen.has(cur.pid)) {
      seen.add(cur.pid);
      host ??= agentOf(cur.args) ?? null;
      cur = byPid.get(cur.ppid);
    }
    const parent = byPid.get(p.ppid);
    const detached = p.ppid <= 1 || !parent || /^(systemd|init)$/.test(parent.comm);
    found.push({
      pid: p.pid, ppid: p.ppid, role: helper ? 'helper' : agent ? 'agent' : 'runtime',
      label: helper ? 'MCP server' : agent ? LABELS[agent] : runtime, program: path.basename(p.comm), rss: p.rss,
      startedMs: p.startedMs, startKey: p.startKey, mine: p.uid === me, startedBy: host ? LABELS[host] : null, ports: [],
      abandoned: helper && !host && detached && !p.managed && p.uid === me && now - p.startedMs > 600000,
    });
  }
  return { processes: found.sort((a, b) => b.rss - a.rss), running };
}

export function scanProcesses() {
  if (isWin) return { processes: [], running: new Set(), available: false, uses: () => false };
  const procs = isMac ? listMac() : listLinux();
  if (!procs) return { processes: [], running: new Set(), available: false, uses: () => false };
  const r = classify(procs);
  const ports = listeningPorts();
  for (const p of r.processes) { ports.lookup?.(p.pid); p.ports = [...(ports.get(p.pid) ?? [])].sort((a, b) => a - b); }
  return {
    ...r, available: true,
    uses: (target) => procs.some((p) => {
      if (p.pid === process.pid || !p.args) return false;
      if (p.args.includes(target + path.sep)) return true;
      const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[\\s"'=])${escaped}(?:$|[\\s"',;])`).test(p.args);
    }),
  };
}
