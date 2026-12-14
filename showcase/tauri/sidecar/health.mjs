// A plain-English "is everything working?" check, built only from what the app already knows (no I/O, never throws).
// The caller gathers the inputs (sidekick.mjs: collectHealth); this file only judges them and words the answer.
// Nothing secret goes in: every name, detail and fix is cleaned and run through the diagnostics redaction first.
import { redact } from './diagnostics.mjs';
import { untilWords } from './limits.mjs';

const MIN = 60_000, HOUR = 60 * MIN;
export const HEALTH = { waitMs: 10 * MIN, staleMs: 6 * HOUR, recentDay: 24 * HOUR, recentTasks: 20, manyFailed: 5, missionMaxMs: 2 * HOUR };
const AREA_ORDER = ['model', 'connection', 'agent', 'mission', 'tools', 'tasks'];
const RANK = { down: 0, warn: 1, ok: 2 };

// text that is safe to show or speak: single line, keys/tokens/emails/paths scrubbed, any other long token-looking run removed, clipped
const LONG_TOKEN = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g;
const KEYLIKE = /\b(token|key|secret|password)=\S+/gi;
function safe(text, n = 120) {
  let s = '';
  try { s = redact(String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim()); } catch { s = ''; }
  s = s.replace(KEYLIKE, '$1=<redacted>').replace(LONG_TOKEN, '<redacted>');
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
}
const stop = (s) => (/[.?!…]$/.test(s) ? s : `${s}.`);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The last 20 tasks (listTasks order, newest first) boiled down for checkHealth: failed in the last 24 h, and still 'running' after 6 h. */
export function summarizeTasks(tasks, now = Date.now()) {
  const list = (Array.isArray(tasks) ? tasks : []).slice(0, HEALTH.recentTasks);
  let failed = 0, stale = 0;
  for (const t of list) {
    if (t?.status === 'failed' && now - (num(t.finishedAt) || num(t.startedAt)) <= HEALTH.recentDay) failed++;
    else if (t?.status === 'running' && num(t.startedAt) && now - num(t.startedAt) > HEALTH.staleMs) stale++;
  }
  return { failed, checked: list.length, stale };
}

/**
 * checkHealth({ models, connections, agents, mission, recentErrors, now }) -> { at, ok, items, spoken }
 *  models: [{ spec, label, signedIn, limited, until?, why? }]   the chat models (never key values)
 *  connections: mcp.status() rows   agents: agents.list() (a waiting one carries waitSince)   mission: missions.current()
 *  recentErrors: { failed, checked, stale } (see summarizeTasks)   items: { area, name, status: ok|warn|down, detail, fix }
 */
