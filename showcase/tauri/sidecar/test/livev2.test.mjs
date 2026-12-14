// Gemini Live v2: camera frames, long-session resumption, tools and microphone streaming (all against a mock WebSocket).
import assert from 'node:assert/strict';
import { z } from 'zod';
import { GeminiLive, LIVE_NOTE, createLiveChat, liveEvents, livePlayback } from '../geminilive.mjs';
import { LIVE_EXCLUDED, LIVE_TOOLS, liveDeclarations, runLiveTool, toGeminiSchema } from '../livetools.mjs';
import { createLiveMic, AUDIO_TURN_TEXT } from '../livemic.mjs';
import { createCamera } from '../camera.mjs';
import { createTools } from '../tools.mjs';

const KEY = 'AIzaSy-SECRET-KEY-123';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function mockWS({ script }) {
  const made = [];
  class WS {
    constructor(url, opts) { this.url = url; this.opts = opts; this.sent = []; this.readyState = 0; this.l = {}; made.push(this); queueMicrotask(() => { this.readyState = 1; this.emit('open', {}); }); }
    addEventListener(t, f) { (this.l[t] ??= []).push(f); }
    emit(t, ev) { for (const f of this.l[t] ?? []) f(ev); }
    server(o) { this.emit('message', { data: JSON.stringify(o) }); }
    send(d) { const m = JSON.parse(d); this.sent.push(m); queueMicrotask(() => script(this, m)); }
    close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; this.emit('close', { code, reason: '' }); }
  }
  WS.made = made;
  return WS;
}
const done = (sock, text = 'ok') => { sock.server({ serverContent: { outputTranscription: { text } } }); sock.server({ serverContent: { turnComplete: true } }); };
const collect = async (it) => { const out = []; for await (const e of it) out.push(e); return out; };
const mk = (WS, extra = {}) => new GeminiLive({ getKey: async () => KEY, model: 'gemini-3.8-live', system: 's', WebSocketImpl: WS, ...extra });
const kinds = (sock) => sock.sent.map((m) => Object.keys(m)[0] + (m.realtimeInput ? `.${Object.keys(m.realtimeInput)[0]}` : ''));

