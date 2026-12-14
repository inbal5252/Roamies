// Gemini Live offers the same tools as the normal chat agent, and every call still goes through the same tool.execute
// path and safety layer (no network: tools are the real ones, the server is not involved). Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'roamies-liveparity-')));
process.env.HOME = process.env.USERPROFILE = tmp;
process.env.ROAMIES_DATA_DIR = path.join(tmp, 'data');
const { createTools } = await import('../tools.mjs');
const { createAgents, holdAfterLaunch } = await import('../agents.mjs');
const { createMcpTools } = await import('../mcp.mjs');
const { checkMcpCall, isYes, checkRead, checkWrite, checkOpen } = await import('../safety.mjs');
const { LIVE_EXCLUDED, LIVE_PRIORITY, MAX_DECLARATIONS, liveDeclarations, runLiveTool } = await import('../livetools.mjs');

const noop = async () => {};
const asked = [];
let answers = [];
const ask = async (o) => { asked.push(o); return answers.length ? answers.shift() : null; };
let allow = true, skip = false;
const jobsChanged = [];
const coach = { start: () => 'started', stop: () => 'stopped', wait: () => 'waiting', on: false };
const made = createTools({
  allowActions: () => allow, skipAllow: () => skip, ui: () => {}, ask, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Ken', workdir: tmp,
  focus: { start: () => {}, stop: () => {} }, jobs: { changed: (j) => jobsChanged.push(j.id), run: () => {} }, skills: { changed: () => {}, used: () => {} }, coach,
});
const { tools } = made;
// Agents (the subagent/delegation tools): a fake process stands in for the worker.
const forked = [];
const agents = createAgents({
  fork: () => { const c = new EventEmitter(); c.send = () => true; c.kill = () => {}; c.pid = 1; c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); forked.push(c); return c; },
  root: path.join(tmp, 'Roamies', 'Agents'), userName: 'Ken', home: tmp, runner: '/nonexistent/agentrun.mjs', safety: { checkRead, checkWrite, checkOpen }, ui: () => {},
  config: { model: async () => ({ provider: 'anthropic', model: 'fake', route: 'api' }), creds: async () => ({}), allowActions: () => allow, image: () => null, open: async () => {}, reveal: async () => {} },
});
tools.push(...agents.tools);
// Connections: a fake server with a read tool and a "send" tool (always-ask tier).
const calls = [];
const mcp = {
  has: () => true, status: () => [],
  tools: async (s) => [{ name: 'list_unread', description: 'x', schema: {}, annotations: { readOnlyHint: true } }, { name: 'send_email', description: 'x', schema: {}, annotations: {} }],
  tool: async (s, n) => ({ annotations: n === 'list_unread' ? { readOnlyHint: true } : {}, execute: async (a) => { calls.push([s, n, a]); return `${n} ran`; } }),
};
tools.push(...createMcpTools({ mcp, ask, isYes, userName: 'Ken', checkCall: checkMcpCall, openUrl: noop, allowActions: () => allow, skipAllow: () => skip, trusted: () => false }));
tools.push({ name: 'about_roamies', description: 'manual', parameters: z.object({}), execute: async () => 'manual' });
let req = 1;
holdAfterLaunch(tools, () => req);

// ---- declarations: the full set the chat agent has, nothing but the chat's tool-search proxy left out ----
const decl = () => liveDeclarations(tools)[0].functionDeclarations;
const names = decl().map((d) => d.name);
for (const n of ['write_file', 'run_command', 'draw', 'show_list', 'schedule_job', 'update_job', 'list_jobs', 'use_skill', 'install_skill', 'save_skill', 'forget_skill',
  'remember_fact', 'forget_fact', 'guide_start', 'guide_stop', 'guide_wait', 'send_agent', 'tell_agent', 'stop_agent', 'answer_agent', 'agent_report',
  'add_connection', 'remove_connection', 'connection_tools', 'use_connection', 'plan_steps', 'pin_avatar', 'start_focus', 'stop_focus', 'about_roamies', 'read_file', 'look', 'take_screenshot']) {
  assert.ok(names.includes(n), `${n} is offered to Live`);
}
assert.deepEqual(names.filter((n) => !tools.some((t) => t.name === n)), []);
assert.equal(names.length, tools.length, 'every tool the chat has is declared');
assert.ok(LIVE_EXCLUDED.has('load_tools'));
assert.equal(liveDeclarations([{ name: 'load_tools', description: '', parameters: z.object({}), execute: noop }]).length, 0, 'the tool-search proxy is not declared');
assert.ok(names.length <= MAX_DECLARATIONS);
const draw = decl().find((d) => d.name === 'draw');
assert.ok(draw.description.length > 3500 && draw.description.length === tools.find((t) => t.name === 'draw').description.length, "draw's description arrives whole");
assert.ok(draw.parameters.properties.beats, 'draw keeps its beats schema');
assert.ok(!/"(additionalProperties|\$schema|\$ref|default)"/.test(JSON.stringify(decl())), 'only the Gemini schema subset');
// A tool with a union of ways to call it still declares (first branch stands in); a schema over the cap loses nested descriptions only.
{
  const wide = z.object({ a: z.object({ b: z.string().describe('x'.repeat(40)) }).describe('top') });
  const props = {}; for (let i = 0; i < 400; i++) props[`p${i}`] = z.string().describe('d'.repeat(60));
  const big = [{ name: 'big', description: 'd', parameters: z.object({ ...props, wide: wide }), execute: noop }];
  const d = liveDeclarations(big)[0].functionDeclarations[0];
  assert.ok(JSON.stringify(d.parameters).length < 40_000);
  assert.equal(d.parameters.properties.p0.description, undefined, 'nested descriptions dropped over the cap');
  assert.equal(Object.keys(d.parameters.properties).length, 401, 'no property is dropped');
}
// Too many tools: the highest-priority ones are kept, the rest (new tools) dropped last-registered first.
{
  const many = [...LIVE_PRIORITY.slice(0, 5).reverse().map((name) => ({ name, description: '', parameters: z.object({}), execute: noop })),
    ...Array.from({ length: 10 }, (_, i) => ({ name: `new_tool_${i}`, description: '', parameters: z.object({}), execute: noop }))];
  const kept = liveDeclarations(many, { max: 7 })[0].functionDeclarations.map((d) => d.name);
  assert.deepEqual(kept, [...LIVE_PRIORITY.slice(0, 5), 'new_tool_0', 'new_tool_1']);
  assert.equal(LIVE_PRIORITY.indexOf('read_file') < LIVE_PRIORITY.indexOf('forget_skill'), true);
}

