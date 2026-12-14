// Mission wiring in sidekick.mjs. The sidecar cannot be started in a test, so the small pieces of it that matter are cut out of
// the real source and run with fakes (the same way prefix-fixture.mjs does), and the rest is checked in the source text.
// Run: npm test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createMissionApprovals } from '../approvals.mjs';
import { isMissionStop } from '../mission.mjs';
import { LIVE_PRIORITY, MAX_DECLARATIONS } from '../livetools.mjs';
import { isYes } from '../safety.mjs';

const src = readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
const section = (a, b) => {
  const start = src.indexOf(a), end = src.indexOf(b, start);
  assert.ok(start >= 0 && end > start, `missing in sidekick.mjs: ${a}`);
  return src.slice(start, end);
};
const noop = () => {};

// ---- the ask adapter: the REAL missionAsk from sidekick.mjs
function adapter(askFn) {
  const awaiting = [];
  const missions = { setAwaiting: (v) => awaiting.push(v) };
  const missionAsk = runInNewContext(`${section('let missionAsks = 0;', 'const approvals = createMissionApprovals')}\nmissionAsk`, { ask: askFn, isYes, missions });
  return { missionAsk, awaiting };
}
{
  // answers: a button label, a spoken yes/no, a cancelled prompt (null), anything else
  for (const [answer, want] of [['Allow', true], ['yes', true], [true, true], ["Don't allow", false], ['no', false], [null, false], [undefined, false], ['maybe', false]]) {
    const { missionAsk, awaiting } = adapter(async () => answer);
    assert.equal(await missionAsk({ placeholder: 'x', choices: ['Allow', "Don't allow"], always: true }), want, `answer ${String(answer)}`);
    assert.deepEqual(awaiting, [true, false], 'awaiting is set while the prompt is open and cleared after');
  }
  // the prompt reaches the shared ask unchanged (always + choices: shown, spoken, answerable by voice)
  let seen;
  const { missionAsk } = adapter(async (o, s) => { seen = [o, s]; return 'Allow'; });
  const ctl = new AbortController();
  await missionAsk({ placeholder: 'q', choices: ['Allow', "Don't allow"], always: true }, ctl.signal);
  assert.deepEqual(seen[0], { placeholder: 'q', choices: ['Allow', "Don't allow"], always: true }); assert.equal(seen[1], ctl.signal);
  // a throw is not a yes, and the flag is still cleared
  const bad = adapter(async () => { throw new Error('boom'); });
  await assert.rejects(bad.missionAsk({}), /boom/); assert.deepEqual(bad.awaiting, [true, false]);
  // two prompts at once: awaiting stays true until the last one closes
  const gates = []; const two = adapter(() => new Promise((r) => gates.push(r)));
  const p1 = two.missionAsk({}), p2 = two.missionAsk({});
  gates[0]('yes'); await p1; assert.deepEqual(two.awaiting, [true, true, true], 'one still open');
  gates[1]('no'); await p2; assert.equal(two.awaiting.at(-1), false);
}

// ---- review finding 2: the ask is stamped with WHEN its question was really read aloud (voiceallow.mjs gates a bare yes on it)
{
  const build = ({ replies, liveOn = false }) => {
    const spoke = []; let seen;
    const fn = runInNewContext(`${section('let missionAsks = 0;', 'const approvals = createMissionApprovals')}\nmissionAsk`, {
      ask: async (o) => { seen = o; return 'Allow'; }, isYes, missions: { setAwaiting: noop },
      live: { on: liveOn }, onLiveModel: () => false, config: { replies }, speakLine: (t) => spoke.push(t), Date,
    });
    return { fn, spoke, seen: () => seen };
  };
  const q = { placeholder: 'gmail: send_message {} Allow message actions for the rest of this mission?', choices: ['Allow', "Don't allow"], always: true, mission: { cls: 'message' } };
  const voice = build({ replies: 'voice' }); const t0 = Date.now();
  await voice.fn(q);
  assert.equal(voice.spoke.length, 1, 'read aloud'); assert.equal(voice.seen().mission.cls, 'message');
  assert.ok(voice.seen().mission.spokenAt >= t0 && voice.seen().mission.spokenAt <= Date.now(), 'stamped when spoken');
  const text = build({ replies: 'text' }); await text.fn(q);
  assert.equal(text.seen().mission.spokenAt, null, 'a bubble is not "spoken aloud"');
  const live = build({ replies: 'voice', liveOn: true }); await live.fn(q);
  assert.deepEqual(live.spoke, [], 'silent while Live is on'); assert.equal(live.seen().mission.spokenAt, null);
  assert.equal(q.mission.spokenAt, undefined, 'the caller\'s object is not mutated');
}

