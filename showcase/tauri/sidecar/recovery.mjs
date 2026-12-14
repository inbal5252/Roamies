// Recovery: what a failed (or timed-out, or refused-to-start) mission agent means, and what to do about it next. Pure:
// text in, a report and an action out. The orchestrator carries the action out. Reason strings match agents.mjs
// (check(), start(), onMessage, finish()), agentrun.mjs (end()) and mcp.mjs ("<user> said no, so ...").
import { limitFrom } from './limits.mjs';

// A step gets at most this many attempts; in practice one retry OR one new-approach attempt (see nextAction).
export const MAX_ATTEMPTS = 3;

const RULES = [
  // [pattern, kind, retry, switch, line(label)]
  [/already working|at once is the most/i, 'busy', false, false, () => 'All three agent slots are busy right now, so the next step has to wait.'],
  [/stopped by you|mission stopped|roamies closed/i, 'stopped', false, false, (w) => `${w} was stopped, so I stopped here.`],
  [/\bsaid no\b|\bwon't be run\b|\bdeclined\b/i, 'refused', false, false, (w) => `${w} needed an action that was not allowed, so this step is not done.`],
  [/froze|no heartbeat/i, 'transient', true, false, (w) => `${w} froze and I could not finish this step.`],
  [/crashed/i, 'transient', true, false, (w) => `${w} crashed and I could not finish this step.`],
  [/got stuck|stuck/i, 'timeout', false, true, (w) => `${w} got stuck and I could not finish this step.`],
  [/30 minutes|timed out|took longer/i, 'timeout', false, true, (w) => `${w} ran out of time and I could not finish this step.`],
  [/used all its \d+ turns|\bturns\b/i, 'turns', false, true, (w) => `${w} used up all its turns without finishing this step.`],
  [/ended without a result/i, 'no_result', false, true, (w) => `${w} ended without handing anything back, so this step is not done.`],
];

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** An agent end ({state, reason, label?}) or a start failure ({startError}) -> { kind, retry, switch, reason, userLine }.
 *  kind: transient | timeout | limit | refused | turns | no_result | stopped | busy | unknown. Never throws. */
export function classifyFailure(end) {
  const e = end && typeof end === 'object' ? end : {};
  const startError = e.startError != null ? String(e.startError?.message ?? e.startError) : null;
  const reason = String(startError ?? e.reason ?? '').trim();
  const who = cap(String(e.label ?? 'the agent').trim() || 'the agent');
  const mk = (kind, retry, sw, userLine) => ({ kind, retry, switch: sw, reason, userLine });
  if (!startError && e.state === 'timeout') return mk('timeout', false, true, RULES[6][4](who));
  for (const [re, kind, retry, sw, line] of RULES) if (re.test(reason)) return mk(kind, retry, sw, line(who));
  if (!startError && e.state === 'stopped') return mk('stopped', false, false, RULES[1][4](who));
  // Anything else: is it a platform limit, a sign-in problem or an outage? (limitFrom reads message-only errors too.)
  const lim = reason ? limitFrom(new Error(reason)) : null;
  if (lim) {
    // An overloaded or unreachable platform often clears up: retry once. A quota or sign-in problem will not.
    if (lim.kind === 'busy' || lim.kind === 'down') return mk('transient', true, false, `${who}'s model was ${lim.kind === 'busy' ? 'overloaded' : 'unreachable'} and I could not finish this step.`);
    const why = { limit: 'reached its usage limit', credit: 'is out of credit', auth: "has a sign-in or key that isn't working", missing: "is not available on the account" }[lim.kind] ?? 'is unavailable';
    return mk('limit', false, false, `The model for ${who.toLowerCase()} ${why}, so this step could not be finished.`);
  }
  // A start that failed for another reason cannot be fixed by trying again; an agent that failed for an unknown reason gets one retry.
  if (startError) return mk('unknown', false, false, `${who} could not start this step${reason ? `: ${reason.slice(0, 120)}` : ''}.`);
  return mk('unknown', true, false, `${who} did not finish this step${reason ? ` (${reason.slice(0, 120)})` : ''}.`);
}

/** What next, given the report and how many attempts the step has used (the one that just failed counts):
 *  'retry' (same brief) | 'switch' (a new approach) | 'wait' (for a free slot) | 'halt' | 'give_up'. */
export function nextAction(report, attempts, { max = MAX_ATTEMPTS } = {}) {
  if (!report || typeof report !== 'object') return 'give_up';
  if (report.kind === 'stopped') return 'halt';
  if (report.kind === 'busy') return 'wait';
  const n = Math.max(1, Number(attempts) || 0);
  if (n >= max) return 'give_up';
  if (n >= 2) return 'give_up'; // one retry or one new approach, not both
  if (report.retry) return 'retry';
  if (report.switch) return 'switch';
  return 'give_up';
}
