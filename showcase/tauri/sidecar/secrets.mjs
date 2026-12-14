// The user's own keys (Fish Audio, Gemini voice, the sync key, connection tokens), kept like this:
// - macOS: a file in the app's own data folder (<data>/secrets.json, mode 0600, folder 0700, written atomically).
//   Never the Keychain: an unsigned dev build made macOS ask for the login password again and again, and merely
//   READING the Keychain is what prompts, so nothing here touches it. Keys an older build kept there are not read or
//   moved: they count as "not set" and are entered again once in the panel.
// - Windows: DPAPI (encrypted for this Windows user only), stored in the same file.
// - Linux: the desktop's keyring (GNOME Keyring, KWallet or KeePassXC, through the Secret Service), with secret-tool.
// Secrets travel on stdin/stdout, never in a command line, and are never logged. The file is on safety.mjs's BLOCK
// list (tools can't read it) and the webview never gets a key. ROAMIES_DATA_DIR test runs use test-secrets.json.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const NAME = /^[a-z0-9-]{1,40}$/;

// Run a command with `input` on stdin; resolves { code, stdout, stderr }, never rejects.
export const runInput = (cmd, args, input = '', timeout = 15000) => new Promise((res) => {
  let p;
  try { p = spawn(cmd, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { return res({ code: -1, stdout: '', stderr: String(e) }); }
  let stdout = '', stderr = '';
  const t = setTimeout(() => p.kill(), timeout);
  p.stdout.on('data', (d) => { stdout += d; });
  p.stderr.on('data', (d) => { stderr += d; });
  p.on('error', (e) => { clearTimeout(t); res({ code: -1, stdout, stderr: String(e) }); });
  p.on('close', (code) => { clearTimeout(t); res({ code, stdout, stderr }); });
  p.stdin.on('error', () => {});
  p.stdin.end(input);
});

/** Runs load once and resolves when that first try is done. If it fails (the store can't be read yet) it tries again in the background after each delay, the last one repeating, until it works. */
export function retryLoad(load, { delays = [30_000, 60_000, 120_000, 300_000, 600_000], schedule = setTimeout, onError = () => {} } = {}) {
  let n = 0;
  const attempt = () => Promise.resolve().then(load).catch((e) => {
    onError(e);
    schedule(attempt, delays[Math.min(n++, delays.length - 1)])?.unref?.();
  });
  return attempt();
}

const lastJson = (s) => { try { return JSON.parse(String(s).trim().split('\n').pop() || '{}'); } catch { return {}; } };

/** A secret store for this machine. `exec` is runInput (tests swap it). */
// (`hands` is accepted and ignored: the helper no longer has any secret commands.)
export function createSecrets({ platform = process.platform, dataDir = '', exec = runInput } = {}) {
  const check = (name) => { if (!NAME.test(name)) throw new Error('bad secret name'); };

  // Encrypted blobs (Windows) or plain values (macOS, and test runs): one JSON file, owner-only, replaced atomically.
  const fileStore = (file, seal, unseal, kind) => {
    // A missing file is {}; a file that exists but can't be parsed or read is an error, so a set never overwrites
    // (and so destroys) what is in it.
    const read = async () => {
      let text;
      try { text = await fs.readFile(file, 'utf8'); } catch (e) { if (e?.code === 'ENOENT') return {}; throw new Error('could not read the key file'); }
      try { const all = JSON.parse(text); if (all && typeof all === 'object' && !Array.isArray(all)) return all; } catch {}
      throw new Error('could not read the key file');
    };
    const write = async (all) => {
      try {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        try {
          await fs.writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
          await fs.chmod(tmp, 0o600);
          await fs.rename(tmp, file);
        } catch (e) { await fs.rm(tmp, { force: true }).catch(() => {}); throw e; }
      } catch { throw new Error('could not write the key file'); }
    };
    return {
      kind,
      async get(name) { check(name); let all; try { all = await read(); } catch { return null; } const v = all[name]; return typeof v === 'string' ? unseal(v) : null; },
      async set(name, value) { check(name); const all = await read(); all[name] = await seal(value); await write(all); },
      async delete(name) { check(name); const all = await read(); if (name in all) { delete all[name]; await write(all); } },
    };
  };

  if (platform === 'darwin') return fileStore(path.join(dataDir, process.env.ROAMIES_DATA_DIR ? 'test-secrets.json' : 'secrets.json'), (v) => v, (v) => v, 'file');

  if (platform === 'win32') {
    const ps = (script, input) => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], input);
    const PRE = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $i=[Console]::In.ReadToEnd().Trim();";
    const dpapi = async (script, input) => {
      const r = await ps(`${PRE} ${script}`, input);
      const out = r.stdout.trim();
      if (r.code !== 0 || !out) throw new Error('Windows could not protect the key');
      return out;
    };
    return fileStore(
      path.join(dataDir, 'secrets.json'),
      (v) => dpapi("[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($i),$null,'CurrentUser'))", v),
      (b) => dpapi("[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($i),$null,'CurrentUser'))", b),
      'dpapi',
    );
  }

  if (platform === 'linux') {
    const attrs = (name) => ['service', 'com.kenkai.roamies', 'account', name];
    // secret-tool missing, or no keyring answering on the session bus: say which, so it can be fixed.
    const problem = (r) => {
      if (r.code === -1 && /ENOENT/.test(r.stderr)) return 'secret-tool isn\'t installed (it comes in libsecret-tools on Debian and Ubuntu, libsecret on Fedora and Arch)';
      const why = String(r.stderr || '').trim().split('\n').pop().slice(0, 160);
      return `the keyring didn't answer${why ? ` (${why})` : ''}; a keyring app such as GNOME Keyring or KWallet needs to be running`;
    };
    return {
      kind: 'keyring',
      async get(name) {
        check(name);
        const r = await exec('secret-tool', ['lookup', ...attrs(name)]);
        if (r.code === 0) return r.stdout || null;
        // Not found: exit 1 with nothing said. Anything said is a keyring that couldn't be reached.
        if (r.code === 1 && !String(r.stderr).trim()) return null;
        throw new Error(problem(r));
      },
      async set(name, value) {
        check(name);
        const r = await exec('secret-tool', ['store', '--label', `Roamies: ${name}`, ...attrs(name)], value);
        if (r.code !== 0) throw new Error(problem(r));
      },
      async delete(name) {
        check(name);
        const r = await exec('secret-tool', ['clear', ...attrs(name)]);
        if (r.code !== 0 && String(r.stderr).trim()) throw new Error(problem(r));
      },
    };
  }

  if (process.env.ROAMIES_DATA_DIR) return fileStore(path.join(dataDir, 'test-secrets.json'), (v) => v, (v) => v, 'test-file');
  return { kind: 'none', get: async () => null, set: async () => { throw new Error('no safe place to keep keys on this system'); }, delete: async () => {} };
}
