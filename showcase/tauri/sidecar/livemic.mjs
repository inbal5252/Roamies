// The owner's voice straight into Gemini Live (no dictation): while a Live model is the chat model and the voice helper
// is in PCM mode, the helper sends the mic as 16 kHz 16-bit mono chunks ({ type: 'pcm', data: base64 }) for as long as a
// take is open (talk keys held, or a hands-free listen), then { type: 'pcm_end', spoke }. The talk keys stay the gate;
// the server's activity detection decides what counts as speech. This controller sits between the helper's messages and
// the Live session; sidekick.mjs starts the answering turn through `startTurn`.
// Chunks that arrive while the socket is still opening are kept (at most MAX_BUFFERED bytes, ~10 s) and sent in order.

export const AUDIO_TURN_TEXT = '(Spoken to you live: you heard them directly.)';
const MAX_BUFFERED = 16000 * 2 * 10;

export function createLiveMic({ session, active, startTurn, log = () => {} }) {
  let open = false, ready = null, buffered = [], size = 0, took = 0;
  const drop = () => { buffered = []; size = 0; };
  const flush = (s) => { for (const b of buffered) s.sendAudio(b); drop(); };
  return {
    get open() { return open; },
    /** A take began (voice_state listening). */
    begin() {
      if (open || !active()) return;
      const s = session();
      if (!s) return;
      open = true; took = 0; drop();
      ready = s.audioStart().then(() => { if (open) flush(s); }).catch((e) => { log('live_mic_error', { kind: e?.kind ?? null }); open = false; drop(); });
    },
    /** One chunk from the helper. */
    chunk(b64) {
      if (!open || typeof b64 !== 'string' || !b64) return;
      const buf = Buffer.from(b64, 'base64');
      took += buf.length;
      const s = session();
      if (s && s.open && !buffered.length && s.sendAudio(buf)) return;
      if (size + buf.length > MAX_BUFFERED) return;
      buffered.push(buf); size += buf.length;
    },
    /** The take is over. `spoke`: the helper heard a voice. A silent take sends nothing on to the model. */
    async end({ spoke = true } = {}) {
      if (!open) return false;
      await ready;
      const s = session();
      open = false;
      if (!s) { drop(); return false; }
      flush(s);
      s.audioEnd();
      log('live_mic', { bytes: took, spoke });
      if (!spoke || took < 3200) return false; // under 0.1 s: nothing to answer
      startTurn();
      return true;
    },
    /** Esc or a cancelled take: what was streamed is thrown away (a fresh socket resumes the conversation). */
    cancel() {
      if (!open) return;
      open = false; drop();
      session()?.discardAudio();
    },
  };
}
