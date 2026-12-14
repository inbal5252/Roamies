// Workspaces: separate working contexts (everyday, coding, research, projects), their prompt text, spoken switching and scoped memory. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'roamies-workspaces-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.ROAMIES_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const DATA = path.join(TMP, 'Roamies', 'Data');
fs.mkdirSync(DATA, { recursive: true });
// A memory file from before workspaces: its facts have no `ws`.
fs.writeFileSync(path.join(DATA, 'memory.json'), JSON.stringify({ version: 1, commitments: [], facts: [{ id: 'f_legacy', text: 'Legacy fact about tea', createdAt: 1 }] }));
const S = await import('../store.mjs');
let n = 0;
const load = () => import(`../workspaces.mjs?run=${n++}`);
let W = await load();

// 1) Default: everyday, no addendum.
assert.equal(W.activeId(), 'everyday');
assert.equal(W.getActive().id, 'everyday');
assert.equal(W.promptAddendum(), '');
assert.deepEqual(W.listWorkspaces().map((w) => w.id), ['everyday', 'coding', 'research', 'projects']);
assert.equal(W.listWorkspaces().find((w) => w.id === 'everyday').addendum, '');
for (const w of W.listWorkspaces()) assert.equal(w.folder, null);

// 7) onChange: once per real change, not for the active one.
const seen = [];
const off = W.onChange((w) => seen.push(w.id));
W.switchTo('everyday');
assert.deepEqual(seen, [], 'already active: no event');
W.switchTo('research');
assert.deepEqual(seen, ['research']);
W.switchTo('Research');
assert.deepEqual(seen, ['research'], 'same one again: no event');
off();
W.switchTo('everyday');
assert.deepEqual(seen, ['research'], 'unsubscribed');
W.onChange(() => { throw new Error('a bad listener'); });
W.switchTo('coding'); W.switchTo('everyday'); // a throwing listener never breaks a switch

// 2) Switching changes the addendum and names the workspace.
W.switchTo('research');
const a = W.promptAddendum();
assert.match(a, /^Current workspace: Research\./);
assert.ok(a.length > 40);
assert.notEqual(a, '');
W.switchTo('coding');
assert.match(W.promptAddendum(), /^Current workspace: Coding\./);
assert.notEqual(W.promptAddendum(), a);
assert.doesNotMatch(W.promptAddendum(), /Project folder:/, 'no folder line when none is set');

// 3) Spoken names, any case; unknown ones say what is valid.
assert.equal(W.switchTo('  RESEARCH ').id, 'research');
assert.equal(W.switchTo('Project Management').id, 'projects');
assert.equal(W.switchTo('everyday assistance').id, 'everyday');
assert.equal(W.switchTo('Coding').id, 'coding');
assert.throws(() => W.switchTo('gardening'), (e) => e instanceof Error && /gardening/.test(e.message) && /Everyday, Coding, Research, Projects/.test(e.message));
assert.throws(() => W.switchTo(''), /Everyday/);
assert.equal(W.activeId(), 'coding', 'a failed switch changes nothing');

// 4) Survives a restart: active workspace and folders.
W.setFolder('coding', '/Users/me/dev/app');
assert.match(W.promptAddendum(), /Project folder: \/Users\/me\/dev\/app/);
W.switchTo('research');
await S.flushWrites();
W = await load();
assert.equal(W.activeId(), 'research');
assert.equal(W.listWorkspaces().find((w) => w.id === 'coding').folder, '/Users/me/dev/app');
W.setFolder('coding', null);
assert.equal(W.listWorkspaces().find((w) => w.id === 'coding').folder, null);
W.setFolder('coding', '/Users/me/dev/app');
assert.throws(() => W.setFolder('nope', '/x'), /nope/);
await S.flushWrites();
// An unknown stored id falls back to everyday.
fs.writeFileSync(path.join(DATA, 'workspaces.json'), JSON.stringify({ active: 'gone', folders: { coding: '/keep' } }));
W = await load();
assert.equal(W.activeId(), 'everyday');
assert.equal(W.listWorkspaces().find((w) => w.id === 'coding').folder, '/keep');

// 8) A corrupt file falls back to everyday without throwing.
fs.writeFileSync(path.join(DATA, 'workspaces.json'), '{ not json');
W = await load();
assert.equal(W.activeId(), 'everyday');
assert.equal(W.promptAddendum(), '');
fs.writeFileSync(path.join(DATA, 'workspaces.json'), '[1,2]');
W = await load();
assert.equal(W.activeId(), 'everyday');
W.switchTo('coding'); // and it still saves afterwards
await S.flushWrites();
assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, 'workspaces.json'), 'utf8')).active, 'coding');

