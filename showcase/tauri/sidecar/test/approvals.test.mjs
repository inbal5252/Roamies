// Mission approvals: which class an ask belongs to, and a yes that is scoped to one mission and one class. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'roamies-approvals-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.ROAMIES_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const { ACTION_CLASSES, actionClass, createMissionApprovals } = await import('../approvals.mjs');

assert.deepEqual(ACTION_CLASSES, ['payment', 'message', 'public', 'delete', 'account', 'install']);

// ---- classification, real phrasings
const cases = [
  // MCP asks: "<server>: <tool> {json}"
  ['gmail: send_message {"to":"a@b.c","body":"hi"}', 'message'],
  ['gmail: sendEmail {"to":"x"}', 'message'],
  ['slack: reply_to_thread {"text":"ok"}', 'message'],
  ['whatsapp: dm_user {}', 'message'],
  ['stripe: create_payment {"amount":5}', 'payment'],
  ['shop: checkout {}', 'payment'],
  ['bank: transfer_funds {}', 'payment'],
  ['billing: pay_invoice {"id":1}', 'payment'],
  ['twitter: tweet {"text":"hi"}', 'public'],
  ['blog: publish_post {}', 'public'],
  ['docs: share_file {"anyone":true}', 'public'],
  ['vercel: deploy_project {}', 'public'],
  ['drive: delete_file {"id":"1"}', 'delete'],
  ['drive: trash_file {}', 'delete'],
  ['db: dropTable {}', 'delete'],
  ['crm: sign_up {"email":"a"}', 'account'],
  ['crm: signup {}', 'account'],
  ['site: register_user {}', 'account'],
  ['site: create_account {}', 'account'],
  ['auth: create_user {}', 'account'],
  ['mgr: install_skill {}', 'install'],
  ['mgr: add_connection {}', 'install'],
  // shell asks: "Run `cmd`? reason"
  ['Run `rm -rf build`? It deletes files.', 'delete'],
  ['Run `rm notes.txt`?', 'delete'],
  ['Run `git rm old.js`?', 'delete'],
  ['Run `find . -name "*.tmp" -delete`?', 'delete'],
  ['Run `git push origin main`?', 'public'],
  ['Run `npm publish`?', 'public'],
  ['Run `mail -s hi bob@x.com`?', 'message'],
  ['Run `npx skills add owner/repo`?', 'install'],
  ['Run `cd app && rm -rf dist`?', 'delete'],
  // other tool asks
  ['Connect github? Run npx -y @mcp/github', 'install'],
  ['Install the skill "pdf" from owner/repo? Reads PDFs.', 'install'],
  ['Install 3 skills from github.com/a/b: x, y, z?', 'install'],
  ['Remove the github connection and its keys?', 'delete'],
  ['Click "Place order"? It could delete, pay, send or sign out.', null],
  ['Click "Delete account"? It could delete, pay, send or sign out.', 'delete'],
  // benign look-alikes: must be null
  ['gmail: read_message {"id":"1"}', null],
  ['gmail: list_messages {}', null],
  ['files: list_files {"path":"/"}', null],
  ['billing: get_invoice {"id":"1"}', null],
  ['cal: create_event {"title":"message the team","body":"send flowers"}', null],
  ['docs: extract_text {}', null],
  ['Run `npm install`?', null],
  ['Run `npm install express`?', null],
  ['Run `pip install requests`?', null],
  ['Run `brew install jq`?', null],
  ['Run `ls -la`?', null],
  ['Run `cat rm.txt`?', null],
  ['Run `git status`?', null],
  ['Run `npm run build`?', null],
  ['Overwrite ~/notes.md? It already exists.', null],
  ['', null], [null, null], [undefined, null],
];
for (const [text, want] of cases) assert.equal(actionClass(text), want, `${JSON.stringify(text)} -> ${want}`);

// ---- decide(): fakes
const flush = () => new Promise((r) => setImmediate(r));
function makeAsk(answers) {
  const calls = [];
  const ask = async (opts, signal) => { calls.push({ opts, signal }); const a = answers.shift(); return typeof a === 'function' ? a(opts, signal) : a; };
  return { ask, calls };
}
const msg = 'gmail: send_message {"to":"a"}', del = 'drive: delete_file {"id":"1"}';