const run = (name, args = {}, opts) => runLiveTool(tools, { id: `c-${name}`, name, args }, opts);

// ---- the safety layer still decides: BLOCK stays BLOCK, and nothing is asked first ----
asked.length = 0;
for (const [name, args, why] of [
  ['write_file', { path: '~/.ssh/id_rsa', content: 'x' }, /protected|Blocked/i],
  ['write_file', { path: '/etc/hosts', content: 'x' }, /home folder|Blocked|protected/i],
  ['read_file', { path: '~/.ssh/id_rsa' }, /Blocked for safety/],
  ['run_command', { command: 'sudo ls' }, /Blocked for safety|sudo/i],
  ['run_command', { command: 'rm -rf ~' }, /Blocked for safety|never|whole folder/i],
  ['run_command', { command: 'cat ~/.ssh/id_rsa' }, /Blocked for safety|passwords or keys/i],
]) {
  const r = await run(name, args);
  assert.equal(r.isError, true, `${name} ${JSON.stringify(args)} stays refused`);
  assert.match(r.text, why);
}
assert.equal(asked.length, 0, 'a blocked call never reaches the owner as a question');
assert.ok(!fs.existsSync(path.join(tmp, '.ssh')), 'nothing was written');

// ---- switched-off actions are still off; on, the normal ask flow applies ----
allow = false;
let r = await run('write_file', { path: '~/note.txt', content: 'hi' });
assert.equal(r.isError, true); assert.match(r.text, /switched off|Allow File Edits/i);
r = await run('run_command', { command: 'echo hi' });
assert.equal(r.isError, true);
allow = true;
asked.length = 0; answers = [];
r = await run('write_file', { path: '~/note.txt', content: 'hi' });
assert.equal(r.isError, false, r.text);
assert.equal(asked.length, 0, 'a new file is written without asking, as in chat');
assert.equal(fs.readFileSync(path.join(tmp, 'note.txt'), 'utf8'), 'hi');
answers = [null]; // an overwrite asks; no answer means no
r = await run('write_file', { path: '~/note.txt', content: 'changed' });
assert.equal(r.isError, true); assert.equal(asked.length, 1, 'overwriting asks');
assert.equal(fs.readFileSync(path.join(tmp, 'note.txt'), 'utf8'), 'hi', 'no yes, no change');
answers = ['yes'];
r = await run('write_file', { path: '~/note.txt', content: 'changed' });
assert.equal(r.isError, false, r.text); assert.equal(fs.readFileSync(path.join(tmp, 'note.txt'), 'utf8'), 'changed');
asked.length = 0;
r = await run('run_command', { command: 'echo parity' });
assert.match(r.text, /parity/); assert.equal(asked.length, 0, 'a safe command runs without asking, as in chat');
answers = [null];
r = await run('run_command', { command: 'touch zzz' });
assert.equal(r.isError, true); assert.equal(fs.existsSync(path.join(tmp, 'zzz')), false, 'an unanswered ask runs nothing');

