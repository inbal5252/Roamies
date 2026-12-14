// Sweeping tasks left 'running' by a crash or a retry that never ran. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'roamies-taskstale-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.ROAMIES_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const T = await import('../taskhistory.mjs');
const { dataPaths } = await import('../datadir.mjs');
const tasksDir = path.join(dataPaths().dir, 'tasks');
const H = 3600_000;

// Writes a task file with exact timestamps (the real API stamps "now").
const plant = (id, startAt, { eventAt, finish } = {}) => {
  fs.mkdirSync(tasksDir, { recursive: true });
  const lines = [{ k: 'start', id, at: startAt, instruction: 'x', workspaceId: 'everyday', source: 'chat' }];
  if (eventAt) lines.push({ k: 'event', at: eventAt, type: 'step', data: {} });
  if (finish) lines.push({ k: 'finish', at: startAt + 1, status: finish, result: null });
  fs.writeFileSync(path.join(tasksDir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
};
const now = Date.now();

// 1. a crash leftover (idle for 7h) is swept as failed with the stale marker; the ids come back
plant('t-old1', now - 7 * H);
plant('t-old2', now - 9 * H, { eventAt: now - 8 * H });
{
  const swept = await T.sweepStale({ now });
  assert.deepEqual(swept.sort(), ['t-old1', 't-old2']);
  const t = await T.getTask('t-old1');
  assert.equal(t.status, 'failed');
  assert.deepEqual(t.result, { stale: true, reason: 'Interrupted: Roamies closed or the retry never ran' });
}

// 2. a recent running task is untouched, and a recent event keeps an old start alive
plant('t-new1', now - 60_000);
plant('t-busy', now - 10 * H, { eventAt: now - 5 * 60_000 });
assert.deepEqual(await T.sweepStale({ now }), []);
assert.equal((await T.getTask('t-new1')).status, 'running');
assert.equal((await T.getTask('t-busy')).status, 'running');

// 3. already finished tasks are never touched
plant('t-fin', now - 20 * H, { finish: 'done' });
assert.deepEqual(await T.sweepStale({ now }), []);
assert.equal((await T.getTask('t-fin')).status, 'done');

// 4. startedBefore sweeps anything begun before the launch, even if recent
assert.deepEqual(await T.sweepStale({ startedBefore: now - 30_000, now }).then((a) => a.sort()), ['t-busy', 't-new1']);
assert.equal((await T.getTask('t-busy')).status, 'failed');

// 5. skip list and the current task are respected
plant('t-skip', now - 7 * H); plant('t-cur', now - 7 * H);
T.setCurrentTask('t-cur');
assert.deepEqual(await T.sweepStale({ skip: ['t-skip'], now }), []);
T.setCurrentTask(null);
assert.deepEqual(await T.sweepStale({ now }).then((a) => a.sort()), ['t-cur', 't-skip']);

// 6. a corrupt file and a non-task file are skipped without throwing
fs.writeFileSync(path.join(tasksDir, 't-bad.jsonl'), '{not json\n\u0000\u0000');
fs.writeFileSync(path.join(tasksDir, 'notes.txt'), 'hello');
plant('t-after', now - 7 * H);
assert.deepEqual(await T.sweepStale({ now }), ['t-after']);

// 7. no tasks folder at all: empty result, no throw
fs.rmSync(tasksDir, { recursive: true, force: true });
assert.deepEqual(await T.sweepStale({ now }), []);

console.log('taskstale tests: passed');
