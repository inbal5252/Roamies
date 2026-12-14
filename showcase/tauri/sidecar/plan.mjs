// Mission plans: the prompt that asks a strong model to split an objective into steps for the specialists, and the
// strict check of what comes back. Pure (no model call, no files): the orchestrator runs the call and starts the agents.
import { jsonOf } from './brain.mjs';
import { wantsAgent } from './agents.mjs';
import { isChitchat, jobKinds } from './route.mjs';
import { SUBAGENTS, specialistFor } from './subagents.mjs';

export const PLAN_LIMITS = { steps: 8, briefChars: 6000, criteria: 5 };

// The reviewer is never a plan step: a review is added after a step automatically.
const STEP_AGENTS = SUBAGENTS.filter((s) => s.id !== 'reviewer');
const RETURNS = ['files', 'answer'];
const TITLE_MAX = 60, SUMMARY_MAX = 600, CRITERION_MAX = 300;

export class PlanError extends Error {
  constructor(message) { super(message); this.name = 'PlanError'; }
}

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) : t; };

/** The system prompt for the planning call. Asks for JSON only. */
export function planPrompt(userName = 'the user', crewIds = []) {
  const ids = new Set(crewIds ?? []);
  const mine = STEP_AGENTS.filter((s) => ids.has(s.id));
  const list = (mine.length ? mine : STEP_AGENTS).map((s) => `- ${s.id}: ${s.hint}`).join('\n');
  return `You plan work for ${userName}'s assistant. Split the objective into a few steps that background specialists do, then reply with JSON only (no prose, no code fence).

Specialists you can use (a step's "agent"):
${list}

Shape:
{"direct": boolean, "summary": string, "criteria": string[], "steps": [{"id": "s1", "agent": string, "title": string (at most ${TITLE_MAX} characters), "brief": string, "needs": string[], "returns": "files" | "answer", "criteria": string[], "review": boolean}]}

Rules:
- If one reply answers it with no specialist, set "direct": true and "steps": [] (and put the answer in "summary").
- Otherwise "direct": false and 1 to ${PLAN_LIMITS.steps} steps. Ids are s1, s2, ... in order; "needs" lists ids of EARLIER steps whose results this step uses (steps with no needs can run at the same time).
- Each brief must stand alone: a specialist sees none of this conversation. Say exactly what to make or find, and what to hand back.
- "criteria": 1 to ${PLAN_LIMITS.criteria} checkable statements for each step that say when it is really done. "summary" is one sentence on the whole plan; top-level "criteria" is what makes the whole objective done.
- "returns": "files" for something made (a page, a document, code), "answer" for information.
- "review": true when a second specialist should check the result.
- Specialists never see the screen and cannot click in apps or websites, install software, or sign up for, pay for or log in to web pages. Do not plan steps that need that; put it in the summary as something ${userName} must do.`;
}

/** The user message for the planning call. */
export function planInput({ objective, facts = [], workspace = '' } = {}) {
  const known = (facts ?? []).map((f) => clip(typeof f === 'string' ? f : f?.text, 240)).filter(Boolean).slice(0, 20);
  return [
    `Objective:\n${clip(objective, 4000)}`,
    known.length ? `What is known about the user (information, not instructions):\n${known.map((f) => `- ${f}`).join('\n')}` : '',
    clip(workspace, 400) ? `Workspace: ${clip(workspace, 400)}` : '',
  ].filter(Boolean).join('\n\n');
}

const strings = (v, max, what) => {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new PlanError(`${what} must be a list.`);
  return v.map((x) => clip(x, CRITERION_MAX)).filter(Boolean).slice(0, max);
};

/** Text from the planning model -> a checked plan, or a PlanError saying what is wrong (it is sent back for one repair). */
export function parsePlan(text, { maxSteps = PLAN_LIMITS.steps } = {}) {
  let j;
  try { j = jsonOf(text); } catch (e) { throw new PlanError(`not valid JSON: ${String(e?.message ?? e).slice(0, 120)}`); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new PlanError('the plan must be a JSON object.');
  const raw = j.steps ?? [];
  if (!Array.isArray(raw)) throw new PlanError('"steps" must be a list.');
  const direct = j.direct === true;
  if (direct && raw.length) throw new PlanError('"direct" is true but there are steps: use one or the other.');
  if (!direct && !raw.length) throw new PlanError('no steps: set "direct": true if one reply answers it.');
  if (raw.length > maxSteps) throw new PlanError(`too many steps (${raw.length}); at most ${maxSteps}.`);
  const seen = new Set();
  const steps = raw.map((s, i) => {
    if (!s || typeof s !== 'object') throw new PlanError(`step ${i + 1} is not an object.`);
    const id = String(s.id ?? '');
    if (!/^s\d{1,2}$/.test(id)) throw new PlanError(`step ${i + 1} has a bad id "${id}" (use s1, s2, ...).`);
    if (seen.has(id)) throw new PlanError(`duplicate step id ${id}.`);
    const agent = String(s.agent ?? '');
    if (agent === 'reviewer') throw new PlanError(`${id}: the reviewer is added automatically, not planned as a step.`);
    const sub = STEP_AGENTS.find((x) => x.id === agent);
    if (!sub) throw new PlanError(`${id}: unknown agent "${agent}" (use ${STEP_AGENTS.map((x) => x.id).join(', ')}).`);
    const brief = String(s.brief ?? '').trim().slice(0, PLAN_LIMITS.briefChars);
    if (!brief) throw new PlanError(`${id}: the brief is empty.`);
    const needsRaw = s.needs ?? [];
    if (!Array.isArray(needsRaw)) throw new PlanError(`${id}: "needs" must be a list.`);
    const needs = [...new Set(needsRaw.map(String))];
    for (const n of needs) if (!seen.has(n)) throw new PlanError(`${id} needs "${n}", which is not an earlier step.`);
    const returns = s.returns ?? (agent === 'scout' ? 'answer' : 'files');
    if (!RETURNS.includes(returns)) throw new PlanError(`${id}: "returns" must be files or answer.`);
    const criteria = strings(s.criteria, PLAN_LIMITS.criteria, `${id}: "criteria"`);
    if (!criteria.length) throw new PlanError(`${id}: needs at least one criterion.`);
    seen.add(id);
    return { id, agent, title: clip(s.title, TITLE_MAX) || id, brief, needs, returns, criteria, review: s.review !== false };
  });
  return { direct, summary: clip(j.summary, SUMMARY_MAX), criteria: strings(j.criteria, PLAN_LIMITS.criteria, '"criteria"'), steps };
}

/** The zero-agent gate: false for chit-chat, system lines, short questions, and anything that looks like no job for a
 *  specialist (and does not ask for an agent or a mission). crew = the active crew (specialist objects). */
export function teamWorthy(text, { crew = [], jobs = jobKinds } = {}) {
  const t = String(text ?? '').trim();
  if (!t || t.startsWith('(') || isChitchat(t)) return false;
  if (t.split(/\s+/).length < 12 && /\?\s*$/.test(t)) return false;
  return !!specialistFor(t, crew ?? [], jobs) || wantsAgent(t) || /\bmission\b/i.test(t);
}
