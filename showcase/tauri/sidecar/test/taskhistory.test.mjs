// Durable task history: one JSONL file per task. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'roamies-taskhistory-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.ROAMIES_DATA_DIR;
process.env.FAKE_SECRET_TOKEN = 'abcdef123456XYZ';
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const T = await import('../taskhistory.mjs');
const { dataPaths } = await import('../datadir.mjs');
const tasksDir = path.join(dataPaths().dir, 'tasks');
const allText = () => fs.readdirSync(tasksDir).map((f) => fs.readFileSync(path.join(tasksDir, f), 'utf8')).join('\n');

// 1. records instruction, steps, agents, file changes, result and errors in order
{
  const id = T.startTask({ instruction: 'Tidy my downloads' });
  assert.match(id, /^t-[0-9a-z]+-[0-9a-z]{4}$/);
  await T.logEvent(id, { type: 'step', data: { name: 'list_dir' } });
  await T.logEvent(id, { type: 'agent', data: { agent: 'researcher' } });
  await T.logEvent(id, { type: 'file', data: { path: '/tmp/a.txt', bytes: 3 } });
  await T.logEvent(id, { type: 'error', data: { message: 'oops' } });
  await T.logEvent(id, { type: 'result', data: { text: 'ok' } });
  await T.finishTask(id, { status: 'done', result: 'all tidy' });
  const t = await T.getTask(id);
  assert.equal(t.instruction, 'Tidy my downloads');
  assert.equal(t.workspaceId, 'everyday'); assert.equal(t.source, 'chat');
  assert.deepEqual(t.events.map((e) => e.type), ['step', 'agent', 'file', 'error', 'result']);
  assert.equal(t.events[2].data.bytes, 3);
  assert.equal(t.status, 'done'); assert.equal(t.eventCount, 5); assert.ok(t.finishedAt);
  assert.equal(await T.getTask('t-nope'), null);
}
// 2. survives restart
{
  const id = T.startTask({ instruction: 'persist me', source: 'voice' });
  await T.logEvent(id, { type: 'step', data: { name: 'x', n: 1 } });
  await T.flushTaskHistory();
  const before = await T.getTask(id);
  const T2 = await import('../taskhistory.mjs?r=1');
  assert.deepEqual(await T2.getTask(id), before);
  await T2.logEvent(id, { type: 'step', data: { name: 'after restart' } });
  await T2.flushTaskHistory();
  assert.equal((await T2.getTask(id)).events.length, 2);
}
// 3. redacts secrets
{
  const id = T.startTask({ instruction: 'key AIzaSyA1234567890abcdefghijklmnop here' });
  await T.logEvent(id, { type: 'step', data: { a: 'AIzaSyA1234567890abcdefghijklmnop', b: 'sk-abcdefghijklmnopqrstuvwxyz0123', c: 'Authorization: Bearer abcdef0123456789xyz', nested: { k: ['sk-ZZZZZZZZZZZZZZZZZZZZZZZZ'] } } });
  await T.finishTask(id, { status: 'done', result: 'sk-abcdefghijklmnopqrstuvwxyz0123' });
  const txt = allText();
  assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(txt)); assert.ok(!/sk-[A-Za-z0-9_-]{20,}/.test(txt)); assert.ok(!txt.includes('abcdef0123456789xyz'));
}
// 4. listTasks order, limit, workspace filter, running status
{
  const a = T.startTask({ instruction: 'L1', workspaceId: 'wsx' });
  const b = T.startTask({ instruction: 'L2', workspaceId: 'wsx' });
  const c = T.startTask({ instruction: 'L3', workspaceId: 'wsy' });
  await T.finishTask(a, { status: 'failed', result: 'x' });
  const wsx = await T.listTasks({ workspaceId: 'wsx' });
  assert.deepEqual(wsx.map((t) => t.id), [b, a]);
  assert.equal(wsx[0].status, 'running'); assert.equal(wsx[1].status, 'failed');
  assert.deepEqual((await T.listTasks({ limit: 1 })).map((t) => t.id), [c]);
  assert.equal((await T.listTasks({})).length > 3, true);
}
// 5. bad calls throw
{
  const id = T.startTask({ instruction: 'x' });
  await assert.rejects(() => T.logEvent('t-unknown', { type: 'step', data: {} }), /unknown task/i);
  await assert.rejects(() => T.logEvent(id, { type: 'bogus', data: {} }), /event type/i);
  await assert.rejects(() => T.finishTask(id, { status: 'weird' }), /status/i);
}
// 6. truncation
{
  const id = T.startTask({ instruction: 'i'.repeat(5000) });
  await T.logEvent(id, { type: 'step', data: { big: 'z'.repeat(5000), deep: { s: ['y'.repeat(3000)] } } });
  const t = await T.getTask(id);
  assert.equal(t.instruction.length, 1000);
  assert.equal(t.events[0].data.big.length, 2000); assert.equal(t.events[0].data.deep.s[0].length, 2000);
}
// 7. corrupt line skipped
{
  const id = T.startTask({ instruction: 'corrupt' });
  await T.logEvent(id, { type: 'step', data: { n: 1 } });
  await T.flushTaskHistory();
  fs.appendFileSync(path.join(tasksDir, `${id}.jsonl`), '{"k":"event","at":1,"type":"ste\n');
  await T.logEvent(id, { type: 'step', data: { n: 2 } });
  await T.flushTaskHistory();
  const t = await T.getTask(id);
  assert.deepEqual(t.events.map((e) => e.data.n), [1, 2]);
}
// 8. only newest 200 files kept
{
  for (let i = 0; i < 205; i++) T.startTask({ instruction: `p${i}` });
  await T.flushTaskHistory();
  assert.equal(fs.readdirSync(tasksDir).filter((f) => f.endsWith('.jsonl')).length, 200);
}
// accessor: no current task is a silent no-op
{
  T.setCurrentTask(null);
  assert.equal(T.currentTask(), null);
  const n = fs.readdirSync(tasksDir).length;
  T.logCurrent('step', { name: 'nothing' });
  T.logCurrent('bogus', {});
  await T.flushTaskHistory();
  assert.equal(fs.readdirSync(tasksDir).length, n);
  const id = T.startTask({ instruction: 'current' });
  T.setCurrentTask(id); assert.equal(T.currentTask(), id);
  T.logCurrent('file', { path: '/x', bytes: 1 });
  await T.flushTaskHistory();
  assert.equal((await T.getTask(id)).events[0].type, 'file');
  T.logCurrent('bogus', {}); // bad type: still silent
  T.setCurrentTask(null);
}
// 9. environment secret values never reach the disk (args, results, errors), and a Live tool call isn't logged by livetools itself
{
  const SECRET = process.env.FAKE_SECRET_TOKEN;
  const id = T.startTask({ instruction: `use ${SECRET}` });
  T.setCurrentTask(id);
  await T.logEvent(id, { type: 'step', data: { name: 'x', args: { q: `find ${SECRET} now` } } });
  await T.logEvent(id, { type: 'result', data: { result: `got ${SECRET}` } });
  const { runLiveTool } = await import('../livetools.mjs');
  const tool = { name: 'echo', parameters: { parse: (a) => a }, execute: async (a) => { throw new Error(`failed with ${a.q}`); } };
  const r = await runLiveTool([tool], { id: 'c1', name: 'echo', args: { q: SECRET } });
  assert.equal(r.isError, true); assert.ok(!r.text.includes(SECRET));
  await T.finishTask(id, { status: 'done', result: SECRET });
  const t = await T.getTask(id);
  T.setCurrentTask(null);
  assert.equal(t.events.length, 2, 'runLiveTool leaves logging to the chat loop (no duplicate, no raw args)');
  assert.ok(!allText().includes(SECRET), 'a secret from the environment is on disk');
}
// 10. a stalled turn is recorded as failed even though the stall aborts the controller
{
  assert.equal(T.taskStatus({ aborted: true, stalled: true }), 'failed');
  assert.equal(T.taskStatus({ aborted: true }), 'stopped');
  assert.equal(T.taskStatus({ lastFailed: true }), 'failed');
  assert.equal(T.taskStatus({}), 'done');
}
console.log('taskhistory tests: passed');
