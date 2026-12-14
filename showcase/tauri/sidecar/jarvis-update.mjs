// Update Jarvis: the panel's one button that pulls the latest source, rebuilds the dev app and restarts it, for a
// self-built copy (the checkout is ~/Developer/roamies-src unless ROAMIES_SRC_DIR or the sourceDir setting says
// otherwise). It runs one fixed script, ../scripts/jarvis-update.sh from that checkout, with no arguments from
// anyone: the only inputs are the folder (a setting, never a model's argument) and the app's process id. It is
// not a tool: sidekick.mjs calls start() only from the panel's menu message, so the model cannot start it, and
// safety.mjs keeps the model from rewriting the script. The script prints "STEP …", "FAIL …" and "DONE" lines.
import { spawn as realSpawn } from 'node:child_process';
import { existsSync as realExists, createWriteStream } from 'node:fs';
import path from 'node:path';

export const SCRIPT = ['showcase', 'tauri', 'scripts', 'jarvis-update.sh'];
const KEEP = 6, MAX_LINE = 300, LIMIT_MS = 45 * 60_000;

/** The source checkout: ROAMIES_SRC_DIR, else the sourceDir setting, else ~/Developer/roamies-src. */
export function sourceDir({ env = process.env, config = {}, home }) {
  const raw = [env.ROAMIES_SRC_DIR, config.sourceDir].find((v) => typeof v === 'string' && v.trim()) ?? path.join(home, 'Developer', 'roamies-src');
  const s = raw.trim();
  return s === '~' ? home : s.startsWith('~/') ? path.join(home, s.slice(2)) : path.resolve(s);
}

/** What goes in the log tail and on the panel: one short line without control characters or colour codes. */
const clean = (s) => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trimEnd().slice(0, MAX_LINE);

export function createJarvisUpdate({
  spawn = realSpawn, existsSync = realExists, home, env = process.env, getConfig = () => ({}), logPath = null,
  pid = process.ppid, onChange = () => {}, onFinish = () => {}, platform = process.platform, limitMs = LIMIT_MS,
} = {}) {
  let st = { phase: 'idle', step: '', lines: [], message: '' };
  let child = null;
  const set = (patch) => { st = { ...st, ...patch }; onChange(); };
  const dir = () => sourceDir({ env, config: getConfig(), home });
  const script = () => path.join(dir(), ...SCRIPT);
  // Offered on a Mac with the checkout and script in place; anywhere else the panel shows nothing.
  const available = () => platform === 'darwin' && existsSync(path.join(dir(), '.git')) && existsSync(script());

  function start() {
    if (st.phase === 'running') return false;
    if (!available()) { set({ phase: 'failed', step: '', lines: [], message: `I can't find the Jarvis source folder (${dir()}), so there is nothing to update from.` }); return false; }
    const log = logPath ? createWriteStream(logPath, { flags: 'w', mode: 0o600 }) : null;
    log?.on('error', () => {});
    set({ phase: 'running', step: 'Starting', lines: [], message: '' });
    let fail = '', done = false, over = false, ended = false;
    const finish = (code, why) => {
      if (ended) return; ended = true; clearTimeout(timer); child = null; log?.end();
      if (!over && code === 0 && done) { set({ phase: 'done', step: 'Restarting Jarvis', message: '' }); onFinish({ ok: true }); return; }
      const message = fail || (over ? 'The update took far too long, so I stopped it. Your Jarvis wasn\'t changed.' : `The update didn't finish${why ? ` (${why})` : ''}. Your Jarvis wasn't changed.`);
      set({ phase: 'failed', step: '', message }); onFinish({ ok: false, message });
    };
    let proc;
    try {
      // A group of its own, so the restart helper the script leaves behind outlives this process and the app.
      proc = spawn('/bin/bash', [script()], { cwd: dir(), env: { ...env, ROAMIES_SRC_DIR: dir(), ROAMIES_APP_PID: String(pid ?? '') }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { log?.end(); set({ phase: 'failed', message: `I couldn't start the update (${String(e?.code ?? e?.message ?? e).slice(0, 60)}). Your Jarvis wasn't changed.` }); return false; }
    child = proc;
    const timer = setTimeout(() => { over = true; try { process.kill(-proc.pid, 'SIGTERM'); } catch { try { proc.kill('SIGTERM'); } catch {} } }, limitMs);
    timer.unref?.();
    let buf = '';
    const line = (raw) => {
      const l = clean(raw); if (!l) return;
      log?.write(l + '\n');
      if (l.startsWith('STEP ')) { set({ step: l.slice(5), lines: [...st.lines, l.slice(5)].slice(-KEEP) }); return; }
      if (l.startsWith('FAIL ')) { fail = l.slice(5); return; }
      if (l === 'DONE') { done = true; return; }
      set({ lines: [...st.lines, l].slice(-KEEP) }); // build output: only the last few lines are kept
    };
    const feed = (d) => { buf += d; let i; while ((i = buf.search(/\r?\n|\r/)) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + (buf[i] === '\r' && buf[i + 1] === '\n' ? 2 : 1)); } if (buf.length > 5000) buf = buf.slice(-MAX_LINE); };
    proc.stdout?.on('data', (d) => feed(String(d)));
    proc.stderr?.on('data', (d) => feed(String(d)));
    proc.on('error', (e) => { if (!ended) { fail ||= `I couldn't run the update (${String(e?.code ?? e?.message ?? e).slice(0, 60)}). Your Jarvis wasn't changed.`; finish(1); } });
    proc.on('close', (code, signal) => { if (buf) { line(buf); buf = ''; } finish(code, signal ? `stopped by ${signal}` : code != null ? `exit ${code}` : ''); });
    return true;
  }

  /** For the panel: null where the button isn't offered, else what to show. */
  const view = () => available() || st.phase !== 'idle' ? { phase: st.phase, step: st.step, lines: st.lines, message: st.message, dir: dir() } : null;
  return { start, view, available, get running() { return st.phase === 'running'; } };
}