{ // a new class asks, with the class named; a yes (boolean or 'Allow') grants it for this mission only
  const { ask, calls } = makeAsk(['Allow', true]);
  const ap = createMissionApprovals({ ask, timeoutMs: 1000 });
  ap.begin('A'); ap.begin('B');
  assert.equal(await ap.decide('A', { question: msg }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.placeholder, `${msg} Allow message actions for the rest of this mission?`);
  assert.deepEqual(calls[0].opts.choices, ['Allow', "Don't allow"]);
  assert.equal(calls[0].opts.always, true);
  assert.deepEqual(ap.granted('A'), ['message']);
  assert.equal(await ap.decide('A', { question: 'gmail: reply_to {}' }), true, 'same class, no new ask');
  assert.equal(calls.length, 1);
  assert.deepEqual(ap.granted('B'), [], 'mission B has no grant');
  assert.equal(await ap.decide('B', { question: msg }), true);
  assert.equal(calls.length, 2, 'mission B asks for itself');
  const { ask: ask2, calls: calls2 } = makeAsk([true, true]);
  const ap2 = createMissionApprovals({ ask: ask2, timeoutMs: 1000 });
  ap2.begin('A');
  await ap2.decide('A', { question: msg });
  await ap2.decide('A', { question: del });
  assert.equal(calls2.length, 2, 'another class asks again');
  assert.deepEqual(ap2.granted('A').sort(), ['delete', 'message']);
}

{ // no / garbage answers = false and no grant
  for (const a of [false, "Don't allow", 'yes', 'ALLOW', null, undefined, 1, 'Install']) {
    const { ask } = makeAsk([a]);
    const ap = createMissionApprovals({ ask, timeoutMs: 1000 }); ap.begin('A');
    assert.equal(await ap.decide('A', { question: msg }), false, `answer ${String(a)}`);
    assert.deepEqual(ap.granted('A'), []);
  }
}

{ // throw, timeout, abort = no
  const t = createMissionApprovals({ ask: async () => { throw new Error('boom'); }, timeoutMs: 1000 }); t.begin('A');
  assert.equal(await t.decide('A', { question: msg }), false, 'throw');
  assert.deepEqual(t.granted('A'), []);

  let seen;
  const slow = createMissionApprovals({ ask: (o, s) => { seen = s; return new Promise(() => {}); }, timeoutMs: 30 }); slow.begin('A');
  assert.equal(await slow.decide('A', { question: msg }), false, 'timeout');
  assert.equal(seen.aborted, true, 'the ask is told to stop when it times out');
  assert.deepEqual(slow.granted('A'), []);

  const ctl = new AbortController();
  const ab = createMissionApprovals({ ask: () => new Promise(() => {}), timeoutMs: 5000 }); ab.begin('A');
  const p = ab.decide('A', { question: del }, ctl.signal);
  await flush(); ctl.abort();
  assert.equal(await p, false, 'abort');
  const pre = new AbortController(); pre.abort();
  assert.equal(await ab.decide('A', { question: del }, pre.signal), false, 'already aborted');

  // a yes that arrives only after the timeout does not grant anything
  let later;
  const late = createMissionApprovals({ ask: () => new Promise((r) => { later = r; }), timeoutMs: 20 }); late.begin('A');
  assert.equal(await late.decide('A', { question: msg }), false);
  later(true); await flush();
  assert.deepEqual(late.granted('A'), []);
}

{ // per-class cap: after perClassCap free uses it asks again; a yes starts a fresh count
  const { ask, calls } = makeAsk([true, true, false]);
  const ap = createMissionApprovals({ ask, perClassCap: 3, timeoutMs: 1000 }); ap.begin('A');
  assert.equal(await ap.decide('A', { question: msg }), true); // ask #1, use 1
  assert.equal(await ap.decide('A', { question: msg }), true); // use 2
  assert.equal(await ap.decide('A', { question: msg }), true); // use 3
  assert.equal(calls.length, 1);
  assert.equal(await ap.decide('A', { question: msg }), true); // at the cap: ask #2 (yes)
  assert.equal(calls.length, 2);
  assert.equal(await ap.decide('A', { question: msg }), true); // use 2 of the new count
  assert.equal(await ap.decide('A', { question: msg }), true); // use 3
  assert.equal(await ap.decide('A', { question: msg }), false); // cap again: ask #3 says no
  assert.equal(calls.length, 3);
}

{ // skipAllow: auto-yes only for an unclassed, non-always ask
  const { ask, calls } = makeAsk([false, false, false, true]);
  const ap = createMissionApprovals({ ask, timeoutMs: 1000 }); ap.begin('A');
  assert.equal(await ap.decide('A', { question: 'Overwrite ~/x.md?', skipAllow: true }), true, 'as today');
  assert.equal(calls.length, 0);
  assert.equal(await ap.decide('A', { question: 'Overwrite ~/x.md?', always: true, skipAllow: true }), false, 'always still asks');
  assert.equal(calls.length, 1);
  assert.equal(await ap.decide('A', { question: msg, skipAllow: true }), false, 'a classed ask still asks');
  assert.equal(calls.length, 2);
  assert.deepEqual(ap.granted('A'), []);
  assert.equal(await ap.decide('A', { question: 'Overwrite ~/x.md?', skipAllow: false }), false, 'no skip: asks');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].opts.placeholder, 'Overwrite ~/x.md?', 'plain ask, no class sentence');
  assert.deepEqual(ap.granted('A'), [], 'an unclassed yes grants nothing');
  assert.equal(await ap.decide('A', { question: 'Overwrite ~/y.md?', skipAllow: false }), true);
  assert.equal(calls.length, 4, 'and the next one asks again');
}

{ // end() clears; unknown or ended mission = false and never asks
  const { ask, calls } = makeAsk([true, true]);
  const ap = createMissionApprovals({ ask, timeoutMs: 1000 });
  assert.equal(await ap.decide('nope', { question: msg }), false);
  assert.equal(await ap.decide('nope', { question: 'x', skipAllow: true }), false);
  assert.equal(calls.length, 0);
  ap.begin('A');
  await ap.decide('A', { question: msg });
  ap.end('A');
  assert.deepEqual(ap.granted('A'), []);
  assert.equal(await ap.decide('A', { question: msg }), false, 'ended');
  ap.begin('A'); // the same id restarted does not inherit
  assert.deepEqual(ap.granted('A'), []);

  // the mission ends while the question is open: no grant sticks
  let answer;
  const ap3 = createMissionApprovals({ ask: () => new Promise((r) => { answer = r; }), timeoutMs: 1000 }); ap3.begin('Z');
  const p = ap3.decide('Z', { question: msg });
  await flush(); ap3.end('Z'); answer(true);
  assert.equal(await p, false);
  assert.deepEqual(ap3.granted('Z'), []);
}

console.log('approvals tests: passed');
