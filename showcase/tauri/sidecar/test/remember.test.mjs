// remember_fact and forget_fact: saved at once, deduped, secrets refused, forget by description shows what went. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'roamies-remember-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const S = await import('../store.mjs');
const { createTools } = await import('../tools.mjs');
const noop = async () => {};
let changed = 0;
const { tools } = createTools({ allowActions: false, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop, onFacts: () => { changed++; }, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' });
const run = (name, args) => tools.find((t) => t.name === name).execute(args);

assert.match(await run('remember_fact', { text: 'Prefers metric units' }), /^Saved: Prefers metric units/);
assert.equal(S.listFacts().length, 1);
assert.match(await run('remember_fact', { text: 'prefers metric units!' }), /^Already knew/);
assert.equal(S.listFacts().length, 1, 'deduped');
assert.equal(changed, 2, 'panel told');
await assert.rejects(run('remember_fact', { text: 'My bank password is hunter2' }), /password/);
await assert.rejects(run('remember_fact', { text: 'card 4111 1111 1111 1111' }), /card number/);
assert.equal(S.listFacts().length, 1, 'secrets not stored');

await run('remember_fact', { text: 'Dog is called Rex' });
await run('remember_fact', { text: 'Cat is called Tom' });
await assert.rejects(run('forget_fact', { about: 'called' }), /More than one/);
await assert.rejects(run('forget_fact', { about: 'giraffe' }), /No saved fact/);
await assert.rejects(run('forget_fact', {}), /Give the fact id/);
assert.equal(await run('forget_fact', { about: 'rex' }), 'Forgot: Dog is called Rex');
assert.equal(S.listFacts().length, 2);
const id = S.listFacts().find((f) => /Cat/.test(f.text)).id;
assert.equal(await run('forget_fact', { id }), 'Forgot: Cat is called Tom');
await assert.rejects(run('forget_fact', { id: 'nope' }), /No fact with id/);

// The cap: the oldest goes, and he is told.
for (let i = 0; i < S.FACT_CAP; i++) await run('remember_fact', { text: `Fact number ${i} about something` });
assert.equal(S.listFacts().length, S.FACT_CAP);
assert.match(await run('remember_fact', { text: 'One more thing to keep' }), /oldest fact was dropped/);
assert.equal(S.listFacts().length, S.FACT_CAP);
// forget_fact `about` only reaches global facts and the active workspace's own.
{
  const W = await import('../workspaces.mjs');
  await S.addFact('Quokka lives in the research notes', { ws: 'research' });
  await S.addFact('Quokka kept globally');
  W.switchTo('coding');
  await assert.rejects(run('forget_fact', { about: 'research notes' }), /No saved fact/, "another workspace's fact is out of reach");
  assert.equal(await run('forget_fact', { about: 'quokka' }), 'Forgot: Quokka kept globally', "only the global one matched, so it isn't ambiguous");
  assert.ok(S.listFacts().some((f) => f.ws === 'research' && /Quokka/.test(f.text)), 'the research fact survived');
  W.switchTo('research');
  assert.equal(await run('forget_fact', { about: 'quokka' }), 'Forgot: Quokka lives in the research notes');
  W.switchTo('everyday');
}
console.log('remember tests: passed');
