import assert from 'node:assert/strict';
import { getModel, getModelsForProvider } from '@kenkaiiii/gg-core';
import '../models.mjs';
import { GeminiLive, LIVE_ENDPOINT, LIVE_TOKEN_ENDPOINT, closeMessage, createLiveChat, isLiveModel, liveEvents, livePlayback } from '../geminilive.mjs';

const KEY = 'AIzaSy-SECRET-KEY-123';
const pcm = (n, v = 1) => Buffer.from(new Int16Array(n).fill(v).buffer);
const frame = (o) => JSON.stringify(o);

// A scripted WebSocket: `script(sock, msg)` answers each client message; `refuse` makes the handshake fail.
function mockWS({ script, refuse = () => false, blob = false } = {}) {
  const made = [];
  class WS {
    constructor(url, opts) {
      this.url = url; this.opts = opts; this.sent = []; this.readyState = 0; this.l = {}; made.push(this);
      queueMicrotask(() => {
        if (refuse(this)) { this.readyState = 3; this.emit('error', {}); this.emit('close', { code: 1006, reason: '' }); return; }
        this.readyState = 1; this.emit('open', {});
      });
    }
    addEventListener(t, f) { (this.l[t] ??= []).push(f); }
    emit(t, ev) { for (const f of this.l[t] ?? []) f(ev); }
    server(o) { const d = frame(o); this.emit('message', { data: blob ? new Blob([d]) : d }); }
    send(d) { const m = JSON.parse(d); this.sent.push(m); queueMicrotask(() => script(this, m)); }
    close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; this.emit('close', { code, reason: '' }); }
  }
  WS.made = made;
  return WS;
}
const happy = (sock, m) => {
  if (m.setup) return sock.server({ setupComplete: {} });
  if (m.clientContent?.turnComplete) {
    sock.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm(4).toString('base64') } }] } } });
    sock.server({ serverContent: { outputTranscription: { text: 'Hello ' } } });
    sock.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm(2).toString('base64') } }] }, outputTranscription: { text: 'there.' } } });
    sock.server({ serverContent: { turnComplete: true } });
  }
};
const collect = async (it) => { const out = []; for await (const e of it) out.push(e); return out; };
const mk = (WebSocketImpl, extra = {}) => new GeminiLive({ getKey: async () => KEY, model: 'gemini-3.8-live', system: 'You are Jarvis.', WebSocketImpl, ...extra });

// The models are in the picker, as Gemini models that can run on the Gemini key.
assert.ok(isLiveModel('gemini-3.8-live') && isLiveModel('gemini-3.8-live-extended-thinking') && !isLiveModel('gemini-3.8-flash'));
assert.equal(getModel('gemini-3.8-live')?.provider, 'gemini');
assert.ok(getModelsForProvider('gemini').some((m) => m.id === 'gemini-3.8-live-extended-thinking'));
assert.ok(getModelsForProvider('gemini').some((m) => m.id === 'gemini-3.8-flash'), 'the normal catalog is untouched');