// ---- connections: the always-ask tier asks even with Allow prompts skipped, and only the owner's yes counts ----
skip = true;
asked.length = 0; calls.length = 0;
r = await run('use_connection', { server: 'mail', tool: 'list_unread', args: '{}' });
assert.equal(r.text, 'list_unread ran'); assert.equal(asked.length, 0, 'a read-only tool runs');
answers = [null];
r = await run('use_connection', { server: 'mail', tool: 'send_email', args: '{"to":"a"}' });
assert.equal(r.isError, true); assert.equal(asked.length, 1); assert.equal(asked[0].always, true, 'marked always-ask (voiceable)'); assert.deepEqual(asked[0].choices, ['Allow', "Don't allow"]);
assert.equal(calls.length, 1, 'send_email did not run');
answers = ['yes'];
r = await run('use_connection', { server: 'mail', tool: 'send_email', args: '{"to":"a"}' });
assert.equal(r.text, 'send_email ran'); assert.equal(calls.length, 2);
// The ask is cancellable by the Live turn's abort signal, like in chat.
{
  const ctl = new AbortController();
  const hang = []; const slowAsk = (o, sig) => new Promise((res) => { hang.push(o); sig?.addEventListener('abort', () => res(null)); });
  const T = createMcpTools({ mcp, ask: slowAsk, isYes, userName: 'Ken', checkCall: checkMcpCall, openUrl: noop, allowActions: () => true, skipAllow: () => true, trusted: () => false });
  const p = runLiveTool(T, { id: 'x', name: 'use_connection', args: { server: 'mail', tool: 'send_email', args: '{}' } }, { signal: ctl.signal });
  await new Promise((res) => setTimeout(res, 20)); ctl.abort();
  assert.equal((await p).text, 'Stopped.'); assert.equal(hang.length, 1);
}
skip = false;
const connAdd = await run('add_connection', { name: 'x', command: 'sudo', args: ['ls'] });
assert.equal(connAdd.isError, true, 'a blocked server is refused through the same check');

// ---- jobs, agents, guide, memory and skills run through the normal tools ----
r = await run('schedule_job', { title: 'Morning news', brief: 'Read the news and report.', due: 'in 10m' });
assert.equal(r.isError, false, r.text); assert.match(r.text, /Scheduled/); assert.equal(jobsChanged.length, 1);
r = await run('list_jobs'); assert.match(r.text, /Morning news/);
r = await run('send_agent', { title: 'Logo', brief: 'Make a logo for Woof Co.', type: 'maker' });
assert.equal(r.isError, false, r.text); assert.match(r.text, /Started/); assert.equal(forked.length, 1);
assert.match((await run('stop_agent', { id: 'zz' })).text, /Not done/, 'holdAfterLaunch still applies');
req++; // the next request
r = await run('guide_start', { goal: 'set up mail' }); assert.equal(r.isError, false, r.text);
r = await run('guide_stop'); assert.equal(r.isError, false, r.text);
r = await run('remember_fact', { text: 'Ken likes oat milk' }); assert.equal(r.isError, false, r.text);
r = await run('remember_fact', { text: 'Their password is hunter2 and card number 4111 1111 1111 1111' }); assert.equal(r.isError, true, 'the fact filter (checkFact) still refuses secrets');
r = await run('save_skill', { name: 'Tidy desktop', description: 'tidy my desktop', steps: '1. list files\n2. move them' });
assert.equal(r.isError, false, r.text);
r = await run('use_skill', { name: 'Tidy desktop' }); assert.equal(r.isError, false, r.text);
r = await run('show_list'); assert.equal(r.isError, false, r.text);

// ---- sequential tools do not overlap, even when Live sends several calls at once ----
{
  let live = 0, peak = 0;
  const seq = (name) => ({ name, description: '', parameters: z.object({}), executionMode: 'sequential', execute: async () => { peak = Math.max(peak, ++live); await new Promise((res) => setTimeout(res, 15)); live--; return 'ok'; } });
  const par = { name: 'par', description: '', parameters: z.object({}), execute: async () => 'p' };
  const set = [seq('a'), seq('b'), par];
  const out = await Promise.all([runLiveTool(set, { id: '1', name: 'a' }), runLiveTool(set, { id: '2', name: 'b' }), runLiveTool(set, { id: '3', name: 'par' })]);
  assert.deepEqual(out.map((x) => x.text), ['ok', 'ok', 'p']); assert.equal(peak, 1);
}
// A tool that is not in the list (or is the excluded proxy) is not run.
assert.match((await run('load_tools', { names: ['draw'] })).text, /no tool called/);
assert.match((await run('nonexistent')).text, /no tool called/);

// ---- tool-result images still go out as frames (not in the response text) ----
{
  const pic = [{ name: 'take_screenshot', description: '', parameters: z.object({}), execute: async () => ({ content: [{ type: 'text', text: 'Screenshot.' }, { type: 'image', mediaType: 'image/jpeg', data: 'QUJD' }] }) }];
  const x = await runLiveTool(pic, { id: 's', name: 'take_screenshot' });
  assert.deepEqual(x.images, [{ mimeType: 'image/jpeg', data: 'QUJD' }]); assert.ok(!x.text.includes('QUJD') && /live video/.test(x.text));
}
console.log('liveparity ok');