// ---- schema conversion ----
{
  const g = toGeminiSchema({ type: 'object', properties: { a: { type: 'string', description: 'd', minLength: 2 }, b: { type: ['number', 'null'] }, c: { type: 'array', items: { type: 'string' }, maxItems: 3 }, e: { type: 'string', enum: ['x', 'y'] }, o: { anyOf: [{ type: 'string' }, { type: 'null' }] } }, required: ['a', 'zz'], additionalProperties: false, $schema: 'x' });
  assert.equal(g.type, 'OBJECT');
  assert.deepEqual(g.required, ['a']);
  assert.deepEqual(g.properties.a, { type: 'STRING', description: 'd', minLength: '2' });
  assert.deepEqual(g.properties.b, { type: 'NUMBER', nullable: true });
  assert.deepEqual(g.properties.c, { type: 'ARRAY', items: { type: 'STRING' }, maxItems: '3' });
  assert.deepEqual(g.properties.e.enum, ['x', 'y']);
  assert.deepEqual(g.properties.o, { type: 'STRING', nullable: true });
  assert.ok(!('additionalProperties' in g) && !('$schema' in g));
}
// ---- the real tools: only the allowed ones, declared with no unsupported keys ----
const noop = async () => {};
const asked = [];
const base = { allowActions: () => false, ui: () => {}, ask: async (o) => { asked.push(o); return false; }, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' };
let cam;
{
  cam = createCamera({ waitMs: 50 });
  const { tools } = createTools({ ...base, camera: cam });
  const decl = liveDeclarations(tools)[0].functionDeclarations;
  const names = decl.map((d) => d.name);
  assert.ok(names.includes('look') && names.includes('read_file') && names.includes('take_screenshot'));
  for (const good of ['write_file', 'run_command', 'draw', 'remember_fact']) assert.ok(names.includes(good), good);
  assert.ok(names.every((n) => LIVE_TOOLS.has(n) || !LIVE_EXCLUDED.has(n)));
  const look = decl.find((d) => d.name === 'look');
  assert.equal(look.parameters, undefined, 'no arguments, no parameters');
  assert.equal(decl.find((d) => d.name === 'read_file').parameters.properties.path.type, 'STRING');
  assert.ok(!/"(additionalProperties|\$schema)"|"format":"(?!STRING)/.test(JSON.stringify(decl)), 'only the Gemini subset');
  // Safety layer: a blocked read is refused through the very same tool code; a tool outside the list is never run.
  const r = await runLiveTool(tools, { id: '1', name: 'read_file', args: { path: '~/.ssh/id_rsa' } });
  assert.equal(r.isError, true);
  assert.match(r.text, /Blocked for safety/);
  const w = await runLiveTool(tools, { id: '2', name: 'write_file', args: { path: '/tmp/x', content: 'y' } });
  assert.equal(w.isError, true); assert.match(w.text, /switched off|Allow File Edits|home folder/i, 'write_file is offered, and refused by its own checks');
  const bad = await runLiveTool(tools, { id: '3', name: 'read_file', args: { path: 5 } });
  assert.equal(bad.isError, true);
  // look while the camera is off → a message; on → an image comes back as a frame, with a note instead of the bytes.
  const off = await runLiveTool(tools, { id: '4', name: 'look', args: {} });
  assert.match(off.text, /camera is off/); assert.deepEqual(off.images, []);
  cam.set(true);
  const p = runLiveTool(tools, { id: '5', name: 'look', args: {} });
  cam.frame('QUJD');
  const on = await p;
  assert.deepEqual(on.images, [{ mimeType: 'image/jpeg', data: 'QUJD' }]);
  assert.ok(!on.text.includes('QUJD') && /live video/.test(on.text));
  cam.set(false);
}
// A tool that asks (open) reaches `ask` through the normal path and is refused when the owner says no.
{
  const fake = [{ name: 'open', description: 'x', parameters: z.object({ target: z.string() }), execute: async (a, ctx) => { assert.ok(ctx.signal && ctx.toolCallId === 'c9'); return `opened ${a.target}`; } }];
  const r = await runLiveTool(fake, { id: 'c9', name: 'open', args: { target: 'a' } }, { signal: new AbortController().signal });
  assert.equal(r.text, 'opened a');
  const ctl = new AbortController();
  const slow = [{ name: 'open', description: '', parameters: z.object({}), execute: async () => { ctl.abort(); throw new Error('x'); } }];
  assert.equal((await runLiveTool(slow, { id: 'c', name: 'open', args: {} }, { signal: ctl.signal })).text, 'Stopped.');
}

// ---- setup: tools, resumption, compression, input transcription ----
const decls = [{ functionDeclarations: [{ name: 'look', description: 'd' }] }];
{
  const WS = mockWS({ script: (s, m) => { if (m.setup) s.server({ setupComplete: {} }); else if (m.clientContent) done(s); } });
  const s = mk(WS, { tools: decls });
  await collect(s.turn('hi'));
  const su = WS.made[0].sent[0].setup;
  assert.deepEqual(su.tools, decls);
  assert.deepEqual(su.contextWindowCompression, { slidingWindow: {} });
  assert.deepEqual(su.sessionResumption, {});
  assert.ok(su.inputAudioTranscription);
  s.close();
}
assert.match(LIVE_NOTE, /camera/);

// ---- tool calls: run through runTool, answered with toolResponse (images first as video frames) ----
{
  const WS = mockWS({ script: (s, m) => {
    if (m.setup) return s.server({ setupComplete: {} });
    if (m.clientContent) return s.server({ toolCall: { functionCalls: [{ id: 'f1', name: 'look', args: {} }, { id: 'f2', name: 'read_file', args: { path: 'a' } }] } });
    if (m.toolResponse) { s.server({ serverContent: { outputTranscription: { text: 'I see it.' } } }); s.server({ serverContent: { turnComplete: true } }); }
  } });
  const s = mk(WS, { tools: decls });
  const ran = [];
  const runTool = async (c) => { ran.push(c.name); await sleep(c.name === 'look' ? 20 : 1); return c.name === 'look' ? { text: 'pic', isError: false, images: [{ mimeType: 'image/jpeg', data: 'QUJD' }] } : { text: 'nope', isError: true, images: [] }; };
  const ev = await collect(liveEvents(s, 'what is this', { runTool }));
  assert.deepEqual(ran.sort(), ['look', 'read_file']);
  assert.deepEqual(ev.map((e) => e.type), ['tool_call_start', 'tool_call_start', 'tool_call_end', 'tool_call_end', 'text_delta', 'turn_end']);
  assert.equal(ev.find((e) => e.type === 'tool_call_end' && e.toolCallId === 'f2').isError, true);
  const sent = WS.made[0].sent.slice(2);
  assert.deepEqual(sent[0], { realtimeInput: { video: { mimeType: 'image/jpeg', data: 'QUJD' } } });
  assert.deepEqual(sent[1].toolResponse.functionResponses.map((r) => [r.id, r.name, Object.keys(r.response)[0]]).sort(), [['f1', 'look', 'output'], ['f2', 'read_file', 'error']]);
  assert.equal(sent.length, 2, 'one toolResponse for the whole call');
  s.close();
}
// Without runTool a call is answered with an error; a cancellation drops the answer; an interruption aborts tools and stops playback.
{
  const WS = mockWS({ script: (s, m) => {
    if (m.setup) return s.server({ setupComplete: {} });
    if (m.clientContent) { s.server({ toolCall: { functionCalls: [{ id: 'g1', name: 'open', args: {} }] } }); setTimeout(() => s.server({ toolCallCancellation: { ids: ['g1'] } }), 10); setTimeout(() => s.server({ serverContent: { interrupted: true } }), 30); }
  } });
  const s = mk(WS), stops = [];
  let aborted = false;
  const player = livePlayback({ emit: () => {}, stop: () => stops.push(1), id: 'p' });
  const ev = await collect(liveEvents(s, 'x', { player, runTool: (c, sig) => new Promise((r) => sig.addEventListener('abort', () => { aborted = true; r({ text: 'late', images: [] }); })) }));
  assert.ok(aborted);
  assert.equal(ev.filter((e) => e.type === 'tool_call_end').length, 1);
  assert.ok(!WS.made[0].sent.some((m) => m.toolResponse), 'a cancelled call gets no answer');
  assert.equal(stops.length, 1, 'playback stopped');
  s.close();
}
// Interruption between turns (audio still playing on screen) goes to onInterrupt.
{
  const WS = mockWS({ script: (s, m) => { if (m.setup) s.server({ setupComplete: {} }); else if (m.clientContent) done(s); } });
  let n = 0;
  const s = mk(WS, { onInterrupt: () => n++ });
  await collect(s.turn('hi'));
  WS.made[0].server({ serverContent: { interrupted: true } });
  await sleep(5);
  assert.equal(n, 1);
  await collect(s.turn('again')); // the stale interruption didn't end this turn early
  assert.equal(WS.made[0].sent.at(-1).clientContent.turns[0].parts[0].text, 'again');
  s.close();
}

// ---- camera frames ----
{
  const WS = mockWS({ script: (s, m) => { if (m.setup) s.server({ setupComplete: {} }); else if (m.clientContent) done(s); } });
  let on = true, n = 0;
  const frames = { on: () => on, frame: async () => ({ mimeType: 'image/jpeg', data: `F${++n}` }) };
  const s = mk(WS, { frames, frameMs: 15 });
  await collect(s.turn('what do you see', { note: '(The camera is on.)' }));
  const sock = WS.made[0];
  const ks = kinds(sock), q = ks.indexOf('clientContent');
  assert.ok(ks[0] === 'setup' && ks[1] === 'realtimeInput.video' && q > 1, 'a frame goes in before the question');
  assert.match(sock.sent[q].clientContent.turns[0].parts[0].text, /^what do you see\n\(The camera is on\.\)$/);
  assert.equal(s.history[0].user, 'what do you see', 'the note is not kept in the history');
  await sleep(80);
  const frameCount = () => sock.sent.filter((m) => m.realtimeInput?.video).length;
  assert.ok(frameCount() >= 3, 'frames keep coming while the camera is on');
  on = false; s.syncFrames();
  const stopped = frameCount();
  await sleep(60);
  assert.equal(frameCount(), stopped, 'none after the camera goes off');
  on = true; s.syncFrames(); await sleep(40);
  assert.ok(frameCount() > stopped, 'and they resume');
  // never faster than frameMs
  s.close();
  const t = frameCount(); await sleep(40); assert.equal(frameCount(), t, 'none after close');
}
// A frame pump never opens a socket on its own.
{
  const WS = mockWS({ script: () => {} });
  const s = mk(WS, { frames: { on: () => true, frame: async () => ({ data: 'x' }) }, frameMs: 10 });
  s.syncFrames(); await sleep(40);
  assert.equal(WS.made.length, 0);
}

// ---- resumption: goAway rotates to a new socket with the newest handle; a refused handle falls back to a replay ----
{
  let refuse = false;
  const WS = mockWS({ script: (s, m) => {
    if (m.setup) { if (refuse && m.setup.sessionResumption?.handle) return s.close(1008); return s.server({ setupComplete: {} }); }
    if (m.clientContent?.turnComplete) { s.server({ sessionResumptionUpdate: { newHandle: 'H1', resumable: true } }); done(s, 'a'); }
  } });
  const logs = [];
  const s = mk(WS, { frames: { on: () => true, frame: async () => ({ data: `d${Math.random()}` }) }, frameMs: 20, log: (k, d) => logs.push([k, d]) });
  await collect(s.turn('one'));
  assert.equal(s.handle, 'H1');
  WS.made[0].server({ goAway: { timeLeft: '30s' } });
  await sleep(300);
  assert.equal(WS.made.length, 2, 'rotated by itself, the stream is carried on');
  const su = WS.made[1].sent[0].setup;
  assert.deepEqual(su.sessionResumption, { handle: 'H1' });
  assert.ok(!su.historyConfig, 'no replay when resuming');
  assert.equal(WS.made[0].readyState, 3);
  await sleep(60);
  assert.ok(WS.made[1].sent.some((m) => m.realtimeInput?.video), 'frames go to the new socket');
  assert.ok(!JSON.stringify(logs).includes('H1'), 'the handle is never logged');
  // The next turn uses the rotated socket, no third connection.
  await collect(s.turn('two'));
  assert.equal(WS.made.length, 2);
  // A handle the server refuses: reconnect once with a replay of the last exchanges.
  refuse = true;
  WS.made[1].close(1006); await sleep(400);
  const last = WS.made.at(-1).sent;
  assert.ok(last[0].setup.historyConfig, 'replayed');
  assert.deepEqual(last[1].clientContent.turns.map((t) => t.parts[0].text).slice(0, 2), ['one', 'a']);
  assert.equal(s.handle, null);
  s.close();
}

// ---- microphone: PCM in as realtimeInput.audio, audioStreamEnd after, the answer through an audio turn ----
{
  const WS = mockWS({ script: (s, m) => {
    if (m.setup) return s.server({ setupComplete: {} });
    if (m.realtimeInput?.audioStreamEnd) { s.server({ serverContent: { inputTranscription: { text: 'hello there' } } }); s.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(4).toString('base64') } }] }, outputTranscription: { text: 'Hi!' } } }); s.server({ serverContent: { turnComplete: true } }); }
  } });
  const s = mk(WS);
  let turns = 0;
  const mic = createLiveMic({ session: () => s, active: () => true, startTurn: () => { turns++; } });
  mic.begin();
  const chunk = Buffer.alloc(3200, 1).toString('base64');
  mic.chunk(chunk); mic.chunk(chunk); // before the socket is up: buffered
  await sleep(10);
  mic.chunk(chunk);
  assert.equal(await mic.end({ spoke: true }), true);
  assert.equal(turns, 1);
  const sock = WS.made[0];
  assert.deepEqual(kinds(sock), ['setup', 'realtimeInput.audio', 'realtimeInput.audio', 'realtimeInput.audio', 'realtimeInput.audioStreamEnd']);
  assert.equal(sock.sent[1].realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  assert.equal(sock.sent[1].realtimeInput.audio.data, chunk);
  const out = [], player = livePlayback({ emit: (m) => out.push(m), stop: () => {}, id: 'm' });
  const ev = await collect(liveEvents(s, AUDIO_TURN_TEXT, { player, audio: true }));
  assert.deepEqual(ev.map((e) => e.type), ['live_heard', 'text_delta', 'turn_end']);
  assert.equal(out.filter((m) => m.pcm).length, 1);
  assert.equal(sock.sent.length, 5, 'an audio turn sends nothing itself');
  assert.deepEqual(s.history.at(-1), { user: 'hello there', model: 'Hi!' });
  s.close();
}
// A silent take, a too-short one and a cancelled one never start a turn; cancel drops the socket; no live model → no mic.
{
  const WS = mockWS({ script: (s, m) => { if (m.setup) s.server({ setupComplete: {} }); } });
  const s = mk(WS);
  let turns = 0, isLive = true;
  const mic = createLiveMic({ session: () => s, active: () => isLive, startTurn: () => { turns++; } });
  mic.begin(); mic.chunk(Buffer.alloc(9000).toString('base64'));
  assert.equal(await mic.end({ spoke: false }), false);
  mic.begin(); mic.chunk(Buffer.alloc(100).toString('base64'));
  assert.equal(await mic.end({ spoke: true }), false);
  mic.begin(); await sleep(5); mic.chunk(Buffer.alloc(9000).toString('base64'));
  mic.cancel();
  assert.equal(WS.made.at(-1).readyState, 3);
  assert.equal(turns, 0);
  isLive = false; mic.begin(); assert.equal(mic.open, false);
  s.close();
}
// The chat's session keeps tools current and exposes sync().
{
  const WS = mockWS({ script: () => {} });
  const chat = createLiveChat({ getKey: async () => KEY, WebSocketImpl: WS });
  const a = chat.session({ model: 'gemini-3.8-live', voice: 'Charon', system: 'a', tools: [] });
  const b = chat.session({ model: 'gemini-3.8-live', voice: 'Charon', system: 'b', tools: decls });
  assert.equal(a, b); assert.deepEqual(a.tools, decls); assert.equal(a.system, 'b');
  chat.sync(); chat.close();
}
// Wiring across the native bridge (cannot be compiled here): the helper's PCM lines reach the sidecar, and the sidecar can switch the mode.
{
  const fs = await import('node:fs'), at = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
  const rust = at('../../src-tauri/src/voice.rs') + at('../../src-tauri/src/main.rs'), swift = at('../../src-tauri/voice/main.swift'), side = at('../sidekick.mjs');
  assert.match(rust, /Some\("pcm"\) => Some\(json!\(\{ "type": "voice_pcm"/);
  assert.match(rust, /Some\("pcm_end"\)[\s\S]*voice_pcm_end/);
  assert.match(rust, /Some\("voice_pcm_mode"\) => to_voice\(app, &json!\(\{ "cmd": "pcm"/);
  assert.match(swift, /case "pcm": if let on/); assert.match(swift, /emit\(\["type": "pcm", "data": b64\]\)/); assert.match(swift, /"type": "pcm_end"/);
  assert.match(swift, /mine = PcmRecognizer\(cb\)/);
  assert.match(side, /m\.type === 'voice_pcm'\) return liveMic\.chunk/);
  assert.match(side, /send\(\{ type: 'voice_pcm_mode', on \}\)/);
  assert.match(side, /const liveMicOn = \(\) => MAC && /, 'mic mode is macOS only');
  assert.match(side, /runTool: \(call, signal\) => runLiveTool\(tools, call, \{ signal \}\)/, 'live tools run the chat tool objects');
}
// An attached area (circled/selected) goes in as a video frame before the words, with the state note on the turn only.
{
  const WS = mockWS({ script: (s, m) => { if (m.setup) s.server({ setupComplete: {} }); else if (m.clientContent) done(s); } });
  const s = mk(WS, { tools: decls });
  await collect(liveEvents(s, 'what is this', { images: [{ mimeType: 'image/png', data: 'QUJD' }], note: '<live-state>\nFront: Safari\n</live-state>' }));
  const sent = WS.made[0].sent.slice(1);
  assert.deepEqual(sent[0], { realtimeInput: { video: { mimeType: 'image/png', data: 'QUJD' } } });
  assert.match(sent[1].clientContent.turns[0].parts[0].text, /^what is this\n<live-state>/);
  s.close();
}
assert.match(LIVE_NOTE, /same tools as the other models/); assert.doesNotMatch(LIVE_NOTE, /you only have those|suggest another model/);
console.log('livev2 ok');