assert.match(src, /voiceAsks\.add\(id, \(v\) => \{[^\n]*\}, byVoice, missionInfo\);/, 'showAsk registers a mission prompt with its class and spoken time');
// finding 3: start_mission sees only the user's words (typed this turn, or what Gemini Live heard), reset every turn
assert.match(src, /createMissionTools\(\{ missions, [^\n]*words: \(\) => turnWords \|\| turnHeard,/);
assert.match(src, /turnWords = news \|\| intro[^\n]*\n\s+turnHeard = '';/);
assert.match(src, /liveTokens: \(id\) => \{[^]*createTokenCarry\(\)[^]*agents\.list\(\)\.filter\(\(a\) => a\.mission\?\.id === id\)/, 'live tokens go through the per-mission carry');
// ---- through the real approvals: timeout and abort mean no; skipAllow never answers a classed or `always` ask
{
  const hang = adapter(() => new Promise(() => {}));
  const a = createMissionApprovals({ ask: hang.missionAsk, timeoutMs: 30 });
  a.begin('m-1');
  assert.equal(await a.decide('m-1', { question: 'gmail: send_message {"to":"x"}', always: false, skipAllow: false }), false, 'timeout is no');
  assert.deepEqual(a.granted('m-1'), []);
  const ctl = new AbortController(); const slow = createMissionApprovals({ ask: hang.missionAsk, timeoutMs: 60_000 }); slow.begin('m-2');
  const pending = slow.decide('m-2', { question: 'gmail: send_message {}', always: false, skipAllow: false }, ctl.signal);
  setTimeout(() => ctl.abort(), 10);
  assert.equal(await pending, false, 'abort is no');

  let asked = 0;
  const silent = adapter(async () => { asked++; return null; }); // nobody answers
  const b = createMissionApprovals({ ask: silent.missionAsk }); b.begin('m-3');
  assert.equal(await b.decide('m-3', { question: 'gmail: send_message {"to":"x"}', always: false, skipAllow: true }), false, 'skipAllow does not say yes for a message');
  assert.equal(await b.decide('m-3', { question: 'Run `rm -rf build`? It deletes files.', always: false, skipAllow: true }), false, 'nor for a delete');
  assert.equal(await b.decide('m-3', { question: 'Something odd?', always: true, skipAllow: true }), false, 'nor for an always-ask');
  assert.equal(asked, 3, 'each one really asked the user');
  assert.equal(await b.decide('m-3', { question: 'Run `ls`?', always: false, skipAllow: true }), true, 'a plain ask under skipAllow is yes, as agents already behave');
  assert.equal(asked, 3);
}
// the config line that feeds it
assert.match(src, /missionAsk: \(a, q, s\) => approvals\.decide\(a\.mission\.id, \{ \.\.\.q, skipAllow: !!config\.allowActions && !!config\.skipAllow \}, s\)/);

// ---- voice stop: order in onVoice, and the helper itself
{
  const body = src.slice(src.indexOf('function onVoice(m) {'));
  const iStop = body.indexOf('missionStopByVoice(m.text)'), iAns = body.indexOf('voiceAsks.answer(m.text)'), iSpoken = body.indexOf('onSpoken(m.text.trim()'), iSwitch = body.indexOf('switchByVoice(m.text)');
  assert.ok(iSwitch > 0 && iSwitch < iStop, 'after the workspace shortcut');
  assert.ok(iStop > 0 && iStop < iAns, 'the mission stop check comes before the yes/no answer');
  assert.ok(iAns < iSpoken, 'and both come before the model gets the words');
  assert.match(body.slice(iStop - 12, iStop + 40), /!m\.area && missionStopByVoice/, 'only for plain speech, not an area question');

  const make = (missions, speak) => runInNewContext(`${section('function missionStopByVoice(text) {', '// Gemini Live: what the user said')}\nmissionStopByVoice`, { isMissionStop, missions, speakLine: speak });
  const said = []; let stops = [];
  const m1 = { stop: (r) => { stops.push(r); return true; } };
  const stopFn = make(m1, (t) => said.push(t));
  assert.equal(stopFn('Stop the mission.'), true); assert.deepEqual(stops, ['voice']); assert.deepEqual(said, ['Stopping the mission.']);
  stops = []; said.length = 0;
  for (const t of ['stop', "don't stop the mission yet", 'should I stop the mission?', 'what is the weather']) assert.equal(stopFn(t), false, t);
  assert.deepEqual(stops, [], 'only the exact phrase calls stop');
  assert.equal(make({ stop: () => false }, (t) => said.push(t))('stop the mission'), false, 'nothing running: falls through to the chat');
  assert.deepEqual(said, []);
  assert.equal(make({ stop: () => { throw new Error('x'); } }, noop)('stop the mission'), false, 'an error falls through');
}

// ---- Gemini Live: read after the turn, wrapped, and only for the live model's own turn
{
  assert.match(src, /if \(liveOut\) liveHeardHook\(heardLive\);\n\s+doneWriting\(\);/);
  const say = []; const answers = []; let stopped = 0;
  const make = (missions) => runInNewContext(`${section('function liveHeardHook(heard) {', 'tools.push(...agents.tools);')}\nliveHeardHook`, { isMissionStop, missions, voiceAsks: { answer: (t) => answers.push(t) }, say: (t) => say.push(t) });
  const idle = make({ stop: () => { stopped++; return false; }, awaitingApproval: () => false });
  idle('yes'); idle('stop the mission'); idle('');
  assert.deepEqual(answers, [], 'a yes is not passed on while no mission is waiting');
  assert.equal(stopped, 1);
  const waiting = make({ stop: () => false, awaitingApproval: () => true });
  waiting('  yes please  '); assert.deepEqual(answers, ['yes please'], 'trimmed, and only while a mission waits');
  const running = make({ stop: () => true, awaitingApproval: () => true });
  answers.length = 0; running('stop the mission'); assert.deepEqual(answers, [], 'a stop wins over an answer'); assert.deepEqual(say, ['Stopping the mission.']);
  assert.doesNotThrow(() => make({ stop: () => { throw new Error('x'); }, awaitingApproval: () => { throw new Error('y'); } })('stop the mission'));
}

// ---- Esc and the menu's Stop never touch a mission
{
  const line = src.split('\n').find((l) => l.includes("else if (id === 'stop')"));
  assert.ok(line, 'found the stop command');
  assert.doesNotMatch(line, /mission/i, 'the stop command does not mention missions');
  assert.doesNotMatch(src.split('\n').find((l) => l.startsWith('function interruptQuietly')), /mission/i, 'nor does interrupting a reply');
  // the only callers of missions.stop are the voice paths
  const callers = src.split('\n').filter((l) => /missions\.stop\(/.test(l));
  assert.equal(callers.length, 2, callers.join('\n')); for (const l of callers) assert.match(l, /missions\.stop\('voice'\)/);
}

// ---- the stale-task sweep spares the running mission's task
assert.match(src, /skip: \[retryNext\?\.info\?\.historyId, missions\.currentTaskId\(\)\]\.filter\(Boolean\)/);
assert.match(src, /missions\.recover\(\)/);

// ---- milestones: a second desk with its own words, held during Live
assert.match(src, /live\.on \|\| onLiveModel\(\) \? \[\] : missions\.news\(\)/);
assert.match(src, /signedIn: \(\) => false, userName, textOf:/, 'milestones are fixed lines, never a model turn');
assert.match(src, /setInterval\(\(\) => \{ try \{ missionDesk\.tick\(\)/);
assert.match(src, /const missionLine = \(\) => \{ try \{ const t = missions\.liveText\(\)/);
assert.match(src, /\$\{wsNote\(\)\}\$\{missionLine\(\)\}/);

// ---- the three tools are offered to Live, and the declarations stay under the cap
{
  const i = LIVE_PRIORITY.indexOf('agent_report');
  assert.deepEqual(LIVE_PRIORITY.slice(i + 1, i + 5), ['start_mission', 'stop_mission', 'mission_status', 'check_health']);
  assert.equal(new Set(LIVE_PRIORITY).size, LIVE_PRIORITY.length, 'no duplicates');
  const { tools } = await import('./prefix-fixture.mjs');
  for (const n of ['start_mission', 'stop_mission', 'mission_status', 'check_health']) assert.ok(tools.some((t) => t.name === n), `${n} is registered`);
  assert.ok(tools.length + 20 < MAX_DECLARATIONS && LIVE_PRIORITY.length < MAX_DECLARATIONS, `${tools.length} tools, ${LIVE_PRIORITY.length} named: far below ${MAX_DECLARATIONS}`);
}

// ---- health: the same check feeds check_health, the mission preflight and the diagnostics file
assert.match(src, /userName, health: \(\) => collectHealth\(\) \}\)\);/);
assert.match(src, /\['Health', await healthReport\(\)\]/);
assert.match(src, /import \{ checkHealth, summarizeTasks \} from '\.\/health\.mjs';/);
assert.match(section('async function healthReport()', 'tools.push(...createMissionTools'), /catch \(e\) \{ return `\(the health check failed/, 'a failing check cannot break the diagnostics file');

console.log('missionwiring tests: passed');
