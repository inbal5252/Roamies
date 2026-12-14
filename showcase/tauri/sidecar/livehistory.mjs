// Gemini Live conversations in the normal chat history (session.messages), so they persist, show in the panel's chat
// list and survive switching models; and the other way round: the Live session's replay history is rebuilt from the
// saved messages, so Live knows what a normal model said in between.
// - Same shapes the normal chat stores: user text, assistant text parts, tool_call parts and a tool message of tool_result
//   parts (a short summary of each result). No audio and no image bytes are ever stored.
// - Every message written here carries `provenance: { kind: 'live' }` so it can be told apart (isUserRequest only treats
//   'continuation' specially, so these are ordinary requests to everything else).
import { isUserRequest } from './store.mjs';

export const LIVE_KIND = 'live';
export const isLiveMessage = (m) => m?.provenance?.kind === LIVE_KIND;
export const RESULT_CHARS = 300;
const NO_REPLY = '(no spoken reply)';
const mark = { provenance: { kind: LIVE_KIND } };
const short = (s) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > RESULT_CHARS ? `${t.slice(0, RESULT_CHARS)}…` : t; };

/** Collects one Live turn from the agent events liveEvents() yields (text_delta, live_heard, tool_call_start/end). */
export function liveRecorder() {
  let heard = '', reply = '';
  const calls = new Map(); // id → { name, args, result?, isError? }
  return {
    add(e) {
      if (e.type === 'text_delta') reply += e.text ?? '';
      else if (e.type === 'live_heard') heard += e.text ?? '';
      else if (e.type === 'tool_call_start') calls.set(e.toolCallId, { name: e.name, args: e.args ?? {} });
      else if (e.type === 'tool_call_end') { const c = calls.get(e.toolCallId); if (c) Object.assign(c, { result: short(e.result), isError: !!e.isError }); }
    },
    get heard() { return heard.trim(); },
    get reply() { return reply.trim(); },
    get empty() { return !heard.trim() && !reply.trim() && !calls.size; },
    /** The messages for the history. `typed` is the owner's typed words (a spoken turn uses what the server heard). */
    messages({ typed = '', stamp = '' } = {}) {
      const said = (typed || heard).trim() || '(spoken)';
      const out = [{ role: 'user', content: `${stamp ? `[${stamp}] ` : ''}${said}`, ...mark }];
      if (calls.size) {
        const list = [...calls].map(([id, c]) => ({ id: `live-${id}`, ...c }));
        out.push({ role: 'assistant', content: list.map((c) => ({ type: 'tool_call', id: c.id, name: c.name, args: c.args })), ...mark });
        out.push({ role: 'tool', content: list.map((c) => ({ type: 'tool_result', toolCallId: c.id, content: c.result ?? '(no result)', ...(c.isError ? { isError: true } : {}) })), ...mark });
      }
      out.push({ role: 'assistant', content: [{ type: 'text', text: reply.trim() || NO_REPLY }], ...mark });
      return out;
    },
  };
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p?.type === 'text').map((p) => p.text ?? '').join('') : '');
const unstamp = (t) => t.replace(/^\s*\[[^\]\n]{4,80}\]\s*/, '').replace(/\n\([^)\n]*\)\s*$/, '').trim();

/** The last `n` exchanges of the saved chat as Live's replay history: [{ user, model }], whoever answered them. */
export function historyFrom(messages, n = 8) {
  const out = [];
  let cur = null;
  for (const m of messages ?? []) {
    if (m.role === 'user' && isUserRequest(m)) {
      const user = unstamp(textOf(m.content));
      if (!user) continue;
      cur = { user, model: '' }; out.push(cur);
    } else if (m.role === 'assistant' && cur) {
      const t = textOf(m.content).trim();
      if (t && t !== NO_REPLY) cur.model = cur.model ? `${cur.model} ${t}` : t;
    }
  }
  return out.slice(-n);
}
