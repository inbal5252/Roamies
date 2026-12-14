// Mission plans: the prompt, the strict parser and the zero-agent gate. Run: npm test
import assert from 'node:assert/strict';
import { PLAN_LIMITS, PlanError, parsePlan, planInput, planPrompt, teamWorthy } from '../plan.mjs';
import { SUBAGENTS } from '../subagents.mjs';

const step = (o = {}) => ({ id: 's1', agent: 'scout', title: 'Find options', brief: 'Find three options.', needs: [], returns: 'answer', criteria: ['Three options named'], review: false, ...o });
const plan = (steps, o = {}) => JSON.stringify({ direct: false, summary: 'Do it', criteria: ['All done'], steps, ...o });
const bad = (text, re, opts) => assert.throws(() => parsePlan(text, opts), (e) => e instanceof PlanError && re.test(e.message), String(re));

// A valid plan parses, with ids, needs and defaults kept
{
  const p = parsePlan(plan([step(), step({ id: 's2', agent: 'builder', title: 'Build it', brief: 'Build the page.', needs: ['s1'], returns: 'files', review: true }), step({ id: 's3', agent: 'writer', needs: ['s1', 's2'] }), step({ id: 's4', agent: 'tidier' })]));
  assert.equal(p.direct, false);
  assert.equal(p.summary, 'Do it');
  assert.deepEqual(p.criteria, ['All done']);
  assert.deepEqual(p.steps.map((s) => s.id), ['s1', 's2', 's3', 's4']);
  assert.deepEqual(p.steps[1].needs, ['s1']);
  assert.equal(p.steps[1].review, true);
  assert.equal(p.steps[0].review, false);
  assert.equal(p.steps[1].returns, 'files');
  const d = parsePlan(plan([step({ returns: undefined })])).steps[0];
  assert.equal(d.returns, 'answer', 'a scout defaults to an answer');
  assert.equal(parsePlan(plan([step({ agent: 'builder', returns: undefined })])).steps[0].returns, 'files');
}

// Rejections
bad(plan([step({ agent: 'wizard' })]), /unknown agent "wizard"/);
bad(plan([step({ agent: 'reviewer' })]), /reviewer/);
bad(plan([step(), step({ title: 'again' })]), /duplicate step id s1/);
bad(plan([step({ id: 'step1' })]), /bad id/);
bad(plan([step({ needs: ['s2'] }), step({ id: 's2' })]), /not an earlier step/);
bad(plan([step({ needs: ['s1'] })]), /not an earlier step/); // itself
bad(plan([step(), step({ id: 's2', needs: ['s3'] }), step({ id: 's3', needs: ['s2'] })]), /not an earlier step/); // a cycle
bad(plan([step({ needs: ['s9'] })]), /not an earlier step/);
bad(plan(Array.from({ length: PLAN_LIMITS.steps + 1 }, (_, i) => step({ id: `s${i + 1}` }))), /too many steps/);
bad(plan(Array.from({ length: 3 }, (_, i) => step({ id: `s${i + 1}` }))), /too many steps/, { maxSteps: 2 });
bad(plan([step({ criteria: [] })]), /at least one criterion/);
bad(plan([step({ criteria: undefined })]), /at least one criterion/);
bad(plan([step({ criteria: ['', '  '] })]), /at least one criterion/);
bad(plan([step({ brief: '  ' })]), /brief is empty/);
bad(plan([step({ returns: 'video' })]), /returns/);
bad('I think you should build a website.', /not valid JSON/);
bad('', /not valid JSON/);
bad('{"direct": false, "steps": []}', /no steps/);
bad(JSON.stringify({ direct: true, summary: 'x', steps: [step()] }), /direct/);
bad('{"steps": "nope"}', /"steps" must be a list/);

// JSON inside a code fence, and with chatter around it, is fine
{
  const body = plan([step()]);
  assert.equal(parsePlan('```json\n' + body + '\n```').steps.length, 1);
  assert.equal(parsePlan('```\n' + body + '\n```').steps.length, 1);
  assert.equal(parsePlan('Here is the plan:\n' + body + '\nHope that helps.').steps.length, 1);
}

// direct: true with no steps is a direct answer
{
  const p = parsePlan('{"direct": true, "summary": "It is 3 pm.", "steps": []}');
  assert.equal(p.direct, true);
  assert.deepEqual(p.steps, []);
  assert.equal(p.summary, 'It is 3 pm.');
}

// Clipping: brief, title, criteria count
{
  const p = parsePlan(plan([step({ brief: 'x'.repeat(PLAN_LIMITS.briefChars + 500), title: 'T'.repeat(200), criteria: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] })]));
  assert.equal(p.steps[0].brief.length, PLAN_LIMITS.briefChars);
  assert.equal(p.steps[0].title.length, 60);
  assert.equal(p.steps[0].criteria.length, PLAN_LIMITS.criteria);
}

// Prompt and input
{
  const sys = planPrompt('Ken', ['scout', 'builder', 'reviewer']);
  assert.match(sys, /JSON only/);
  assert.match(sys, /"direct": true/);
  assert.match(sys, /- scout:/); assert.match(sys, /- builder:/);
  assert.doesNotMatch(sys, /- reviewer:/, 'the reviewer is not offered as a step agent');
  assert.doesNotMatch(sys, /- writer:/, 'only the crew is listed');
  assert.match(planPrompt('Ken', []), /- writer:/, 'no crew given: every step agent');
  const inp = planInput({ objective: 'Build a site', facts: ['Ken runs a dog brand', { text: 'Likes blue' }], workspace: 'Everyday' });
  assert.match(inp, /Objective:\nBuild a site/);
  assert.match(inp, /- Ken runs a dog brand/); assert.match(inp, /- Likes blue/);
  assert.match(inp, /Workspace: Everyday/);
  assert.equal(planInput({ objective: 'x' }), 'Objective:\nx');
}

// The zero-agent gate, using the real helpers and the full crew
{
  const crew = SUBAGENTS.map((s) => ({ ...s }));
  const yes = (t, c = crew) => assert.equal(teamWorthy(t, { crew: c }), true, t);
  const no = (t, c = crew) => assert.equal(teamWorthy(t, { crew: c }), false, t);
  no('what time is it?'); no('thanks'); no('ok'); no('(Reminder: call mum)'); no(''); no('Is it going to rain tomorrow?'); no('tell me a joke');
  yes('Build me a website for my business');
  yes('Research the best standing desks and write a report');
  yes('Start a mission to research laptops and write a report');
  yes('mission: tidy my downloads folder', []);
  yes('Send an agent to look into this', []);
  no('Build me a website for my business', []); // no crew, no "mission", no agent request: not worth a team
}

console.log('plan tests: passed');
