import readline from 'node:readline';
import { style } from './report.js';
import { human } from './util.js';

/** Checkbox list. Nothing starts selected. Resolves to the chosen items, or null if cancelled. */
export function choose(items, title) {
  const s = style();
  const { stdin, stdout } = process;
  const picked = new Set();
  let at = 0;
  let drawn = 0;
  const draw = () => {
    const width = (stdout.columns || 80) - 1;
    const room = Math.max(3, Math.floor(((stdout.rows || 24) - 7) / 2));
    const first = Math.min(Math.max(0, at - room + 1), Math.max(0, items.length - room));
    const fit = (t) => (t.length > width ? `${t.slice(0, width - 1)}…` : t);
    const lines = [s.bold(fit(title)), ''];
    items.slice(first, first + room).forEach((it, i) => {
      const n = first + i;
      const main = fit(`${n === at ? '›' : ' '} ${picked.has(n) ? '[x]' : '[ ]'} ${human(it.frees).padStart(8)}  ${it.label}`);
      lines.push(n === at ? s.cyan(main) : main, s.dim(fit(`                 ${it.detail}`)));
    });
    if (items.length > room) lines.push(s.dim(`  ${at + 1} of ${items.length}`));
    lines.push('', fit(`  Selected: ${human([...picked].reduce((t, n) => t + items[n].frees, 0))}`), s.dim(fit('  ↑↓ move · space select · enter continue · q cancel')));
    if (drawn) { readline.moveCursor(stdout, 0, -drawn); readline.clearScreenDown(stdout); }
    stdout.write(`${lines.join('\n')}\n`);
    drawn = lines.length;
  };
  return new Promise((resolve) => {
    readline.emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    const finish = (v) => { stdin.off('keypress', onKey); stdin.setRawMode(false); stdin.pause(); resolve(v); };
    const onKey = (_c, k) => {
      if (k.name === 'q' || k.name === 'escape' || (k.ctrl && k.name === 'c')) return finish(null);
      if (k.name === 'return') return finish([...picked].sort((a, b) => a - b).map((n) => items[n]));
      if (k.name === 'up' || k.name === 'k') at = (at + items.length - 1) % items.length;
      if (k.name === 'down' || k.name === 'j') at = (at + 1) % items.length;
      if (k.name === 'space') { if (picked.has(at)) picked.delete(at); else picked.add(at); }
      draw();
    };
    stdin.on('keypress', onKey);
    draw();
  });
}

export function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.on('close', () => resolve(''));
    rl.question(question, (a) => { resolve(a.trim()); rl.close(); });
  });
}