export function checkHealth(input = {}) {
  const { models, connections, agents, mission, recentErrors, now = Date.now() } = input ?? {};
  const t = Number.isFinite(now) ? now : Date.now();
  const items = [];
  const add = (area, name, status, detail, fix = '') => items.push({ area, name: safe(name, 60), status, detail: stop(safe(detail)), fix: fix ? stop(safe(fix)) : '' });
  const each = (what, fn) => { try { fn(); } catch { /* a bad input never breaks the check */ } void what; };

  each('models', () => {
    const list = (Array.isArray(models) ? models : []).filter((m) => m && m.signedIn);
    if (!list.length) return add('model', 'AI model', 'down', 'No AI model is signed in, so I cannot answer or run missions', 'Sign in or add an API key in settings.');
    for (const m of list) {
      const name = m.label || m.spec || 'AI model';
      if (m.limited) {
        const when = Number.isFinite(m.until) ? untilWords(m.until, t) : '';
        const base = m.why ? `${name} cannot be used right now because ${safe(m.why, 60)}` : `${name} has hit its limit`;
        add('model', name, 'warn', when ? `${base} and should be back around ${when}` : `${base} and I do not know when it comes back`, 'Wait for it to reset, or switch to another model in settings.');
      } else add('model', name, 'ok', `${name} is signed in and working`);
    }
  });

  each('connections', () => {
    for (const c of Array.isArray(connections) ? connections : []) {
      if (!c || c.enabled === false || c.state === 'off') continue;
      const name = c.name || 'A connection';
      if (c.state === 'needs-login') add('connection', name, 'warn', `${name} needs you to sign in`, `Open the Abilities page, go to Connections and sign in to ${safe(name, 40)}.`);
      else if (c.state === 'needs-key') add('connection', name, 'warn', `${name} needs a key${c.error ? ` (${safe(c.error, 80)})` : ''}`, `Open the Abilities page, go to Connections and add the key for ${safe(name, 40)}.`);
      else if (c.state === 'error') add('connection', name, 'down', `${name} is not working${c.error ? `: ${safe(c.error, 100)}` : ''}`, 'Open the Abilities page, go to Connections and check it, or remove it and add it again.');
      else if (c.state === 'connected' && num(c.toolCount) === 0) add('tools', name, 'warn', `${name} is connected but offers no tools`, 'Check it in the Abilities page, Connections tab, or restart Roamies.');
      else add('connection', name, 'ok', `${name} is ${c.state === 'connected' ? 'connected' : 'starting up'}`);
    }
  });

  each('agents', () => {
    for (const a of Array.isArray(agents) ? agents : []) {
      if (a?.state !== 'waiting' || !Number.isFinite(a.waitSince)) continue;
      const mins = Math.floor((t - a.waitSince) / MIN);
      if (mins * MIN >= HEALTH.waitMs) add('agent', a.title || a.id || 'An agent', 'warn', `${safe(a.title || 'An agent', 50)} has been waiting for your yes for ${plural(mins, 'minute')}`, 'Say yes or no to it, or tell me to stop it.');
    }
  });

  each('mission', () => {
    if (!mission || typeof mission !== 'object') return;
    const name = 'Mission', limit = num(mission.maxMs) || HEALTH.missionMaxMs, st = mission.status;
    if (st === 'failed' || mission.outcome?.status === 'failed') add('mission', name, 'warn', `The mission failed${mission.stopReason ? `: ${safe(mission.stopReason, 100)}` : ''}`, 'Ask me to start it again, or tell me what to change.');
    else if ((st === 'planning' || st === 'running') && num(mission.startedAt) && t - mission.startedAt > limit) add('mission', name, 'warn', `The mission has been running for ${plural(Math.floor((t - mission.startedAt) / MIN), 'minute')}, longer than its limit`, "Say 'stop the mission' and I will stop it.");
    else if (st === 'planning' || st === 'running') add('mission', name, 'ok', `The mission is ${st}`);
  });

  each('tasks', () => {
    const r = recentErrors && typeof recentErrors === 'object' ? recentErrors : {};
    const failed = num(r.failed), stale = num(r.stale);
    if (failed >= HEALTH.manyFailed) add('tasks', 'Recent tasks', 'warn', `${failed} of my last ${num(r.checked) || HEALTH.recentTasks} tasks failed in the past day`, 'Open Task History in the panel to see what went wrong, or send a diagnostics file.');
    if (stale > 0) add('tasks', 'Old unfinished tasks', 'warn', `${plural(stale, 'task')} look${stale === 1 ? 's' : ''} stuck from earlier and will be closed automatically`, 'Nothing to do; they are closed on the next sweep.');
  });

  items.sort((a, b) => RANK[a.status] - RANK[b.status] || AREA_ORDER.indexOf(a.area) - AREA_ORDER.indexOf(b.area));
  const bad = items.filter((i) => i.status !== 'ok');
  let spoken = 'Everything looks fine.';
  if (bad.length) {
    const first = bad[0], more = bad.length - 1;
    spoken = [first.detail, first.fix, more > 0 ? (more === 1 ? 'There is 1 other problem.' : `There are ${more} other problems.`) : ''].filter(Boolean).join(' ');
  }
  return { at: new Date(t).toISOString(), ok: bad.length === 0, items, spoken };
}
