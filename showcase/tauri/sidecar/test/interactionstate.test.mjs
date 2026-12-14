// One interaction state (idle / listening / thinking / speaking / executing), derived from scattered signals. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'roamies-interactionstate-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.ROAMIES_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const { STATES, createInteractionState } = await import('../interactionstate.mjs');
const { setCurrentTask } = await import('../taskhistory.mjs');

assert.deepEqual(STATES, ['idle', 'listening', 'thinking', 'speaking', 'executing']);

const make = (opts) => { const seen = []; const api = createInteractionState((s) => seen.push(s), opts); return { api, seen, names: () => seen.map((s) => s.state) }; };

// 1) a full turn emits exactly that sequence, no duplicates
{
  const { api, names } = make();
  api.listening(true); api.listening(true);
  api.thinking(true); api.listening(false); api.thinking(true);
  api.toolStart('t1', 'Reading notes.md');
  api.toolEnd('t1');
  api.speaking(true); api.speaking(true);
  api.speaking(false); api.thinking(false);
  assert.deepEqual(names(), ['listening', 'thinking', 'executing', 'thinking', 'speaking', 'thinking', 'idle']);
}
// (the speaking -> idle path in a real turn: speech ends after the turn ends)
{
  const { api, names } = make();
  api.listening(true); api.thinking(true); api.listening(false); api.toolStart('a'); api.toolEnd('a');
  api.speaking(true); api.thinking(false); api.speaking(false);
  assert.deepEqual(names(), ['listening', 'thinking', 'executing', 'thinking', 'speaking', 'idle']);
}

// 2) priority
{
  const { api } = make();
  api.thinking(true); api.toolStart('a'); assert.equal(api.get().state, 'executing');
  api.speaking(true); assert.equal(api.get().state, 'speaking', 'speaking beats executing');
  api.listening(true); assert.equal(api.get().state, 'listening', 'listening beats speaking');
  api.listening(false); assert.equal(api.get().state, 'speaking');
  api.speaking(false); assert.equal(api.get().state, 'executing');
}

// 3) parallel tools; duplicate end harmless
{
  const { api } = make();
  api.toolStart('a'); api.toolStart('b'); api.toolStart('a');
  api.toolEnd('a'); api.toolEnd('a');
  assert.equal(api.get().state, 'executing', 'b still running');
  api.toolEnd('b'); api.toolEnd('b');
  assert.equal(api.get().state, 'idle');
  api.toolEnd('never-started');
  assert.equal(api.get().state, 'idle');
}

// 4) stop()
{
  const { api, names } = make();
  api.thinking(true); api.toolStart('a'); api.speaking(true); api.agentWorking('Scout');
  api.stop(); assert.equal(api.get().state, 'executing', 'stop keeps a background agent working');
  assert.equal(api.get().agent, 'Scout'); assert.equal(api.get().label, 'Scout');
  api.toolEnd('a'); assert.equal(api.get().state, 'executing', 'late end after stop is harmless');
  api.agentWorking(null); assert.equal(api.get().state, 'idle', 'the agent finishing clears it');
  api.listening(true); api.thinking(true); api.toolStart('b'); api.stop();
  assert.equal(api.get().state, 'listening', 'mic still open');
  api.listening(false); assert.equal(api.get().state, 'idle');
  const n = names().length; api.stop(); assert.equal(names().length, n, 'stop when idle emits nothing');
}

// 5) labels
{
  const { api, seen } = make();
  api.thinking(true);
  api.toolStart('a', 'Reading notes.md');
  assert.equal(api.get().label, 'Reading notes.md');
  assert.equal(seen.at(-1).label, 'Reading notes.md');
  api.toolEnd('a'); assert.equal(api.get().label, undefined);
  api.agentWorking('Scout'); assert.equal(api.get().state, 'executing'); assert.equal(api.get().label, 'Scout'); assert.equal(api.get().agent, 'Scout');
  api.toolStart('b', 'Searching the web'); assert.equal(api.get().label, 'Searching the web');
  api.toolEnd('b'); assert.equal(api.get().label, 'Scout');
  api.agentWorking(null); assert.equal(api.get().state, 'thinking'); assert.equal(api.get().agent, undefined);
}

// taskId comes from the current task at emit time
{
  const { api, seen } = make();
  setCurrentTask('task-42'); api.thinking(true);
  assert.equal(seen.at(-1).taskId, 'task-42'); assert.equal(api.get().taskId, 'task-42');
  setCurrentTask(null); api.thinking(false);
  assert.equal(seen.at(-1).taskId, undefined);
}

// 6) a stuck state heals after 10 minutes
{
  let t = 1000; const timers = [];
  const { api, names } = make({ now: () => t, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  api.thinking(true); api.toolStart('a');
  assert.ok(timers.length >= 1);
  t += 5 * 60_000; timers.shift().fn();           // too early: stays, re-arms
  assert.equal(api.get().state, 'executing');
  assert.ok(timers.length >= 1, 're-armed');
  t += 5 * 60_000 + 1; while (timers.length) timers.shift().fn();
  assert.equal(api.get().state, 'idle');
  assert.equal(names().at(-1), 'idle');
  api.toolEnd('a'); assert.equal(api.get().state, 'idle');
  // a setter call counts as activity; listening/speaking are never reaped
  api.listening(true); t += 20 * 60_000; api.thinking(true); t += 9 * 60_000;
  const left = timers.splice(0); left.forEach((x) => x.fn());
  assert.equal(api.get().state, 'listening');
}

// 7) no emit when nothing changed
{
  const { api, seen } = make();
  api.listening(false); api.thinking(false); api.speaking(false); api.agentWorking(null); api.toolEnd('x'); api.stop();
  assert.equal(seen.length, 0);
  api.thinking(true); api.thinking(true); assert.equal(seen.length, 1);
  api.speaking(true); assert.equal(seen.length, 2); api.thinking(false); assert.equal(seen.length, 2, 'derived state unchanged');
}

// 8) a throwing emit never breaks a setter
{
  const api = createInteractionState(() => { throw new Error('boom'); });
  assert.doesNotThrow(() => { api.listening(true); api.thinking(true); api.toolStart('a'); api.toolEnd('a'); api.speaking(true); api.stop(); });
  assert.equal(api.get().state, 'listening');
  assert.doesNotThrow(() => createInteractionState(null).thinking(true));
}

// Wiring: the sidecar creates one instance and sends { kind: 'state' }; the overlay and the panel show it.
{
  const rd = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
  const side = rd('../sidekick.mjs'), host = rd('../../../roamies/host.js'), panel = rd('../../../panel/panel.js');
  assert.match(side, /ui\(\{ kind: 'state', \.\.\.st \}\)/);
  for (const hook of ["istate('toolStart'", "istate('toolEnd'", "istate('thinking', true)", "istate('thinking', false)", "istate('speaking', true)", "istate('agentWorking'", "istate('stop')", "istate('listening', true)"]) assert.ok(side.includes(hook), hook);
  assert.match(side, /source: 'live'/, 'a Live turn starts a Task History record');
  assert.match(host, /m\.kind === 'state'\) showState\(m\)/);
  assert.match(panel, /state\.interaction/);
}

console.log('interactionstate tests: passed');
