import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSecrets, retryLoad, runInput } from '../secrets.mjs';

// macOS: a 0600 file in the data folder, written atomically; the Keychain (the helper, `security`) is never run.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-mac-'));
  const prev = process.env.ROAMIES_DATA_DIR; delete process.env.ROAMIES_DATA_DIR;
  const calls = [];
  const exec = async (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, stdout: '' }; };
  const s = createSecrets({ platform: 'darwin', hands: '/x/roamies-hands', dataDir: path.join(dir, 'Data'), exec });
  assert.equal(s.kind, 'file');
  assert.equal(await s.get('fish-audio'), null, 'missing is "not set", with no prompt and no error');
  await s.set('fish-audio', 'sk-fish-SECRET');
  await s.set('sync-key', 'c3luYw==');
  const file = path.join(dir, 'Data', 'secrets.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'Data')).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'Data')), ['secrets.json'], 'no temp file left behind');
  assert.equal(await s.get('fish-audio'), 'sk-fish-SECRET');
  assert.equal(await createSecrets({ platform: 'darwin', dataDir: path.join(dir, 'Data'), exec }).get('sync-key'), 'c3luYw==', 'survives a restart');
  await s.delete('fish-audio');
  assert.equal(await s.get('fish-audio'), null);
  assert.equal(await s.get('sync-key'), 'c3luYw==', 'others stay');
  await assert.rejects(s.get('../etc'), /bad secret name/);
  assert.deepEqual(calls, [], 'nothing was executed: no helper, no security CLI, no Keychain');
  // A damaged file is never overwritten; reading it says "not set".
  fs.writeFileSync(file, '{oops');
  assert.equal(await s.get('sync-key'), null);
  await assert.rejects(s.set('fish-audio', 'k'), /key file/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{oops');
  // A folder that can't be written is an error, not a silent success.
  const blocked = createSecrets({ platform: 'darwin', dataDir: path.join(file, 'nope') });
  await assert.rejects(blocked.set('fish-audio', 'k'), /key file/);
  if (prev) process.env.ROAMIES_DATA_DIR = prev;
  fs.rmSync(dir, { recursive: true, force: true });
}

// Windows: DPAPI through PowerShell, secret on stdin; only the sealed blob is written to disk.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-'));
  const calls = [];
  const exec = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    const script = args.at(-1);
    if (script.includes('::Protect(')) return { code: 0, stdout: `SEALED:${Buffer.from(input).toString('base64')}\r\n` };
    if (script.includes('::Unprotect(')) return { code: 0, stdout: Buffer.from(input.replace('SEALED:', ''), 'base64').toString() };
  };
  const s = createSecrets({ platform: 'win32', dataDir: dir, exec });
  assert.equal(s.kind, 'dpapi');
  await s.set('fish-audio', 'sk-fish-SECRET');
  const disk = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8');
  assert.ok(!disk.includes('sk-fish-SECRET') && disk.includes('SEALED:'), 'only the sealed blob on disk');
  assert.equal(await s.get('fish-audio'), 'sk-fish-SECRET');
  assert.ok(calls.every((c) => c.cmd === 'powershell.exe' && !c.args.join(' ').includes('SECRET')), 'never in argv');
  assert.ok(calls[0].args.at(-1).includes("'CurrentUser'"));
  await s.delete('fish-audio');
  assert.equal(await s.get('fish-audio'), null);
  const failing = createSecrets({ platform: 'win32', dataDir: dir, exec: async () => ({ code: 1, stdout: '' }) });
  await assert.rejects(failing.set('fish-audio', 'k'), /could not protect/);
  assert.ok(!fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8').includes('"k"'), 'nothing saved in the clear when DPAPI fails');
  if (process.platform !== 'win32') assert.equal((fs.statSync(path.join(dir, 'secrets.json')).mode & 0o777), 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
}

// Linux: the desktop's keyring through secret-tool, secret on stdin only.
{
  const calls = [], ring = new Map();
  const exec = async (cmd, args, input = '') => {
    calls.push({ cmd, args, input });
    const [c] = args, name = args.at(-1);
    if (c === 'store') { ring.set(name, input); return { code: 0, stdout: '', stderr: '' }; }
    if (c === 'lookup') return ring.has(name) ? { code: 0, stdout: ring.get(name), stderr: '' } : { code: 1, stdout: '', stderr: '' };
    if (c === 'clear') { ring.delete(name); return { code: 0, stdout: '', stderr: '' }; }
  };
  const s = createSecrets({ platform: 'linux', exec });
  assert.equal(s.kind, 'keyring');
  assert.equal(await s.get('fish-audio'), null, 'nothing saved yet');
  await s.set('fish-audio', 'sk-fish-SECRET');
  assert.equal(await s.get('fish-audio'), 'sk-fish-SECRET');
  assert.ok(calls.every((c) => c.cmd === 'secret-tool' && !c.args.join(' ').includes('SECRET')), 'never in argv');
  const store = calls.find((c) => c.args[0] === 'store');
  assert.equal(store.input, 'sk-fish-SECRET', 'on stdin, with no newline added');
  assert.deepEqual(store.args, ['store', '--label', 'Roamies: fish-audio', 'service', 'com.kenkai.roamies', 'account', 'fish-audio']);
  await s.delete('fish-audio');
  assert.equal(await s.get('fish-audio'), null);
  await assert.rejects(s.get('../etc'), /bad secret name/);
  // No secret-tool: a clear message, and nothing saved anywhere else.
  const missing = createSecrets({ platform: 'linux', exec: async () => ({ code: -1, stdout: '', stderr: 'Error: spawn secret-tool ENOENT' }) });
  await assert.rejects(missing.set('fish-audio', 'k'), /secret-tool isn't installed .*libsecret-tools/);
  await assert.rejects(missing.get('fish-audio'), /secret-tool isn't installed/);
  // No keyring running: not "no key", an error saying why.
  const locked = createSecrets({ platform: 'linux', exec: async () => ({ code: 1, stdout: '', stderr: 'secret-tool: The name org.freedesktop.secrets was not provided by any .service files\n' }) });
  await assert.rejects(locked.get('fish-audio'), /keyring didn't answer \(secret-tool: The name org\.freedesktop\.secrets was not provided/);
  await assert.rejects(locked.set('fish-audio', 'k'), /keyring app such as GNOME Keyring or KWallet/);
}

// Anywhere else (no safe store): refuses to save rather than writing plain text.
{
  const prev = process.env.ROAMIES_DATA_DIR; delete process.env.ROAMIES_DATA_DIR;
  const s = createSecrets({ platform: 'freebsd', dataDir: '/tmp' });
  assert.equal(s.kind, 'none');
  await assert.rejects(s.set('fish-audio', 'k'), /no safe place/);
  if (prev) process.env.ROAMIES_DATA_DIR = prev;
}

// runInput: stdin reaches the child; a missing command resolves with an error instead of throwing.
assert.equal((await runInput(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], 'hello')).stdout, 'hello');
assert.equal((await runInput('/no/such/binary', [])).code, -1);
// Regression: one failed keychain read at start (its prompt unanswered) left spoken replies off until a restart.
{
  const waits = [], later = [];
  let tries = 0, got = null;
  const load = async () => { tries++; if (tries < 3) throw new Error('keychain unavailable'); got = 'key'; };
  await retryLoad(load, { delays: [30, 60], schedule: (f, ms) => { waits.push(ms); later.push(f); } });
  assert.equal(tries, 1, 'the first try finishes before it resolves');
  await later.shift()();
  await later.shift()();
  assert.equal(got, 'key', 'a later try reads it');
  assert.deepEqual(waits, [30, 60], 'waits longer each time');
  assert.equal(later.length, 0, 'stops once it works');
}
console.log('secrets tests: passed');
