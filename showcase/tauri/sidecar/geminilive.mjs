// Gemini Live: a text turn in, the model's own voice out (streamed 24 kHz PCM) plus a transcript for the chat, over the
// Live API's WebSocket (BidiGenerateContent). Only the user's own AI Studio key is used.
// - One socket is kept for the conversation (audio-only Live sessions last about 15 minutes), closed after a few idle
//   minutes. If it has died when the next turn starts, or dies before anything of that turn arrived, it is reopened
//   once and the turn is resent, with the last few exchanges replayed so the model keeps the thread.
// - The key is read by getKey() when connecting, sent in the `x-goog-api-key` header (never in a URL), and kept out of
//   every error message. If the handshake is refused with the header, an ephemeral token is minted over REST
//   (POST /auth_tokens, key in that header) and used as ?access_token on the Constrained endpoint instead.
// - The WebSocket class and fetch are injected (tests use a mock; the default is Node's global WebSocket, which takes
//   { headers } as its second argument).
// Out of scope here: tool calls, microphone input and image/video frames (the Live API takes them; Roamies doesn't send them yet).

export const LIVE_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
// Ephemeral tokens work only on the Constrained endpoint.
export const LIVE_TOKEN_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
export const LIVE_TOKEN_URL = 'https://generativelanguage.googleapis.com/v1beta/auth_tokens';
export const LIVE_RATE = 24000;
export const LIVE_DEFAULT_VOICE = 'Charon';
export const LIVE_MODELS = [
  { id: 'gemini-3.8-live', name: 'Gemini 3.8 Live' },
  { id: 'gemini-3.8-live-extended-thinking', name: 'Gemini 3.8 Live (extended thinking)' },
];
export const isLiveModel = (id) => LIVE_MODELS.some((m) => m.id === id);

// What the model is told on top of the usual prompt: this path has no tools yet.
export const LIVE_NOTE = "You are speaking out loud in a live voice session, so talk like a person: short spoken sentences, no markdown, no lists. You have no tools in this mode (you can't see the screen, open apps or search); if they need one of those, say so and suggest switching to another model.";

const HISTORY_TURNS = 8;
const IDLE_MS = 5 * 60_000;
const CONNECT_MS = 12_000;
const SILENCE_MS = 45_000; // nothing at all from the server during a turn

/** An error the user can be shown as it is (`live: true`); the key never appears in it. */
function liveError(message, extra = {}) { return Object.assign(new Error(message), { live: true, ...extra }); }

/** Close codes and reasons → one short, clear line (the reason is only matched, never shown, so a key can't leak). */
export function closeMessage(code, reason = '') {
  const r = String(reason);
  if (/api key|API_KEY|permission|unauthenticated|PERMISSION_DENIED|UNAUTHENTICATED/i.test(r) || code === 4401 || code === 4403) return { text: "Gemini didn't accept the API key for Live. Check it on the Model page.", kind: 'key' };
  if (/quota|rate|RESOURCE_EXHAUSTED|exhaust/i.test(r) || code === 4429) return { text: 'Gemini Live is rate limiting (the free allowance may be used up for now). Try again in a bit.', kind: 'limit' };
  if (/not found|not supported|unsupported|invalid.*model|model/i.test(r) && code === 1008) return { text: "Gemini Live doesn't offer that model on this key. Pick another model on the Model page.", kind: 'model' };
  if (code === 1008) return { text: 'Gemini Live turned the request down (policy or invalid setting).', kind: 'refused' };
  if (code === 1011 || code === 1013) return { text: 'Gemini Live had a problem on its side. Try again.', kind: 'server' };
  return { text: 'The Gemini Live connection closed.', kind: 'closed' };
}

const sleepless = (t) => { t?.unref?.(); return t; };

