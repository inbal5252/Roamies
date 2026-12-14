// The three mission tools (start_mission, stop_mission, mission_status): refusals come back as text, nothing is
// started unless every gate passes, and a refused start never reaches the orchestrator. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'roamies-missiontools-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.ROAMIES_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const { createMissionTools } = await import('../tools.mjs');
const { createMissions } = await import('../mission.mjs');

const BIG = 'Start a mission to research three competitors, build a comparison page and check it for mistakes';
const run = (tools, name, args = {}) => tools.find((t) => t.name === name).execute(args, {});

// names and schemas
{
  const tools = createMissionTools({ missions: {} });
  assert.deepEqual(tools.map((t) => t.name), ['start_mission', 'stop_mission', 'mission_status', 'check_health']);
  for (const t of tools) { assert.ok(t.description.length < 300, `${t.name}: short description`); assert.equal(typeof t.execute, 'function'); assert.ok(t.parameters?.safeParse); }
  assert.equal(tools[0].parameters.safeParse({ objective: 'short' }).success, false, 'objective needs some substance');
  assert.equal(tools[0].parameters.safeParse({ objective: BIG }).success, true);
}

// refusals with a fake missions object: start() is never called
{
  const calls = [];
  const fake = (over = {}) => ({ current: () => null, start: (...a) => { calls.push(a); return { id: 'm-1', status: 'planning' }; }, stop: () => false, ...over });
  const mk = (missions, over = {}) => createMissionTools({ missions, allowActions: () => true, words: () => BIG, crew: () => [], userName: 'Alex', ...over });

  let r = await run(mk(fake(), { words: () => 'what time is it?' }), 'start_mission', { objective: 'what time is it right now' });
  assert.match(r, /^Not started: .*small enough/); assert.equal(calls.length, 0, 'a simple question starts nothing');
  r = await run(mk(fake(), { words: () => 'hi', }), 'start_mission', { objective: 'hello there my friend how are you' });
  assert.match(r, /^Not started/); assert.equal(calls.length, 0);
  r = await run(mk(fake(), { allowActions: () => false }), 'start_mission', { objective: BIG });
  assert.match(r, /^Not started: .*Allow File Edits/); assert.equal(calls.length, 0, 'actions off');
  r = await run(mk(fake({ current: () => ({ id: 'm-9' }) })), 'start_mission', { objective: BIG });
  assert.match(r, /^Not started: a mission is already running/); assert.equal(calls.length, 0, 'one at a time');
  r = await run(mk(fake({ start: () => ({ refused: 'Today\'s mission budget is used up.' }) })), 'start_mission', { objective: BIG });
  assert.equal(r, "Not started: Today's mission budget is used up.", 'the reason is relayed');
  r = await run(mk(fake({ start: () => { throw new Error('disk full'); } })), 'start_mission', { objective: BIG });
  assert.match(r, /^Not started: disk full/, 'a throw becomes text');
  r = await run(mk(fake()), 'start_mission', { objective: BIG });
  assert.match(r, /^Started: Start a mission to research three competitors/); assert.match(r, /Say 'stop the mission' any time\./); assert.match(r, /write nothing more/);
  assert.equal(calls.length, 1); assert.equal(calls[0][0], BIG);
  // finding 3: a system turn has no user words; the model's own objective must never start a mission
  calls.length = 0;
  for (const w of ['', '   ', undefined, null]) {
    r = await run(mk(fake(), { words: () => w }), 'start_mission', { objective: BIG });
    assert.match(r, /^Not started: a mission starts only when the user asks/); assert.equal(calls.length, 0, `no user words (${JSON.stringify(w)}): nothing starts`);
  }
  // when the user said nothing mission-like this turn, the turn's own words decide, not the model's objective
  calls.length = 0;
  r = await run(mk(fake(), { words: () => 'what is the capital of France?' }), 'start_mission', { objective: BIG });
  assert.match(r, /^Not started/); assert.equal(calls.length, 0);
}

// no mission running
{
  const tools = createMissionTools({ missions: { current: () => null, stop: () => false } });
  assert.equal(await run(tools, 'mission_status'), 'No mission is running.');
  assert.equal(await run(tools, 'stop_mission'), 'No mission is running.');
}

