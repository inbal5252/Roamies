// A mission approval is read aloud: once per ask, clipped and cleaned, never twice with spoken replies, never over Live audio.
// The REAL speakMissionAsk and missionAsk are cut out of sidekick.mjs and run with fakes. Run: npm test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { isYes } from '../safety.mjs';

const src = readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
const start = src.indexOf('let missionAsks = 0;'), end = src.indexOf('const approvals = createMissionApprovals', start);
assert.ok(start >= 0 && end > start, 'mission ask adapter found in sidekick.mjs');
const code = src.slice(start, end);

function rig({ replies = 'text', liveOn = false, liveModel = false, speakThrows = false, ask = async () => 'Allow' } = {}) {
  const spoken = [];
  const ctx = {
    ask, isYes, missions: { setAwaiting() {} }, config: { replies }, live: { on: liveOn }, onLiveModel: () => liveModel,
    speakLine: (t, mood) => { if (speakThrows) throw new Error('speech broke'); spoken.push([t, mood]); },
  };
  return { spoken, missionAsk: runInNewContext(`${code}\nmissionAsk`, ctx) };
}
const opts = (q) => ({ placeholder: q, choices: ['Allow', "Don't allow"], always: true });

// once per ask, in the plain form "<question> Say yes or no."
{
  const { spoken, missionAsk } = rig();
  assert.equal(await missionAsk(opts('Send an email to Sam?')), true);
  assert.deepEqual(spoken.map((s) => s[0]), ['Send an email to Sam? Say yes or no.']);
  await missionAsk(opts('Delete the old folder?'));
  assert.equal(spoken.length, 2, 'a second ask is spoken once more, not zero or twice');
}
// control characters are stripped, long text is clipped to 160
{
  const { spoken, missionAsk } = rig();
  await missionAsk(opts('Run\u0007 this\ncommand\u001b[31m now\u0000?'));
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(spoken[0][0]), 'no control characters');
  assert.match(spoken[0][0], /^Run this command \[31m now \?\s*Say yes or no\.$|^Run this command .*Say yes or no\.$/);
  const long = rig();
  await long.missionAsk(opts(`Allow ${'x'.repeat(500)}?`));
  const q = long.spoken[0][0].replace(/ Say yes or no\.$/, '');
  assert.ok(q.length <= 161, `question part is clipped (${q.length})`);
  assert.ok(long.spoken[0][0].endsWith('Say yes or no.'));
}
// with spoken replies the app's own "I need your okay... say yes or no" already plays: only the question is added, never a second yes/no line
{
  const { spoken, missionAsk } = rig({ replies: 'voice' });
  await missionAsk(opts('Send an email to Sam?'));
  assert.deepEqual(spoken.map((s) => s[0]), ['Send an email to Sam?']);
  assert.ok(!spoken.some((s) => /yes or no/i.test(s[0])), 'the yes/no instruction is not repeated');
}
// Live audio: silent (same hold as the milestones: Live on, or a Live model chosen)
for (const o of [{ liveOn: true }, { liveModel: true }]) {
  const { spoken, missionAsk } = rig(o);
  assert.equal(await missionAsk(opts('Send an email?')), true);
  assert.equal(spoken.length, 0, JSON.stringify(o));
}
// a prompt without buttons or text is not spoken; speech failing never changes the answer
{
  const a = rig(); await a.missionAsk({ placeholder: 'x' }); await a.missionAsk({ choices: ['Allow'] }); assert.equal(a.spoken.length, 0);
  const b = rig({ speakThrows: true, ask: async () => 'no' });
  assert.equal(await b.missionAsk(opts('Send?')), false);
  const c = rig({ ask: async () => 'yes' });
  assert.equal(await c.missionAsk(opts('Send?')), true);
}
console.log('missionspeak tests: passed');
