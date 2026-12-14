// Task history: a durable, per-task record of what was asked and what happened (steps, agents, file changes,
// results, errors). One JSONL file per task under <Data>/tasks/: line 1 is the start record, then one line per
// event, and a finish record last. Secrets are redacted and long strings cut before anything is written.
import fs from 'node:fs/promises';
import path from 'node:path';
import { dataPaths } from './datadir.mjs';
import { redact, redactKeys } from './diagnostics.mjs';
import { environmentSecrets, redactValue } from '@kenkaiiii/gg-ai';

const DIR = path.join(dataPaths().dir, 'tasks');
const KEEP = 200, MAX_STR = 2000, MAX_INSTRUCTION = 1000;
const TYPES = new Set(['step', 'agent', 'file', 'error', 'result']);
const STATUSES = new Set(['done', 'failed', 'stopped']);
const file = (id) => path.join(DIR, `${id}.jsonl`);

const known = new Set();
const chains = new Map(); // taskId -> promise: appends for one task run in order
let startChain = Promise.resolve(); // prune + create, one at a time
let lastTs = 0, current = null;

const scrub = (s, max) => {
  let t = String(s).replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '<key>').replace(/\bsk-[A-Za-z0-9_-]{20,}/g, '<key>').replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <token>');
  t = redact(redactKeys(t));
  try { t = redactValue(t, { secrets: environmentSecrets(process.env) }); } catch { /* the pattern redaction above stands */ }
  return t.length > max ? t.slice(0, max) : t;
};
function clean(v, depth = 0) {
  if (typeof v === 'string') return scrub(v, MAX_STR);
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (depth > 8) return '<deep>';
  if (Array.isArray(v)) return v.map((x) => clean(x, depth + 1));
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x, depth + 1)]));
  return scrub(v, MAX_STR);
}

function enqueue(id, line) {
  const p = (chains.get(id) || Promise.resolve()).then(() => fs.appendFile(file(id), JSON.stringify(line) + '\n', { mode: 0o600 })).catch(() => {});
  chains.set(id, p);
  return p;
}

async function prune() {
  const names = (await fs.readdir(DIR)).filter((n) => n.endsWith('.jsonl')).sort();
  for (const n of names.slice(0, Math.max(0, names.length - (KEEP - 1)))) {
    await fs.rm(path.join(DIR, n), { force: true });
    known.delete(n.slice(0, -6)); chains.delete(n.slice(0, -6));
  }
}

/** The status a finished turn is recorded with. A stall aborts the turn's controller, so `stalled` is checked before `aborted`. */
export const taskStatus = ({ aborted, stalled, lastFailed } = {}) => (stalled ? 'failed' : aborted ? 'stopped' : lastFailed ? 'failed' : 'done');

export function startTask({ instruction, workspaceId = 'everyday', source = 'chat' } = {}) {
  lastTs = Math.max(Date.now(), lastTs + 1);
  const id = `t-${lastTs.toString(36).padStart(9, '0')}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
  known.add(id);
  const rec = { k: 'start', id, at: lastTs, instruction: scrub(instruction ?? '', MAX_INSTRUCTION), workspaceId: String(workspaceId), source: String(source) };
  const p = startChain.then(async () => {
    await fs.mkdir(DIR, { recursive: true, mode: 0o700 });
    await prune();
    await fs.appendFile(file(id), JSON.stringify(rec) + '\n', { mode: 0o600 });
  }).catch(() => {});
  startChain = p;
  chains.set(id, p);
  return id;
}

async function assertKnown(id) {
  if (known.has(id)) return;
  if (typeof id === 'string' && /^t-[0-9a-z-]+$/.test(id)) {
    try { await fs.access(file(id)); known.add(id); return; } catch { /* fall through */ }
  }
  throw new Error(`taskhistory: unknown task "${id}"`);
}

export async function logEvent(taskId, { type, data } = {}) {
  if (!TYPES.has(type)) throw new Error(`taskhistory: bad event type "${type}" (expected ${[...TYPES].join(', ')})`);
  await assertKnown(taskId);
  return enqueue(taskId, { k: 'event', at: Date.now(), type, data: clean(data ?? {}) });
}

export async function finishTask(taskId, { status, result } = {}) {
  if (!STATUSES.has(status)) throw new Error(`taskhistory: bad status "${status}" (expected ${[...STATUSES].join(', ')})`);
  await assertKnown(taskId);
  return enqueue(taskId, { k: 'finish', at: Date.now(), status, result: clean(result ?? null) });
}

export async function flushTaskHistory() {
  await Promise.all([startChain, ...chains.values()]);
}

async function load(id) {
  let text;
  try { text = await fs.readFile(file(id), 'utf8'); } catch { return null; }
  let start = null, finish = null; const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object') continue;
    if (r.k === 'start' && !start) start = r;
    else if (r.k === 'event' && TYPES.has(r.type)) events.push({ at: r.at, type: r.type, data: r.data });
    else if (r.k === 'finish') finish = r;
  }
  if (!start) return null;
  const task = { id, instruction: start.instruction, workspaceId: start.workspaceId, source: start.source, startedAt: start.at, status: finish ? finish.status : 'running', eventCount: events.length };
  if (finish) { task.finishedAt = finish.at; if (finish.result != null) task.result = finish.result; }
  return { task, events };
}

export async function getTask(taskId) {
  await flushTaskHistory();
  const r = await load(String(taskId));
  return r ? { ...r.task, events: r.events } : null;
}

export async function listTasks({ workspaceId, limit = 20 } = {}) {
  await flushTaskHistory();
  let names; try { names = (await fs.readdir(DIR)).filter((n) => n.endsWith('.jsonl')).sort().reverse(); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (out.length >= limit) break;
    const r = await load(n.slice(0, -6));
    if (r && (!workspaceId || r.task.workspaceId === workspaceId)) out.push(r.task);
  }
  return out;
}

// The task a chat turn is working on, so tools and agents can log to it without being handed the id.
export const setCurrentTask = (id) => { current = id || null; };
export const currentTask = () => current;
/** Fire-and-forget log against the current task; a silent no-op with none, and it can never throw. */
export function logCurrent(type, data) {
  try { if (current) logEvent(current, { type, data }).catch(() => {}); } catch { /* never break the caller */ }
}

/** Closes tasks that were left 'running' (a crash, or a queued retry that never ran) as failed. A task is stale when
 *  it started before `startedBefore`, or its last activity (start or newest event) is older than `idleMs`; tasks in
 *  `skip` and the current task are left alone. Returns the ids it closed. Never throws. */
export async function sweepStale({ startedBefore = null, idleMs = 6 * 3600_000, skip = [], now = Date.now() } = {}) {
  const swept = [];
  let names;
  try { await flushTaskHistory(); names = (await fs.readdir(DIR)).filter((n) => n.endsWith('.jsonl')).sort(); } catch { return swept; }
  const skipped = new Set(skip);
  for (const n of names) {
    const id = n.slice(0, -6);
    try {
      if (skipped.has(id) || id === current) continue;
      const r = await load(id);
      if (!r || r.task.status !== 'running') continue;
      const last = Math.max(r.task.startedAt || 0, ...r.events.map((e) => e.at || 0));
      const old = now - last > idleMs;
      const beforeLaunch = startedBefore != null && r.task.startedAt < startedBefore;
      if (!old && !beforeLaunch) continue;
      await finishTask(id, { status: 'failed', result: { stale: true, reason: 'Interrupted: Roamies closed or the retry never ran' } });
      swept.push(id);
    } catch { /* one bad file never stops the sweep */ }
  }
  await flushTaskHistory();
  return swept;
}