// 5) Memory scope.
{
  const ids = (ws) => S.pickFacts('', 40, ws === undefined ? undefined : { ws }).map((f) => f.text);
  const c = await S.addFact('Uses pnpm in the app repo', { ws: 'coding' });
  assert.equal(c.ws, 'coding');
  const g = await S.addFact('Likes oat milk', { ws: 'everyday' });
  assert.equal('ws' in g, false, 'everyday facts are global');
  const g2 = await S.addFact('Lives in Lisbon');
  assert.equal('ws' in g2, false);
  assert.ok(ids('coding').includes('Uses pnpm in the app repo'));
  assert.ok(!ids('research').includes('Uses pnpm in the app repo'), 'never another workspace\'s');
  assert.ok(!ids('everyday').includes('Uses pnpm in the app repo'));
  assert.ok(!ids().includes('Uses pnpm in the app repo'), 'no options: global only');
  for (const ws of ['coding', 'research', 'everyday', 'projects', undefined]) {
    assert.ok(ids(ws).includes('Legacy fact about tea'), `legacy fact is global (${ws})`);
    assert.ok(ids(ws).includes('Likes oat milk') && ids(ws).includes('Lives in Lisbon'));
  }
  // The same words in another workspace are a different fact; the same scope still de-duplicates.
  const r = await S.addFact('Uses pnpm in the app repo', { ws: 'research' });
  assert.notEqual(r.id, c.id);
  assert.equal((await S.addFact('uses PNPM in the app repo!', { ws: 'coding' })).id, c.id);
  assert.ok(ids('research').includes('Uses pnpm in the app repo'));
  // Scoping keeps working when memory is over the pick limit.
  for (let i = 0; i < 60; i++) await S.addFact(`Filler fact number ${i} for coding`, { ws: 'coding' });
  const picked = S.pickFacts('pnpm', 40, { ws: 'research' });
  assert.ok(picked.length <= 40 && picked.every((f) => !f.ws || f.ws === 'research'));
  // Cap and eviction are unchanged: 150 in all, oldest first, whatever their scope.
  for (let i = 0; i < S.FACT_CAP + 5; i++) await S.addFact(`Capacity fact ${i}`, { ws: i % 2 ? 'research' : undefined });
  const all = S.listFacts();
  assert.equal(all.length, S.FACT_CAP);
  assert.equal(all.at(-1).text, `Capacity fact ${S.FACT_CAP + 4}`);
  assert.equal(all[0].text, `Capacity fact 5`, 'the oldest went first');
  assert.ok(!all.some((f) => f.id === 'f_legacy'));
}

// 6) Spoken switching.
{
  const yes = { 'switch to research': 'research', 'Switch to coding.': 'coding', 'go to coding mode': 'coding', 'research workspace please': 'research', 'back to everyday': 'everyday', 'work on projects mode': 'projects', 'Please switch to the projects workspace': 'projects', 'change to everyday mode': 'everyday', 'go back to research': 'research', 'switch to project management': 'projects', 'coding mode': 'coding', 'switch to code mode': 'coding', 'go to research': 'research', 'everyday mode': 'everyday', 'switch to general workspace': 'everyday', 'go back to normal mode': 'everyday' };
  for (const [u, id] of Object.entries(yes)) assert.equal(W.matchSwitch(u), id, u);
  const no = ['I need to research a topic', 'switch to Safari', 'switch to the next tab', 'research the best coding laptops', 'go to the store', 'what is a workspace', 'I am coding a game', 'back to the drawing board', 'switch to research and tell me about bees', 'open the projects folder', 'switch to code', 'switch to general', 'go back to normal', 'go to project', 'go to general', 'back to normal', ''  , undefined, 42];
  for (const u of no) assert.equal(W.matchSwitch(u), null, String(u));
}

// Memory scope edges: a global fact is not copied into a workspace, and forget_fact's `about` only sees global + active facts.
{
  const g = await S.addFact('Edge global fact about kettles');
  const again = await S.addFact('edge GLOBAL fact about kettles!', { ws: 'coding' });
  assert.equal(again.id, g.id, 'an existing global fact is a duplicate in a workspace');
  assert.equal(S.listFacts().filter((f) => /edge global fact/i.test(f.text)).length, 1);
  const r = await S.addFact('Edge research-only fact about zebras', { ws: 'research' });
  assert.ok(!S.factsFor('coding').some((f) => f.id === r.id) && S.factsFor('research').some((f) => f.id === r.id));
  const rd = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  assert.match(rd('tools.mjs'), /factsFor\(ws\)\.filter\(\(f\) => w\.every/, 'forget_fact about: global + active workspace only');
}

// Wiring: the tool, the Live whitelist, the prompt, Task History, the panel state and the voice shortcut.
{
  const rd = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  const tools = rd('tools.mjs'), side = rd('sidekick.mjs'), { LIVE_PRIORITY, MAX_DECLARATIONS } = await import('../livetools.mjs');
  assert.match(tools, /name: 'switch_workspace'/);
  assert.match(tools, /addFact\(text, \{ ws:/);
  assert.ok(LIVE_PRIORITY.includes('switch_workspace') && LIVE_PRIORITY.length <= MAX_DECLARATIONS);
  assert.equal(side.split('workspaceId: wsId()').length - 1, 2, 'both startTask call sites');
  assert.match(side, /pickFacts\(context, 40, \{ ws: wsId\(\) \}\)/);
  assert.match(side, /Live state \(current as of this moment\):\n\$\{wsNote\(\)\}/);
  assert.match(side, /workspace: wsInfo\(\),/);
  assert.match(side, /switchByVoice\(m\.text\)/);
  assert.match(side, /retrying\?\.historyId \?\? startTask/, 'a retry reuses the task record');
  assert.match(side, /retryNext\.info\.historyId = historyId/, 'the first run leaves the task open for the retry');
}
await S.flushWrites();
console.log('workspaces tests: passed');