// A queue the socket pushes into and a turn pulls from.
class Inbox {
  constructor() { this.items = []; this.waiting = null; }
  push(x) { if (this.waiting) { const w = this.waiting; this.waiting = null; w(x); } else this.items.push(x); }
  next(ms, signal) {
    if (this.items.length) return Promise.resolve(this.items.shift());
    return new Promise((resolve) => {
      const done = (x) => { clearTimeout(t); signal?.removeEventListener('abort', onAbort); resolve(x); };
      const onAbort = () => { this.waiting = null; done({ t: 'abort' }); };
      const t = setTimeout(() => { this.waiting = null; done({ t: 'silence' }); }, ms);
      this.waiting = done;
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

export class GeminiLive {
  /**
   * getKey(): async → the API key (called on every connect; never stored on disk or logged).
   * model, voice, system: the session's setup. log(kind, data): no secrets are ever passed to it.
   * textMode: how a turn's text goes in: 'clientContent' (turns + turnComplete, default) or 'realtimeInput'.
   */
  constructor({ getKey, model, voice = LIVE_DEFAULT_VOICE, system = '', WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch,
    endpoint = LIVE_ENDPOINT, tokenEndpoint = LIVE_TOKEN_ENDPOINT, tokenUrl = LIVE_TOKEN_URL, log = () => {}, textMode = 'clientContent',
    modelPrefix = 'models/', connectMs = CONNECT_MS, silenceMs = SILENCE_MS, idleMs = IDLE_MS }) {
    Object.assign(this, { getKey, model, voice, system, WebSocketImpl, fetchImpl, endpoint, tokenEndpoint, tokenUrl, log, textMode, modelPrefix, connectMs, silenceMs, idleMs });
    this.ws = null; this.inbox = null; this.auth = 'header'; this.key = null; this.history = []; this.idle = null; this.closed = false; this.goAway = false;
  }

  get open() { return !!this.ws && this.ws.readyState === 1 && !this.goAway; }

  // Never lets the key out: it's replaced wherever it shows in a message.
  scrub(s) { const k = this.key; let out = String(s ?? ''); if (k) out = out.split(k).join('[key]'); return out.replace(/access_token=[^&\s"']+/g, 'access_token=[token]'); }

  async mintToken(key, signal) {
    if (typeof this.fetchImpl !== 'function') throw liveError("Couldn't open Gemini Live.");
    const r = await this.fetchImpl(this.tokenUrl, {
      method: 'POST', headers: { 'x-goog-api-key': key, 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ uses: 1, expireTime: new Date(Date.now() + 30 * 60_000).toISOString(), newSessionExpireTime: new Date(Date.now() + 60_000).toISOString() }),
    });
    if (!r.ok) throw liveError(r.status === 400 || r.status === 401 || r.status === 403 ? "Gemini didn't accept the API key for Live. Check it on the Model page." : `Gemini Live couldn't start (error ${r.status}).`, { kind: r.status === 429 ? 'limit' : 'key' });
    const name = (await r.json())?.name;
    if (!name) throw liveError("Gemini Live couldn't start (no token came back).");
    return name;
  }

  // Opens the socket in the given auth mode; resolves when it's open, rejects { handshake: true } if it never opened.
  openSocket(url, headers) {
    return new Promise((resolve, reject) => {
      let ws, opened = false;
      const timer = setTimeout(() => { try { ws?.close(); } catch {} reject(Object.assign(new Error('timeout'), { handshake: true })); }, this.connectMs);
      try { ws = headers ? new this.WebSocketImpl(url, { headers }) : new this.WebSocketImpl(url); } catch (e) { clearTimeout(timer); return reject(Object.assign(e, { handshake: true })); }
      const inbox = new Inbox();
      let chain = Promise.resolve();
      ws.addEventListener('open', () => { opened = true; clearTimeout(timer); this.ws = ws; this.inbox = inbox; resolve(ws); });
      ws.addEventListener('message', (ev) => { chain = chain.then(() => this.onMessage(ev.data, inbox)).catch(() => {}); });
      ws.addEventListener('error', () => { if (!opened) { clearTimeout(timer); reject(Object.assign(new Error('handshake'), { handshake: true })); } });
      ws.addEventListener('close', (ev) => {
        clearTimeout(timer);
        if (!opened) return reject(Object.assign(new Error('handshake'), { handshake: true, code: ev?.code, reason: ev?.reason }));
        if (this.ws === ws) { this.ws = null; }
        chain = chain.then(() => inbox.push({ t: 'close', code: ev?.code, reason: ev?.reason })); // after the messages still being read
      });
    });
  }

  async onMessage(data, inbox) {
    let text = data;
    if (typeof text !== 'string') {
      if (typeof data?.text === 'function') text = await data.text(); // Blob
      else text = Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data).toString('utf8');
    }
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (m.setupComplete) inbox.push({ t: 'setup' });
    if (m.goAway) { this.goAway = true; this.log('live_goaway', { timeLeft: m.goAway.timeLeft }); }
    if (m.error) inbox.push({ t: 'error', message: m.error.message ?? 'error', status: m.error.status });
    const sc = m.serverContent;
    if (!sc) return;
    for (const p of sc.modelTurn?.parts ?? []) {
      const d = p.inlineData;
      if (d?.data && /^audio\//i.test(d.mimeType ?? 'audio/pcm')) {
        const rate = Number(/rate=(\d+)/.exec(d.mimeType ?? '')?.[1]) || LIVE_RATE;
        inbox.push({ t: 'audio', pcm: Buffer.from(d.data, 'base64'), rate });
      } else if (typeof p.text === 'string' && p.text && !p.thought) inbox.push({ t: 'modelText', text: p.text });
    }
    if (sc.outputTranscription?.text) inbox.push({ t: 'text', text: sc.outputTranscription.text });
    if (sc.interrupted) inbox.push({ t: 'end', interrupted: true });
    else if (sc.turnComplete) inbox.push({ t: 'end' });
  }

  setupMessage(replay) {
    return {
      setup: {
        model: `${this.modelPrefix}${this.model}`,
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } } },
        ...(this.system ? { systemInstruction: { parts: [{ text: this.system }] } } : {}),
        outputAudioTranscription: {},
        ...(replay ? { historyConfig: { initialHistoryInClientContent: true } } : {}),
      },
    };
  }

  send(obj) { this.ws.send(JSON.stringify(obj)); }

  // Connects (header auth, then an ephemeral token if the handshake is refused), sends setup and waits for setupComplete.
  async connect(signal) {
    this.closeSocket(); this.goAway = false;
    this.key = await this.getKey();
    if (!this.key) throw liveError('Add a Gemini API key on the Model page to use Gemini Live.', { kind: 'key' });
    try {
      if (this.auth === 'header') await this.openSocket(this.endpoint, { 'x-goog-api-key': this.key });
      else await this.openSocket(`${this.tokenEndpoint}?access_token=${encodeURIComponent(await this.mintToken(this.key, signal))}`);
    } catch (e) {
      if (!e.handshake) throw e;
      if (this.auth === 'header' && !signal?.aborted) {
        // Refused (or unsupported) with the header: log which, then try an ephemeral token.
        this.log('live_auth_fallback', { code: e.code ?? null, reason: this.scrub(e.reason ?? e.message) });
        this.auth = 'token';
        try { await this.openSocket(`${this.tokenEndpoint}?access_token=${encodeURIComponent(await this.mintToken(this.key, signal))}`); }
        catch (e2) { this.auth = 'header'; throw e2.live ? e2 : liveError(this.refusal(e2), { kind: 'connect' }); }
      } else throw liveError(this.refusal(e), { kind: 'connect' });
    }
    const replay = this.history.length > 0;
    this.send(this.setupMessage(replay));
    const first = await this.inbox.next(this.connectMs, signal);
    if (first.t === 'abort') throw Object.assign(new Error('stopped'), { aborted: true });
    if (first.t !== 'setup') throw liveError(first.t === 'close' ? closeMessage(first.code, first.reason).text : first.t === 'error' ? this.errorLine(first) : "Gemini Live didn't answer when starting.", { kind: first.t === 'close' ? closeMessage(first.code, first.reason).kind : 'setup' });
    if (replay) {
      const turns = this.history.flatMap((h) => [{ role: 'user', parts: [{ text: h.user }] }, ...(h.model ? [{ role: 'model', parts: [{ text: h.model }] }] : [])]);
      this.send({ clientContent: { turns, turnComplete: false } });
    }
    this.log('live_open', { model: this.model, auth: this.auth, replay });
  }

  refusal(e) { return e.code || e.reason ? closeMessage(e.code, e.reason).text : "Couldn't reach Gemini Live. Check your internet and the API key."; }
  errorLine(m) { return /api key|permission|unauth/i.test(`${m.message} ${m.status}`) ? closeMessage(1008, 'api key').text : /quota|exhaust|rate/i.test(`${m.message} ${m.status}`) ? closeMessage(0, 'quota').text : 'Gemini Live reported an error.'; }

  closeSocket() {
    clearTimeout(this.idle);
    const ws = this.ws; this.ws = null; this.inbox = null;
    try { ws?.close(1000); } catch {}
  }

  close() { this.closed = true; this.closeSocket(); }

  /**
   * One text turn. Yields { type: 'audio', pcm: Buffer, rate } and { type: 'text', text } as they arrive, and returns after
   * the model's turn is complete. Throws an Error with `live: true` and a message that can be shown as it is.
   */
  async *turn(text, { signal } = {}) {
    clearTimeout(this.idle);
    this.closed = false;
    for (let attempt = 0; ; attempt++) {
      let got = false, transcript = '', modelText = '';
      try {
        if (!this.open) await this.connect(signal);
        const inbox = this.inbox;
        if (this.textMode === 'realtimeInput') this.send({ realtimeInput: { text } });
        else this.send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } });
        for (;;) {
          const it = await inbox.next(this.silenceMs, signal);
          if (it.t === 'abort') { this.closeSocket(); return; }
          if (it.t === 'silence') { this.closeSocket(); throw liveError('Gemini Live stopped answering. Try again.', { kind: 'silence', got }); }
          if (it.t === 'close') { throw Object.assign(liveError(closeMessage(it.code, it.reason).text, { kind: closeMessage(it.code, it.reason).kind, got }), { dropped: true }); }
          if (it.t === 'error') throw liveError(this.errorLine(it), { kind: 'error', got });
          if (it.t === 'audio') { got = true; yield { type: 'audio', pcm: it.pcm, rate: it.rate }; }
          else if (it.t === 'text') { got = true; transcript += it.text; yield { type: 'text', text: it.text }; }
          else if (it.t === 'modelText') { modelText += it.text; } // only used when there's no transcript
          else if (it.t === 'end') break;
        }
        if (!transcript && modelText) yield { type: 'text', text: modelText };
        this.history.push({ user: text, model: transcript || modelText });
        this.history.splice(0, Math.max(0, this.history.length - HISTORY_TURNS));
        this.idle = sleepless(setTimeout(() => this.closeSocket(), this.idleMs));
        return;
      } catch (e) {
        if (e.aborted) return;
        // A stale socket (the server closed it while idle, or asked us to go) fails before anything of this turn arrived:
        // reopen once and resend. Anything later is reported, so a half-spoken answer isn't repeated.
        if (attempt === 0 && !got && !signal?.aborted && (e.dropped || (!e.live && !got))) { this.log('live_retry', { kind: e.kind ?? null }); this.closeSocket(); continue; }
        this.closeSocket();
        const msg = e.live ? e.message : "Couldn't reach Gemini Live. Check your internet and try again.";
        throw liveError(this.scrub(msg), { kind: e.kind ?? 'error', got });
      }
    }
  }
}