// A turn: header auth, setup, text in, audio and transcript out.
{
  const WS = mockWS({ script: happy }), logs = [];
  const s = mk(WS, { log: (k, d) => logs.push([k, d]) });
  const ev = await collect(s.turn('hi'));
  const sock = WS.made[0];
  assert.equal(sock.url, LIVE_ENDPOINT);
  assert.ok(!sock.url.includes(KEY) && !sock.url.includes('key='));
  assert.deepEqual(sock.opts, { headers: { 'x-goog-api-key': KEY } });
  const setup = sock.sent[0].setup;
  assert.equal(setup.model, 'models/gemini-3.8-live');
  assert.deepEqual(setup.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Charon');
  assert.equal(setup.systemInstruction.parts[0].text, 'You are Jarvis.');
  assert.ok(setup.outputAudioTranscription && !setup.historyConfig);
  assert.deepEqual(sock.sent[1], { clientContent: { turns: [{ role: 'user', parts: [{ text: 'hi' }] }], turnComplete: true } });
  assert.deepEqual(ev.filter((e) => e.type === 'audio').map((e) => [e.pcm.length, e.rate]), [[8, 24000], [4, 24000]]);
  assert.equal(ev.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'Hello there.');
  assert.ok(!JSON.stringify(logs).includes(KEY));
  // The second turn reuses the open socket.
  await collect(s.turn('again'));
  assert.equal(WS.made.length, 1);
  s.close();
}

// Binary (Blob) frames work, and realtimeInput mode sends text that way.
{
  const WS = mockWS({ blob: true, script: (sock, m) => { if (m.setup) sock.server({ setupComplete: {} }); else if (m.realtimeInput) { sock.server({ serverContent: { modelTurn: { parts: [{ text: 'plain' }] } } }); sock.server({ serverContent: { turnComplete: true } }); } } });
  const s = mk(WS, { textMode: 'realtimeInput' });
  assert.deepEqual(await collect(s.turn('x')), [{ type: 'text', text: 'plain' }]);
  assert.deepEqual(WS.made[0].sent[1], { realtimeInput: { text: 'x' } });
  s.close();
}

// A dropped idle socket: reopened once, the turn resent, earlier exchanges replayed.
{
  const WS = mockWS({ script: happy });
  const s = mk(WS);
  await collect(s.turn('one'));
  WS.made[0].close(1006); // the server went away
  await collect(s.turn('two'));
  assert.equal(WS.made.length, 2);
  assert.ok(WS.made[1].sent[0].setup.historyConfig.initialHistoryInClientContent);
  const replay = WS.made[1].sent[1].clientContent;
  assert.equal(replay.turnComplete, false);
  assert.deepEqual(replay.turns.map((t) => [t.role, t.parts[0].text]), [['user', 'one'], ['model', 'Hello there.']]);
  assert.equal(WS.made[1].sent[2].clientContent.turns[0].parts[0].text, 'two');
  s.close();
}

// A socket that dies before anything of the turn arrives is retried once; one that dies mid-answer is reported.
{
  let n = 0;
  const WS = mockWS({ script: (sock, m) => { if (m.setup) return sock.server({ setupComplete: {} }); if (++n === 1) return sock.close(1011); happy(sock, m); } });
  const s = mk(WS);
  assert.equal((await collect(s.turn('hi'))).filter((e) => e.type === 'text').length, 2);
  assert.equal(WS.made.length, 2);
  s.close();
  const WS2 = mockWS({ script: (sock, m) => { if (m.setup) return sock.server({ setupComplete: {} }); sock.server({ serverContent: { outputTranscription: { text: 'Hel' } } }); sock.close(1011); } });
  const s2 = mk(WS2);
  await assert.rejects(collect(s2.turn('hi')), (e) => e.live && /problem on its side/.test(e.message) && e.got === true);
  assert.equal(WS2.made.length, 1, 'not repeated after part of an answer');
}

// Header refused: an ephemeral token is minted (key in a header, not a URL) and used on the Constrained endpoint.
{
  const calls = [];
  const WS = mockWS({ script: happy, refuse: (sock) => !!sock.opts });
  const fetchImpl = async (url, init) => { calls.push([url, init]); return { ok: true, status: 200, json: async () => ({ name: 'auth_tokens/abc123' }) }; };
  const logs = [], s = mk(WS, { fetchImpl, log: (k, d) => logs.push([k, d]) });
  await collect(s.turn('hi'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://generativelanguage.googleapis.com/v1beta/auth_tokens');
  assert.equal(calls[0][1].headers['x-goog-api-key'], KEY);
  assert.ok(!calls[0][0].includes(KEY));
  assert.equal(WS.made[1].url, `${LIVE_TOKEN_ENDPOINT}?access_token=auth_tokens%2Fabc123`);
  assert.ok(!WS.made[1].url.includes(KEY));
  assert.ok(!JSON.stringify(logs).includes(KEY) && !JSON.stringify(logs).includes('abc123'));
  WS.made.at(-1).close(1006);
  await collect(s.turn('again')); // stays on tokens: no second try with the header
  assert.equal(calls.length, 2);
  assert.ok(WS.made.slice(2).every((w) => w.url.startsWith(LIVE_TOKEN_ENDPOINT)));
  s.close();
}

// Everything refused: a clear message, with no key in it. A rejected key is named as such.
{
  const WS = mockWS({ script: happy, refuse: () => true });
  const s = mk(WS, { fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) });
  await assert.rejects(collect(s.turn('hi')), (e) => e.live && /API key/.test(e.message) && !e.message.includes(KEY));
  const noKey = new GeminiLive({ getKey: async () => null, model: 'gemini-3.8-live', WebSocketImpl: WS });
  await assert.rejects(collect(noKey.turn('hi')), /Add a Gemini API key/);
}

// Server error text carrying the key is scrubbed; a close with a quota reason says so.
assert.equal(closeMessage(1008, 'Quota exceeded').kind, 'limit');
assert.equal(closeMessage(1008, 'API key not valid').kind, 'key');
assert.equal(closeMessage(1000, '').kind, 'closed');
{
  const WS = mockWS({ script: (sock, m) => { if (m.setup) sock.server({ setupComplete: {} }); else sock.server({ error: { message: `bad ${KEY}`, status: 'RESOURCE_EXHAUSTED' } }); } });
  const s = mk(WS);
  await assert.rejects(collect(s.turn('hi')), (e) => /rate limiting/.test(e.message) && !e.message.includes(KEY));
}

// Silence ends a turn with a message; abort stops quietly and closes the socket.
{
  const WS = mockWS({ script: (sock, m) => { if (m.setup) sock.server({ setupComplete: {} }); } });
  const s = mk(WS, { silenceMs: 20 });
  await assert.rejects(collect(s.turn('hi')), /stopped answering/);
  const ac = new AbortController(), s2 = mk(WS);
  setTimeout(() => ac.abort(), 20);
  assert.deepEqual(await collect(s2.turn('hi', { signal: ac.signal })), []);
  assert.equal(WS.made.at(-1).readyState, 3);
}

// Agent-shaped events and playback messages.
{
  const WS = mockWS({ script: happy }), sent = [];
  const chat = createLiveChat({ getKey: async () => KEY, WebSocketImpl: WS });
  const player = livePlayback({ emit: (m) => sent.push(m), stop: () => sent.push({ stop: true }), id: 'gl1' });
  const ev = await collect(liveEvents(chat.session({ model: 'gemini-3.8-live', voice: 'Charon', system: 'a' }), 'hi', { player }));
  assert.deepEqual(ev.map((e) => e.type), ['text_delta', 'text_delta', 'turn_end']);
  player.end();
  assert.equal(sent.filter((m) => m.pcm).length, 2);
  assert.equal(Buffer.from(sent[0].pcm, 'base64').length, 8);
  assert.deepEqual(sent.at(-1), { kind: 'speech', id: 'gl1', end: true });
  assert.equal(chat.session({ model: 'gemini-3.8-live', voice: 'Charon', system: 'changed prompt' }), chat.session({ model: 'gemini-3.8-live', voice: 'Charon', system: 'x' }), 'a new prompt alone does not reconnect');
  const kept = chat.session({ model: 'gemini-3.8-live', voice: 'Charon', system: 'a' }).history.length;
  assert.equal(chat.session({ model: 'gemini-3.8-live', voice: 'Puck', system: 'a' }).history.length, kept, 'a voice change keeps the thread');
  chat.close();
  const bad = await collect(liveEvents({ turn: async function* () { throw Object.assign(new Error('boom'), { live: true }); } }, 'x'));
  assert.equal(bad[0].type, 'error');
}
console.log('geminilive ok');
