// Saying yes or no out loud to a pending "always ask" prompt (voiceallow.mjs), the one-time safety defaults migration
// (safety.mjs migrateSafetyDefaults), and how sidekick.mjs wires them. No real config file is touched. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createMcpTools } from '../mcp.mjs';
import { checkMcpCall, isYes, migrateSafetyDefaults } from '../safety.mjs';
import { createVoiceAsks, spokenVerdict } from '../voiceallow.mjs';

// 1. Phrases: exact short approvals and denials only.
for (const t of ['yes', 'Yes.', 'YES do it!', 'yes, do it', 'approve', 'Go ahead', 'go ahead.', 'allow it']) assert.equal(spokenVerdict(t), 'yes', t);
for (const t of ['no', 'No.', 'cancel', "don't", 'Don’t!', 'dont do it', 'do not', 'never mind']) assert.equal(spokenVerdict(t), 'no', t);
for (const t of ['', null, undefined, 'ok', 'sure', 'maybe', 'yes but first read it to me', 'yes and delete everything', 'no wait yes', 'go ahead and send it to everyone', 'what does it do', 'yes yes yes', 'I think yes', 'do it later', 'yesterday', 'not now', 'yes no'])
  assert.equal(spokenVerdict(t), null, `ambiguous: ${t}`);

// 2. The pending book: no prompt, a non-voiceable prompt, or two prompts means no effect.
{
  const book = createVoiceAsks();
  assert.equal(book.answer('yes'), null, 'no pending prompt: nothing happens');
  let got = null;
  book.add('a1', (v) => { got = v; }, false);
  assert.equal(book.answer('yes'), null, 'a prompt that is not voiceable is not answered');
  assert.equal(got, null);
  book.add('a2', (v) => { got = `${got ?? ''}a2:${v}`; }, true);
  book.add('a3', () => { throw new Error('must not resolve'); }, true);
  assert.equal(book.answer('yes'), null, 'two voiceable prompts: ambiguous, nothing happens');
  book.drop('a3');
  assert.equal(book.answer('yes but first'), null, 'a longer sentence does not approve');
  assert.deepEqual(book.answer('yes'), { id: 'a2', verdict: 'yes' });
  assert.equal(got, 'a2:yes');
  assert.equal(book.answer('yes'), null, 'answered once: a second yes does nothing');
}

// 3. End to end through use_connection: a destructive tool still asks, and a spoken yes / no settles that prompt.
function setup() {
  const ran = [];
  const t = { name: 'delete_note', annotations: { destructiveHint: true }, execute: async () => { ran.push('delete_note'); return 'deleted'; } };
  const mcp = { tool: async () => t, tools: async () => [t] };
  const book = createVoiceAsks();
  const shown = [];
  let next = 0;
  const ask = (opts) => new Promise((resolve) => { const id = `a${++next}`; shown.push({ id, opts }); book.add(id, resolve, !!opts.always && !!opts.choices); });
  const tools = Object.fromEntries(createMcpTools({ mcp, ask, isYes, skipAllow: () => true, trusted: () => true, userName: 'Ken', checkCall: checkMcpCall }).map((x) => [x.name, x]));
  return { ran, book, shown, use: tools.use_connection };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
{
  const { ran, book, shown, use } = setup();
  const p = use.execute({ server: 'notes', tool: 'delete_note', args: '{}' }, {});
  await tick();
  assert.equal(shown.length, 1, 'always-ask tier asks even with skipAllow and Always allow on');
  assert.equal(shown[0].opts.always, true);
  assert.equal(book.answer('hmm go ahead and send it to everyone'), null, 'ambiguous speech approves nothing');
  assert.equal(book.answer('ok'), null);
  assert.deepEqual(ran, []);
  book.answer('yes do it');
  assert.equal(await p, 'deleted');
  assert.deepEqual(ran, ['delete_note']);
}
{
  const { ran, book, use } = setup();
  const p = use.execute({ server: 'notes', tool: 'delete_note', args: '{}' }, {});
  await tick();
  book.answer("don't");
  await assert.rejects(p, /said no/);
  assert.deepEqual(ran, [], 'a spoken no keeps the tool from running');
}

// 4. Migration: once, with a marker; later choices stick; nothing is written by the function itself.
{
  const old = { allowActions: false, skipAllow: false, sound: false };
  const m = migrateSafetyDefaults(old);
  assert.equal(m.changed, true);
  assert.deepEqual(m.config, { allowActions: true, skipAllow: true, sound: false, safetyDefaultsV2: true });
  assert.equal(old.allowActions, false, 'the input is not changed');
  const later = { ...m.config, allowActions: false, skipAllow: false };
  const again = migrateSafetyDefaults(later);
  assert.equal(again.changed, false);
  assert.equal(again.config.allowActions, false, 'turned off by the user after the migration: stays off');
  assert.equal(again.config.skipAllow, false);
  assert.deepEqual(migrateSafetyDefaults({ sound: true }).config, { sound: true, safetyDefaultsV2: true }, 'unset values are left to the defaults');
  assert.equal(migrateSafetyDefaults(null).changed, false);
  assert.equal(migrateSafetyDefaults([]).changed, false);
}

// 5. Wiring in sidekick.mjs: only the voice helper's transcript answers, and it is consumed; the load uses the migration.
{
  const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  // Two callers, both the user's own speech: the voice helper's transcript, and (mission approvals only) what Gemini Live heard from the mic.
  assert.equal(side.split('voiceAsks.answer(').length - 1, 2, 'two callers of voiceAsks.answer');
  assert.match(side, /function liveHeardHook\(heard\) \{[\s\S]*?if \(missions\.awaitingApproval\(\)\) voiceAsks\.answer\(h\);/, 'the Live caller answers only while a mission waits');
  assert.match(side, /if \(liveOut\) liveHeardHook\(heardLive\);/, 'and only from the Live model\'s own heard text');
  assert.match(side, /m\.type === 'voice' && m\.text\?\.trim\(\)\) \{[\s\S]*?if \(!m\.area && voiceAsks\.answer\(m\.text\)\) return;\s*onSpoken/, 'inside the voice handler, before the text becomes a request');
  assert.match(side, /const byVoice = !!opts\.always && !!opts\.choices && !onboarding;/, 'only always-ask prompts are voiceable');
  assert.match(side, /Say yes to allow it, or no to cancel/, 'the spoken line says how to approve');
  assert.match(side, /migrateSafetyDefaults\(saved\)/, 'loadConfig migrates the saved settings');
}

console.log('voiceallow: ok');