// with the real missions object and a fake orchestrator: a refused start never reaches it, a good one reaches it once
{
  let runs = 0, release;
  const orchestrator = { run: (obj, { signal }) => { runs++; return new Promise((resolve) => { release = () => resolve({ status: 'stopped', summary: 'stopped', steps: {}, files: [], reviewed: false, problems: [], tokens: { in: 0, out: 0 } }); signal.addEventListener('abort', release, { once: true }); }); } };
  const approvals = { begin() {}, end() {}, granted: () => ['message'] };
  let n = 0, disk = null;
  const missions = createMissions({ orchestrator, approvals, startTask: () => `t${++n}`, store: { read: () => disk, write: (o) => { disk = o; } }, saveMission: async () => {}, loadMissions: async () => [], setTimer: () => 0, clearTimer: () => {}, delay: () => 0, clearDelay: () => {} });
  const tools = createMissionTools({ missions, allowActions: () => true, words: () => BIG, crew: () => [] });
  const simple = createMissionTools({ missions, allowActions: () => true, words: () => 'what time is it?', crew: () => [] });
  assert.match(await run(simple, 'start_mission', { objective: 'what time is it right now' }), /^Not started/);
  assert.equal(runs, 0, 'a refusal never calls the orchestrator');
  assert.match(await run(tools, 'start_mission', { objective: BIG }), /^Started:/);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(runs, 1);
  assert.match(await run(tools, 'start_mission', { objective: BIG }), /already running/);
  assert.equal(runs, 1, 'a second start never calls the orchestrator');
  const status = await run(tools, 'mission_status');
  assert.match(status, /^The mission "Start a mission to research three competitors/); assert.match(status, /planning|running/); assert.match(status, /still planning/);
  assert.equal(await run(tools, 'stop_mission'), 'Stopping the mission.');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(missions.current(), null, 'stopped');
}

// check_health, and the preflight in start_mission (a mission never starts with no model to run it)
{
  const calls = [];
  const missions = { current: () => null, start: (...a) => { calls.push(a); return { id: 'm-1', status: 'planning' }; }, stop: () => false };
  const mk = (health) => createMissionTools({ missions, allowActions: () => true, words: () => BIG, crew: () => [], userName: 'Alex', health });
  const item = (status, name, detail, fix = 'Do the thing.', area = 'connection') => ({ area, name, status, detail, fix });
  const down = { ok: false, spoken: 'No AI model is signed in. Sign in or add an API key in settings.', items: [item('down', 'AI model', 'No AI model is signed in.', 'Sign in or add an API key in settings.', 'model')] };
  const r = await run(mk(async () => down), 'start_mission', { objective: BIG });
  assert.match(r, /^Not started: .*Sign in or add an API key in settings\./); assert.equal(calls.length, 0, 'the orchestrator is never reached');
  // a warning (limited model, broken connection) does not block; a health check that throws never blocks
  const warn = { ok: false, spoken: 'x', items: [item('warn', 'Claude', 'Claude hit its limit.', 'Wait.', 'model')] };
  assert.match(await run(mk(() => warn), 'start_mission', { objective: BIG }), /^Started:/); assert.equal(calls.length, 1);
  assert.match(await run(mk(() => { throw new Error('boom'); }), 'start_mission', { objective: BIG }), /^Started:/);
  const slow = createMissionTools({ missions, allowActions: () => true, words: () => BIG, crew: () => [], health: () => new Promise(() => {}), healthTimeoutMs: 20 });
  assert.match(await run(slow, 'start_mission', { objective: BIG }), /^Started:/, 'a health check that never answers cannot stall a mission start');
  assert.match(await run(slow, 'check_health'), /could not check/i);
  assert.equal(calls.length, 3);
  // the tool: the spoken line plus at most 5 item lines
  const items = Array.from({ length: 8 }, (_, i) => item(i < 2 ? 'down' : 'warn', `Svc${i}`, `Svc${i} is not working.`));
  const out = await run(mk(() => ({ ok: false, spoken: 'Svc0 is not working. Do the thing.', items })), 'check_health');
  const lines = out.split('\n');
  assert.equal(lines[0], 'Svc0 is not working. Do the thing.'); assert.equal(lines.length, 1 + 5, 'spoken + 5 item lines');
  assert.match(lines[1], /^- down: Svc0: Svc0 is not working\./);
  const fine = await run(mk(() => ({ ok: true, spoken: 'Everything looks fine.', items: [item('ok', 'Notion', 'Notion is connected.')] })), 'check_health');
  assert.equal(fine, 'Everything looks fine.', 'nothing wrong: only the spoken line');
  assert.match(await run(mk(() => { throw new Error('boom'); }), 'check_health'), /could not check/i);
  assert.match(await run(createMissionTools({ missions }), 'check_health'), /not available/i);
}

console.log('missiontools tests: passed');