/** The one live session for the chat. It is reopened (keeping the recent exchanges) when the model or voice changes; the
 * prompt is read when the socket opens, so a changing prompt (the clock, live state) doesn't reconnect every turn. */
export function createLiveChat(opts) {
  let s = null;
  return {
    session({ model, voice, system }) {
      if (s && (s.model !== model || s.voice !== voice)) { const history = s.history; s.close(); s = new GeminiLive({ ...opts, model, voice, system }); s.history = history; }
      if (!s) s = new GeminiLive({ ...opts, model, voice, system });
      return s;
    },
    close() { s?.close(); s = null; },
  };
}

/** The playback side: the overlay's own { kind: 'speech' } messages (as the speaker sends them). Has the same shape as a
 * spoken reply's voice (id, say, beat, end, abort), so the request code can treat them alike. */
export function livePlayback({ emit, stop, id }) {
  let done = false, heard = false;
  return {
    id,
    say() {}, beat() { return false; },
    get heard() { return heard; },
    pcm(buf, rate = LIVE_RATE) {
      if (done || !buf?.length) return;
      heard = true;
      emit({ kind: 'speech', id, rate, pcm: Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength & ~1).toString('base64') });
    },
    end() { if (done) return; done = true; emit({ kind: 'speech', id, end: true }); },
    abort() { if (done) return; done = true; stop?.(); },
  };
}

/** A Live turn as agent events (text_delta…turn_end, error), so the request loop is the same as for any model. Audio goes
 * to `player` as it arrives. */
export async function* liveEvents(session, text, { player, signal } = {}) {
  try {
    for await (const ev of session.turn(text, { signal })) {
      if (ev.type === 'audio') player?.pcm(ev.pcm, ev.rate);
      else yield { type: 'text_delta', text: ev.text };
    }
  } catch (error) {
    yield { type: 'error', error };
    return;
  }
  yield { type: 'turn_end', stopReason: 'end_turn', usage: {} };
}
