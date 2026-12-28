import test from 'node:test';
import assert from 'node:assert/strict';
import { clean, human, parseSize } from '../src/util.js';
import { classify, parsePs } from '../src/procs.js';

const now = Date.parse('2026-01-02T00:00:00Z');
const p = (pid, ppid, args, x = {}) => ({ pid, ppid, uid: 501, rss: 1, startedMs: now - 3600000, startKey: 'k', managed: false, args, comm: args.split(' ')[0], ...x });
const go = (list) => classify(list, { me: 501, self: 99999, now });
const abandoned = (list) => go(list).processes.filter((x) => x.abandoned).map((x) => x.pid);

test('sizes', () => {
  assert.equal(human(0), '0 B'); assert.equal(human(999999), '1.0 MB'); assert.equal(human(48e9), '48.0 GB'); assert.equal(human(123.4e9), '123 GB');
  assert.equal(parseSize('1.5GB'), 1.5e9); assert.equal(parseSize('10'), 10); assert.throws(() => parseSize('big'));
});
test('terminal escapes in file names are neutralised', () => assert.ok(!/\x1b/.test(clean('a\x1b[2Jb'))));
test('an MCP server is abandoned only when detached, unmanaged, ours and not new', () => {
  const s = 'node /x/@modelcontextprotocol/server-github/index.js';
  assert.deepEqual(abandoned([p(10, 1, s)]), [10]);
  assert.deepEqual(abandoned([p(5, 1, '/usr/local/bin/claude'), p(10, 5, s)]), []);
  assert.deepEqual(abandoned([p(5, 1, '/usr/local/bin/claude'), p(6, 5, '/bin/sh -c x'), p(10, 6, s)]), []);
  assert.deepEqual(abandoned([p(10, 1, s, { managed: true })]), []);
  assert.deepEqual(abandoned([p(10, 1, s, { uid: 0 })]), []);
  assert.deepEqual(abandoned([p(10, 1, s, { startedMs: now - 1000 })]), []);
  assert.deepEqual(abandoned([p(3, 1, 'tmux'), p(10, 3, s)]), []);
});
test('an agent whose options mention MCP is an agent; a shell that mentions one is neither', () => {
  assert.equal(go([p(10, 1, '/opt/claude --mcp-config /tmp/mcp-server.json')]).processes[0].role, 'agent');
  assert.equal(go([p(10, 1, '/bin/bash -c grep mcp-server x')]).processes.length, 0);
});
test('interpreter options do not hide an agent', () => {
  assert.equal(go([p(10, 1, 'node --no-warnings /x/@anthropic-ai/claude-code/cli.js')]).processes[0].label, 'Claude');
});
test('command lines never leave the classifier', () => {
  assert.ok(!JSON.stringify(go([p(10, 1, 'npx mcp-server-x --api-key sk-live-123')]).processes).includes('sk-live'));
});
test('macOS ps output parses', () => {
  const [a] = parsePs('  501     1   501  20480 Thu Jan  1 09:05:03 2026 /Applications/LM Studio.app/Contents/MacOS/LM Studio\n');
  assert.equal(a.pid, 501); assert.equal(a.rss, 20480 * 1024); assert.match(a.args, /LM Studio$/);
});
test('mentioning a model folder does not make a process a model runtime', () => {
  assert.equal(go([p(10, 1, 'python3 backup.py /home/me/.lmstudio/models')]).processes.length, 0);
  assert.equal(go([p(10, 1, '/home/me/.lmstudio/bin/llmster')]).processes[0].label, 'LM Studio');
});
test('Linux binaries and Grok agent-host-daemon are classified as running agents', () => {
  assert.equal(go([p(10, 1, '/Users/me/.grok/agent-host-daemon/versions/1.0/agent-host-daemon')]).running.has('grok'), true);
  assert.equal(go([p(11, 1, '/usr/bin/antigravity --headless')]).running.has('antigravity'), true);
  assert.equal(go([p(12, 1, '/opt/trae/trae')]).running.has('trae'), true);
  assert.equal(go([p(13, 1, '/opt/kiro/kiro')]).running.has('kiro'), true);
});
