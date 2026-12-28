// Tracks folder size growth between scans. Stores only sizes, tool names,
// folder labels, opaque ids and timestamps — never file paths or contents.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, stateDir } from './util.js';

const GROWTH_MIN = 1024 * 1024; // 1 MB threshold for "grew" list in reports

export function recordGrowth(report, { enabled = true, now = Date.now(), minDelta = GROWTH_MIN } = {}) {
  if (!enabled) return null;
  const file = path.join(stateDir(), 'scans.json');
  const prev = readJson(file);
  let growth = null;
  if (prev?.v === 1 && typeof prev.at === 'number' && prev.entries && typeof prev.entries === 'object') {
    const grew = [];
    for (const a of report.agents) {
      const before = Number(prev.entries[a.id]?.allocated ?? 0);
      const delta = a.allocated - before;
      if (delta >= minDelta) {
        grew.push({ id: a.id, tool: a.tool, what: a.what, before, after: a.allocated, delta });
      }
    }
    grew.sort((x, y) => y.delta - x.delta);
    growth = {
      sinceMs: prev.at,
      agentDelta: report.totals.agentAllocated - Number(prev.agentAllocated ?? 0),
      modelDelta: report.totals.allocated - Number(prev.modelAllocated ?? 0),
      grew,
    };
  }
  const snap = {
    v: 1,
    at: now,
    agentAllocated: report.totals.agentAllocated,
    modelAllocated: report.totals.allocated,
    entries: Object.fromEntries(report.agents.map((a) => [a.id, { tool: a.tool, what: a.what, allocated: a.allocated }])),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(snap), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* growth tracking is optional */ }
  return growth;
}
