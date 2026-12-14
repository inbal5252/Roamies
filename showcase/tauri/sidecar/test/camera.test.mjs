import assert from 'node:assert/strict';
import { createCamera, CAMERA_IDLE_MS } from '../camera.mjs';
import { createTools } from '../tools.mjs';

assert.equal(CAMERA_IDLE_MS, 5 * 60 * 1000, 'five minutes by default');

// A fake clock, so the idle timeout is tested without waiting.
const clock = () => {
  let t = 0, id = 0; const timers = new Map();
  return {
    setTimer: (fn, ms) => { const k = ++id; timers.set(k, { at: t + ms, fn }); return k; },
    clearTimer: (k) => timers.delete(k),
    tick(ms) { t += ms; for (const [k, v] of [...timers]) if (v.at <= t) { timers.delete(k); v.fn(); } },
  };
};
const make = (extra = {}) => {
  const c = clock(), sent = [], changes = [];
  const cam = createCamera({ ui: (m) => sent.push(m), changed: (on, why) => changes.push([on, why]), setTimer: c.setTimer, clearTimer: c.clearTimer, idleMs: 1000, waitMs: 500, ...extra });
  return { c, cam, sent, changes };
};

{ // off by default; the button turns it on and off, and everyone is told
  const { cam, sent, changes } = make();
  assert.equal(cam.on, false);
  assert.equal(await cam.look(), null, 'no frame while off');
  cam.toggle();
  assert.equal(cam.on, true);
  assert.deepEqual(sent.at(-1), { kind: 'camera', on: true, why: 'button' });
  cam.toggle();
  assert.equal(cam.on, false);
  assert.deepEqual(changes, [[true, 'button'], [false, 'button']]);
}
{ // auto-off after the quiet spell; use of look and the button count as activity
  const { c, cam, sent } = make();
  cam.set(true);
  c.tick(900); assert.equal(cam.on, true);
  cam.set(true); // pressing again while on restarts the wait
  c.tick(900); assert.equal(cam.on, true, 'the wait started over');
  c.tick(200); assert.equal(cam.on, false, 'off when idle');
  assert.deepEqual(sent.at(-1), { kind: 'camera', on: false, why: 'idle' });
}
{ // look asks the page for a frame and returns it as a JPEG image block; using it keeps the camera on
  const { c, cam, sent } = make();
  cam.set(true);
  c.tick(900);
  const p = cam.look();
  assert.deepEqual(sent.at(-1), { kind: 'camera_frame_request' });
  cam.frame('QUJD');
  assert.deepEqual(await p, { type: 'image', mediaType: 'image/jpeg', data: 'QUJD' });
  c.tick(900); assert.equal(cam.on, true, 'look counted as activity');
}
{ // no answer from the page: the newest earlier frame, or null; frames sent while off are dropped
  const { c, cam } = make();
  cam.frame('X'); cam.set(true);
  cam.frame('OLD');
  const p = cam.look(); c.tick(600);
  assert.equal((await p).data, 'OLD');
  cam.set(false);
  assert.equal(await cam.look(), null, 'the frame is dropped with the camera');
  cam.set(true);
  const q = cam.look(); c.tick(600);
  assert.equal(await q, null, 'nothing kept across an off');
}
{ // turning it off while a look waits ends the wait
  const { cam } = make();
  cam.set(true);
  const p = cam.look();
  cam.set(false);
  assert.equal(await p, null);
}

// The look tool: registered, and a message (not an image) while the camera is off.
const noop = () => {};
const base = { allowActions: () => false, ui: noop, ask: async () => false, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' };
{
  const tools = createTools(base).tools;
  const look = tools.find((t) => t.name === 'look');
  assert.ok(look, 'look is a tool');
  assert.match(await look.execute({}), /camera is off[\s\S]*camera button/, 'no camera wired: press the button');
}
{
  const { cam } = make();
  const look = createTools({ ...base, camera: cam }).tools.find((t) => t.name === 'look');
  assert.match(await look.execute({}), /camera is off/, 'off: a message, no image');
  cam.set(true);
  const p = look.execute({});
  cam.frame('QUJD');
  const r = await p;
  assert.equal(r.content[1].type, 'image');
  assert.equal(r.content[1].mediaType, 'image/jpeg');
  assert.equal(r.content[1].data, 'QUJD');
}
// The page's frame size: at most 1568 px on the long side (the screenshot cap), never enlarged.
{
  const fs = await import('node:fs'), vm = await import('node:vm');
  const window = { Roamie: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../../../roamies/camera.js', import.meta.url), 'utf8'), { window, Math });
  assert.deepEqual(Array.from(window.Roamie.cameraFit(3840, 2160)), [1568, 882]);
  assert.deepEqual(Array.from(window.Roamie.cameraFit(1280, 720)), [1280, 720]);
  assert.deepEqual(Array.from(window.Roamie.cameraFit(1000, 2000)), [784, 1568]);
}
console.log('camera: passed');
