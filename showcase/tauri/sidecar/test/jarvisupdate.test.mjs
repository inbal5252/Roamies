// Update Jarvis runner: child_process is mocked, so no real git, build or restart ever runs. Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createJarvisUpdate, sourceDir } from '../jarvis-update.mjs';

const home = '/Users/ken';
assert.equal(sourceDir({ env: {}, config: {}, home }), '/Users/ken/Developer/roamies-src', 'the default folder');
assert.equal(sourceDir({ env: {}, config: { sourceDir: '~/code/r' }, home }), '/Users/ken/code/r', 'the setting, ~ expanded');
assert.equal(sourceDir({ env: { ROAMIES_SRC_DIR: '/x/y' }, config: { sourceDir: '/z' }, home }), '/x/y', 'the environment wins');
assert.equal(sourceDir({ env: { ROAMIES_SRC_DIR: '  ' }, config: { sourceDir: 5 }, home }), '/Users/ken/Developer/roamies-src', 'blank or odd values fall back');

function fake() {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.pid = 4242; p.kill = () => {};
    calls.push({ cmd, args, opts, p }); return p;
  };
  return { spawn, calls };
}
const make = (o = {}) => {
  const f = fake(), events = { changes: 0, finished: [] };
  const j = createJarvisUpdate({ spawn: f.spawn, existsSync: () => true, home, env: {}, pid: 777, platform: 'darwin', onChange: () => events.changes++, onFinish: (r) => events.finished.push(r), ...o });
  return { j, f, events };
};

// Only on a Mac with the checkout and script in place.
assert.equal(make({ platform: 'linux' }).j.view(), null, 'not offered off a Mac');
assert.equal(make({ existsSync: () => false }).j.view(), null, 'not offered without the checkout');
assert.equal(make().j.view().phase, 'idle');

// A good run: fixed script, fixed argument list, the app's pid, then done.
{
  const { j, f, events } = make();
  assert.equal(j.start(), true);
  assert.equal(f.calls.length, 1);
  const c = f.calls[0];
  assert.equal(c.cmd, '/bin/bash');
  assert.deepEqual(c.args, ['/Users/ken/Developer/roamies-src/showcase/tauri/scripts/jarvis-update.sh'], 'no arguments beyond the script');
  assert.equal(c.opts.cwd, '/Users/ken/Developer/roamies-src');
  assert.equal(c.opts.env.ROAMIES_APP_PID, '777');
  assert.equal(c.opts.env.ROAMIES_SRC_DIR, '/Users/ken/Developer/roamies-src');
  assert.equal(c.opts.detached, true);
  assert.equal(j.start(), false, 'a second press while running does nothing');
  assert.equal(f.calls.length, 1);
  c.p.stdout.emit('data', 'STEP Downloading the latest version\nremote: counting\r\n\x1b[32mCompiling\x1b[0m roamies\nSTEP Building');
  c.p.stdout.emit('data', ' Jarvis\nSTEP Restarting Jarvis\nDONE\n');
  let v = j.view();
  assert.equal(v.phase, 'running');
  assert.equal(v.step, 'Restarting Jarvis');
  assert.ok(v.lines.includes('Compiling roamies'), 'colour codes are stripped from the tail');
  c.p.emit('close', 0, null);
  v = j.view();
  assert.equal(v.phase, 'done');
  assert.deepEqual(events.finished, [{ ok: true }]);
  assert.ok(events.changes > 3);
}

// Failure: the script's own plain-English reason is shown, nothing restarts.
{
  const { j, f, events } = make();
  j.start();
  f.calls[0].p.stdout.emit('data', 'STEP Checking the source folder\nFAIL There are unsaved changes in the source folder, so I stopped.\n');
  f.calls[0].p.emit('close', 1, null);
  const v = j.view();
  assert.equal(v.phase, 'failed');
  assert.match(v.message, /unsaved changes/);
  assert.equal(events.finished[0].ok, false);
  assert.equal(j.start(), true, 'it can be tried again');
}

// Exit 0 without DONE, a crash with no message, a signal, a spawn error: all fail plainly, never "done".
for (const [code, sig] of [[0, null], [2, null], [null, 'SIGKILL']]) {
  const { j, f } = make();
  j.start(); f.calls[0].p.stdout.emit('data', 'STEP x\n'); f.calls[0].p.emit('close', code, sig);
  assert.equal(j.view().phase, 'failed');
  assert.match(j.view().message, /Your Jarvis wasn't changed/);
}
{
  const { j, f } = make();
  j.start(); f.calls[0].p.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' })); f.calls[0].p.emit('close', null, null);
  assert.equal(j.view().phase, 'failed');
  assert.match(j.view().message, /ENOENT/);
}
{
  const { j } = make({ spawn: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); } });
  assert.equal(j.start(), false);
  assert.equal(j.view().phase, 'failed');
}
{
  // The checkout vanished: say so, run nothing.
  let there = true;
  const f = fake();
  const j = createJarvisUpdate({ spawn: f.spawn, existsSync: () => there, home, env: {}, platform: 'darwin' });
  there = false;
  assert.equal(j.start(), false);
  assert.equal(f.calls.length, 0);
  assert.match(j.view().message, /can't find the Jarvis source folder/);
}

// The log tail keeps only the newest lines, each short.
{
  const { j, f } = make();
  j.start();
  f.calls[0].p.stdout.emit('data', Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n') + '\n' + 'y'.repeat(5000) + '\n');
  const v = j.view();
  assert.equal(v.lines.length, 6);
  assert.ok(v.lines.every((l) => l.length <= 300));
  assert.equal(v.lines.at(-2), 'line 49');
}
console.log('jarvisupdate ok');
