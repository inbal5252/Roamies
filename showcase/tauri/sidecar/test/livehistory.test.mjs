// Live conversations saved into the normal chat history, the Live replay rebuilt from it, the transcript events and the
// text-only (muted) playback. Mock WebSocket, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { GeminiLive, liveEvents, livePlayback } from '../geminilive.mjs';
import { historyFrom, isLiveMessage, liveRecorder } from '../livehistory.mjs';
import { forDisk } from '../store.mjs';

function mockWS(script) {
  class WS {
    constructor() { this.sent = []; this.readyState = 0; this.l = {}; queueMicrotask(() => { this.readyState = 1; this.emit('open', {}); }); }
    addEventListener(t, f) { (this.l[t] ??= []).push(f); }
    emit(t, ev) { for (const f of this.l[t] ?? []) f(ev); }
    server(o) { this.emit('message', { data: JSON.stringify(o) }); }
    send(d) { const m = JSON.parse(d); this.sent.push(m); queueMicrotask(() => script(this, m)); }
    close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; this.emit('close', { code, reason: '' }); }
  }
  return WS;
}
const collect = async (it) => { const out = []; for await (const e of it) out.push(e); return out; };
const script = (ws, m) => {
  if (m.setup) return ws.server({ setupComplete: {} });
  if (m.clientContent?.turnComplete || m.realtimeInput?.audioStreamEnd) {
    ws.server({ serverContent: { inputTranscription: { text: 'what time' } } });
    ws.server({ serverContent: { inputTranscription: { text: ' is it' } } });
    ws.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.from([1, 0, 2, 0]).toString('base64') } }] } } });
    ws.server({ serverContent: { outputTranscription: { text: 'It is ' } } });
    ws.server({ serverContent: { outputTranscription: { text: 'noon.' } } });
    ws.server({ serverContent: { turnComplete: true } });
  }
};
const mk = () => new GeminiLive({ getKey: async () => 'k', model: 'gemini-3.8-live', system: 's', WebSocketImpl: mockWS(script) });

// ---- a spoken turn: heard words stream out, the recorder builds the saved messages ----
{
  const s = mk(), sent = [];
  const player = livePlayback({ emit: (m) => sent.push(m), id: 'p1' });
  const rec = liveRecorder(), ev = [];
  await s.audioStart(); s.audioEnd(); // the mock answers the end of the stream
  for await (const e of liveEvents(s, '(Spoken to you live)', { player, audio: true })) { rec.add(e); ev.push(e); }
  assert.deepEqual(ev.filter((e) => e.type === 'live_heard').map((e) => e.text), ['what time', ' is it']);
  assert.ok(sent.some((m) => m.pcm), 'audio played');
  const msgs = rec.messages({ stamp: 'Mon 12:00' });
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant']);
  assert.equal(msgs[0].content, '[Mon 12:00] what time is it');
  assert.equal(msgs[1].content[0].text, 'It is noon.');
  assert.ok(msgs.every(isLiveMessage));
  assert.ok(!JSON.stringify(msgs).includes('"pcm"') && !/base64|inlineData/.test(JSON.stringify(msgs)), 'no audio stored');
  assert.deepEqual(forDisk(msgs), msgs, 'survives forDisk unchanged');
  assert.equal(s.history.at(-1).user, 'what time is it');
}
// ---- muted playback (text-only): nothing reaches the overlay, no speech id, transcript still comes ----
{
  const s = mk(), sent = [];
  const player = livePlayback({ emit: (m) => sent.push(m), id: 'p2', muted: true });
  assert.equal(player.id, null);
  const ev = await collect(liveEvents(s, 'hi', { player }));
  assert.deepEqual(sent, [], 'no audio and no end marker sent');
  assert.equal(ev.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''), 'It is noon.');
  assert.equal(player.heard, false);
}
// ---- tools: calls and result summaries in the normal shape, results shortened, none lost ----
{
  const rec = liveRecorder();
  rec.add({ type: 'tool_call_start', toolCallId: 'c1', name: 'read_file', args: { path: '/x' } });
  rec.add({ type: 'tool_call_start', toolCallId: 'c2', name: 'look', args: {} });
  rec.add({ type: 'tool_call_end', toolCallId: 'c1', result: 'r'.repeat(2000), isError: false });
  rec.add({ type: 'text_delta', text: 'Done.' });
  const m = rec.messages({ typed: 'read it' });
  assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(m[0].content, 'read it');
  assert.deepEqual(m[1].content.map((p) => [p.type, p.name]), [['tool_call', 'read_file'], ['tool_call', 'look']]);
  assert.deepEqual(m[2].content.map((r) => r.toolCallId), m[1].content.map((p) => p.id), 'every call has a result');
  assert.ok(m[2].content[0].content.length < 400);
  assert.equal(m[2].content[1].content, '(no result)');
}
// ---- empty turn saves nothing; a silent reply is still a pair ----
{
  assert.ok(liveRecorder().empty);
  const r = liveRecorder(); r.add({ type: 'live_heard', text: 'hello' });
  assert.equal(r.messages().at(-1).content[0].text, '(no spoken reply)');
}
// ---- the replay is rebuilt from the saved chat, whoever answered ----
{
  const chat = [
    { role: 'user', content: '[Mon, 1 Jan 2026, 9:00:00 AM IST] normal question\n(Attached: nothing)' },
    { role: 'assistant', content: [{ type: 'text', text: 'Reading.' }, { type: 'tool_call', id: 'a', name: 'read_file', args: {} }] },
    { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'a', content: 'x' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Here you go.' }] },
    ...liveRecorder().messages({ typed: 'live one' }).slice(0, 1),
    { role: 'assistant', content: 'plain string reply', provenance: { kind: 'live' } },
    { role: 'user', content: 'cut off', provenance: { kind: 'continuation' } },
  ];
  const h = historyFrom(chat);
  assert.deepEqual(h, [{ user: 'normal question', model: 'Reading. Here you go.' }, { user: 'live one', model: 'plain string reply' }]);
  const many = Array.from({ length: 12 }, (_, i) => [{ role: 'user', content: `q${i}` }, { role: 'assistant', content: [{ type: 'text', text: `a${i}` }] }]).flat();
  assert.equal(historyFrom(many).length, 8);
  assert.equal(historyFrom(many)[0].user, 'q4');
}
// ---- wiring in sidekick.mjs and the panel (source checks, as live.test.mjs does) ----
{
  const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(side, /liveAudio: true/); assert.match(side, /liveTranscript: true/);
  assert.match(side, /muted: config\.liveAudio === false/);
  assert.match(side, /saveLiveTurn\(rec,/);
  assert.match(side, /s\.history = historyFrom\(session\.messages\)/);
  const panel = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');
  assert.match(panel, /act\('liveaudio'\)/); assert.match(panel, /act\('livetranscript'\)/);
}
console.log('livehistory ok');
