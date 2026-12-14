// health.mjs: a plain-English "is everything working?" check built from what the app already knows. Pure: no I/O.
// Run: npm test
import assert from 'node:assert/strict';
const { checkHealth, summarizeTasks } = await import('../health.mjs');

const NOW = Date.parse('2026-12-14T12:00:00Z'), MIN = 60_000, HOUR = 3600_000;
const good = { models: [{ spec: 'anthropic:claude-x', label: 'Claude', signedIn: true, limited: false }] };
const run = (over = {}) => checkHealth({ ...good, connections: [], agents: [], mission: null, recentErrors: { failed: 0, checked: 0, stale: 0 }, now: NOW, ...over });
const find = (r, area) => r.items.filter((i) => i.area === area);
const problems = (r) => r.items.filter((i) => i.status !== 'ok');

// shape and the happy path
{
  const r = run();
  assert.deepEqual(Object.keys(r).sort(), ['at', 'items', 'ok', 'spoken']);
  assert.equal(r.at, new Date(NOW).toISOString());
  assert.equal(r.ok, true); assert.equal(r.spoken, 'Everything looks fine.');
  assert.equal(problems(r).length, 0);
  for (const i of r.items) { assert.deepEqual(Object.keys(i).sort(), ['area', 'detail', 'fix', 'name', 'status']); assert.ok(['model', 'connection', 'agent', 'mission', 'tools', 'tasks'].includes(i.area)); }
}
// models
{
  for (const models of [[], undefined, [{ spec: 'a:b', signedIn: false }]]) {
    const r = run({ models });
    const m = find(r, 'model');
    assert.equal(m.length, 1); assert.equal(m[0].status, 'down'); assert.equal(m[0].fix, 'Sign in or add an API key in settings.');
    assert.equal(r.ok, false); assert.match(r.spoken, /Sign in or add an API key in settings\./);
  }
  const until = NOW + 90 * MIN;
  const lim = run({ models: [{ spec: 'anthropic:x', label: 'Claude', signedIn: true, limited: true, until }, { spec: 'openai:y', label: 'ChatGPT', signedIn: true, limited: false }] });
  assert.equal(find(lim, 'model').find((i) => i.name === 'Claude').status, 'warn');
  assert.match(find(lim, 'model').find((i) => i.name === 'Claude').detail, /\d{1,2}:\d{2} (am|pm)/, 'says when it resets');
  assert.equal(find(lim, 'model').find((i) => i.name === 'ChatGPT').status, 'ok');
  assert.equal(lim.ok, false);
  const noWhen = run({ models: [{ spec: 'a:b', label: 'Claude', signedIn: true, limited: true }] });
  assert.equal(find(noWhen, 'model')[0].status, 'warn'); assert.doesNotMatch(find(noWhen, 'model')[0].detail, /undefined|NaN|null/);
}
// connections
{
  const row = (name, state, extra = {}) => ({ name, enabled: true, state, toolCount: state === 'connected' ? 3 : 0, error: null, ...extra });
  const r = run({ connections: [row('Notion', 'connected'), row('Slack', 'needs-login'), row('Maps', 'needs-key', { error: 'a key is needed' }), row('Files', 'error', { error: 'spawn ENOENT' }), row('Old', 'off', { enabled: false }), row('Mail', 'connecting')] });
  const c = find(r, 'connection');
  const by = (n) => c.find((i) => i.name === n);
  assert.equal(by('Notion').status, 'ok');
  assert.equal(by('Slack').status, 'warn'); assert.match(by('Slack').fix, /sign in/i);
  assert.equal(by('Maps').status, 'warn'); assert.match(by('Maps').fix, /key/i);
  assert.equal(by('Files').status, 'down'); assert.match(by('Files').detail, /ENOENT/);
  assert.equal(by('Old'), undefined, 'switched-off connections are not reported');
  assert.equal(by('Mail').status, 'ok', 'still connecting is not a problem');
  assert.equal(r.ok, false);
  // connected but offering nothing: the tools area
  const t = find(run({ connections: [row('Empty', 'connected', { toolCount: 0 })] }), 'tools');
  assert.equal(t.length, 1); assert.equal(t[0].status, 'warn');
}
// agents
{
  const ag = (o) => ({ id: 'a1', title: 'Report', state: 'waiting', started: NOW - HOUR, waitSince: NOW - 11 * MIN, ...o });
  const stuck = run({ agents: [ag()] });
  assert.equal(find(stuck, 'agent')[0].status, 'warn'); assert.match(find(stuck, 'agent')[0].detail, /11 minutes/);
  assert.equal(stuck.ok, false);
  assert.equal(problems(run({ agents: [ag({ waitSince: NOW - 9 * MIN })] })).length, 0, 'under 10 minutes is normal');
  assert.equal(problems(run({ agents: [ag({ state: 'working' })] })).length, 0);
  assert.equal(problems(run({ agents: [ag({ state: 'done', ended: NOW })] })).length, 0);
  assert.equal(problems(run({ agents: [ag({ waitSince: undefined })] })).length, 0, 'no wait time known: not guessed');
}
// mission
{
  const m = (o) => ({ id: 'm1', objective: 'Research and build a page', status: 'running', startedAt: NOW - 30 * MIN, ...o });
  assert.equal(problems(run({ mission: m() })).length, 0);
  assert.equal(find(run({ mission: m() }), 'mission')[0].status, 'ok');
  const old = run({ mission: m({ startedAt: NOW - 3 * HOUR }) });
  assert.equal(find(old, 'mission')[0].status, 'warn'); assert.match(find(old, 'mission')[0].fix, /stop the mission/i);
  assert.equal(find(run({ mission: m({ startedAt: NOW - 90 * MIN }), }), 'mission')[0].status, 'ok');
  assert.equal(find(run({ mission: m({ startedAt: NOW - 90 * MIN, maxMs: 60 * MIN }) }), 'mission')[0].status, 'warn', 'its own limit wins');
  const bad = run({ mission: m({ status: 'failed', outcome: { status: 'failed' }, stopReason: 'The planner said no' }) });
  assert.equal(find(bad, 'mission')[0].status, 'warn'); assert.equal(bad.ok, false);
}
// recent tasks
{
  assert.equal(find(run({ recentErrors: { failed: 5, checked: 20, stale: 0 } }), 'tasks')[0].status, 'warn');
  assert.equal(problems(run({ recentErrors: { failed: 4, checked: 20, stale: 0 } })).length, 0);
  const st = run({ recentErrors: { failed: 0, checked: 3, stale: 2 } });
  assert.equal(find(st, 'tasks')[0].status, 'warn'); assert.match(find(st, 'tasks')[0].detail, /2/);
  // summarizeTasks: the pure helper the app uses on listTasks()
  const t = (status, startedAt, finishedAt) => ({ id: `t${Math.random()}`, status, startedAt, finishedAt });
  const sum = summarizeTasks([t('failed', NOW - HOUR, NOW - HOUR), t('failed', NOW - 30 * HOUR, NOW - 30 * HOUR), t('done', NOW - HOUR, NOW), t('running', NOW - 7 * HOUR), t('running', NOW - 5 * HOUR)], NOW);
  assert.deepEqual(sum, { failed: 1, checked: 5, stale: 1 });
  assert.deepEqual(summarizeTasks(undefined, NOW), { failed: 0, checked: 0, stale: 0 });
  assert.equal(summarizeTasks(Array.from({ length: 30 }, () => t('failed', NOW, NOW)), NOW).checked, 20, 'only the last 20');
}
// ok only with nothing wrong; spoken is 1-3 sentences, never empty, leads with the worst and gives the first fix
{
  const r = run({ models: [{ spec: 'a:b', label: 'Claude', signedIn: true, limited: true, until: NOW + HOUR }], connections: [{ name: 'Files', enabled: true, state: 'error', error: 'boom' }], recentErrors: { failed: 6, checked: 20, stale: 1 } });
  assert.equal(r.ok, false);
  assert.ok(r.spoken.length > 0 && r.spoken.length < 400);
  const sentences = r.spoken.split(/(?<=[.!?])\s+/).filter(Boolean);
  assert.ok(sentences.length >= 1 && sentences.length <= 3, r.spoken);
  assert.match(r.spoken, /Files/, 'the down connection comes before the limited model');
  assert.match(r.spoken, /other problem/);
  for (const bad of [undefined, null, {}, { models: 'x', connections: 5, agents: {}, mission: 7, recentErrors: 'y' }]) {
    const x = checkHealth(bad ?? undefined); assert.ok(x.spoken && Array.isArray(x.items));
  }
}
// no secrets leak, whatever a connection name, error or objective holds
{
  const KEY = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV123456', GH = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', LONG = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const r = run({
    connections: [{ name: `srv ${KEY}`, enabled: true, state: 'error', error: `401 Bearer ${LONG} for me@example.com ${GH} /Users/inbal/secret.txt token=abc123def456ghi789` }, { name: 'Maps', enabled: true, state: 'needs-key', error: `key ${KEY}` }],
    mission: { id: 'm', objective: `use ${KEY}`, status: 'failed', stopReason: `bad ${GH}`, startedAt: NOW },
    agents: [{ id: 'a', title: `Do ${KEY}`, state: 'waiting', waitSince: NOW - 20 * MIN }],
    models: [{ spec: 'a:b', label: `Model ${KEY}`, signedIn: true, limited: true }],
  });
  const all = JSON.stringify(r);
  for (const s of [KEY, 'ABCDEFGHIJKLMNOPQRSTUV123456', GH, LONG, 'me@example.com', 'abc123def456ghi789']) assert.ok(!all.includes(s), `leaked ${s}`);
}
console.log('health tests: passed');
