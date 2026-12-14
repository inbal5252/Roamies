// Task History gets an agent event only for an agent that really launched, never for a rejected or a scheduled start. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
const TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'roamies-agentlog-test-')));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.ROAMIES_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const { createAgents } = await import('../agents.mjs');
const { checkLink, checkOpen, checkRead, checkWrite } = await import('../safety.mjs');
const T = await import('../taskhistory.mjs');

const fork = () => { const c = new EventEmitter(); Object.assign(c, { sent: [], connected: true, send(m) { c.sent.push(m); }, kill() {} }); return c; };
let failModel = false;
const config = { model: async () => { if (failModel) throw new Error('no model'); return { provider: 'anthropic', model: 'm1', route: 'api' }; }, creds: async () => ({}), allowActions: () => true, userWords: () => 'hi', image: () => null, open: async () => {}, reveal: async () => {} };
const mgr = createAgents({ fork, ui: () => {}, config, root: path.join(TMP, 'Roamies'), userName: 'Ken', runner: '/x/agentrun.mjs', safety: { checkRead, checkWrite, checkOpen, checkLink }, home: TMP, now: () => 1 });

const id = T.startTask({ instruction: 'agents' });
T.setCurrentTask(id);
failModel = true;
await assert.rejects(mgr.start({ type: 'maker', title: 'Rejected', brief: 'x' }), /no model/);
await assert.rejects(mgr.start({ type: 'maker', title: 'No brief', brief: ' ' }), /brief is empty/);
failModel = false;
await mgr.start({ type: 'researcher', title: 'Scheduled one', brief: 'x', scheduled: true });
await mgr.start({ type: 'maker', title: 'Real one', brief: 'x' });
const t = await T.getTask(id);
T.setCurrentTask(null);
assert.deepEqual(t.events.filter((e) => e.type === 'agent').map((e) => e.data.title), ['Real one']);
console.log('agentlog tests: passed');
