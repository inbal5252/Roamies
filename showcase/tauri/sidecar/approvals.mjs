// Mission approvals: while a mission runs, its background agents ask for a yes the same way any agent does, but asking
// for every single email or file delete would make a long mission unusable. So a yes is remembered PER ACTION CLASS and
// PER MISSION: "Allow message actions for the rest of this mission?" covers further messages in THAT mission only, up
// to a cap, and is wiped when the mission ends. Everything is injected (ask, timeout), so tests use fakes; no I/O here.
import { ORCH } from './orchestrator.mjs';

export const ACTION_CLASSES = ['payment', 'message', 'public', 'delete', 'account', 'install'];

// ---- classifying an ask's question text.
// The REAL phrasings it has to cope with (mcp.mjs, tools.mjs, safety.mjs):
//   MCP call (mcp.mjs use_connection):  "<server>: <tool> {json args}"      e.g. "gmail: send_message {\"to\":...}"
//   shell (tools.mjs run_command):      "Run `<command, clipped at 70>`? <reason>"   e.g. "Run `rm -rf build`? It deletes files."
//   add_connection:                     "Connect <name>? <reason>"          (safety.mjs reasons: "Run npx ...", "Connect to https://...")
//   remove_connection:                  "Remove the <name> connection and its keys?"
//   install_skill:                      "Install the skill \"<name>\" from <repo>? ..." / "Install N skills from <repo>: ..."
//   screen click (agents never get it): "Click \"<label>\"? It could delete, pay, send or sign out."
// Rules: an MCP ask is judged by the TOOL NAME only (the JSON arguments are free text: a "message" field in a
// create_event call must not make it a message). A shell ask is judged by the command's program, not by words inside it,
// and ONLY skill/connection installs are `install`: `npm install` and friends are routine building and never flagged.
// A tool name that starts with a reading verb (read_message, list_payments, get_invoice) is never an action.
const READ_FIRST = new Set(['read', 'list', 'get', 'search', 'find', 'fetch', 'view', 'show', 'check', 'describe', 'count', 'query', 'lookup', 'peek', 'preview', 'status', 'is', 'has']);
const WORDS = {
  payment: ['pay', 'payment', 'payments', 'checkout', 'purchase', 'buy', 'charge', 'transfer', 'invoice', 'stripe', 'paypal', 'refund', 'withdraw', 'order', 'orders', 'book', 'subscribe', 'subscription', 'subscriptions'],
  message: ['send', 'email', 'mail', 'reply', 'forward', 'dm', 'sms', 'whatsapp', 'imessage', 'message', 'messages', 'invite', 'notify'],
  public: ['post', 'tweet', 'publish', 'share', 'comment', 'deploy', 'announce', 'broadcast'],
  delete: ['delete', 'remove', 'trash', 'drop', 'destroy', 'erase', 'wipe', 'purge', 'truncate', 'unlink', 'rm', 'rmdir'],
};
const snake = (s) => String(s ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').toLowerCase();
const ACCOUNT_RE = /(^|_)(sign_?up|register|registration|enroll\w*|add_user|create_(\w+_)?(account|user)|new_account)(_|$)/;
const PUBLIC_RE = /(^|_)create_(issue|pull_request|pr|comment|post)(_|$)/;
const INSTALL_RE = /(^|_)(install_skills?|add_connection|(skill|skills|connection|connections)_(add|install)|(add|install)_(skill|skills|connection))(_|$)/;

/** The class for one identifier-like name (a tool name, or words). */
function classOfName(name) {
  const n = snake(name);
  if (!n) return null;
  if (INSTALL_RE.test(n)) return 'install';
  const words = n.split('_');
  if (READ_FIRST.has(words[0])) return null;
  if (ACCOUNT_RE.test(n)) return 'account';
  if (PUBLIC_RE.test(n)) return 'public';
  for (const c of ['payment', 'message', 'public', 'delete']) if (words.some((w) => WORDS[c].includes(w))) return c;
  if (words[0] === 'text' && words.length > 1) return 'message'; // "text_john"; a bare "text" is too common (extract_text)
  return null;
}

// Shell: the WHOLE command text is split into words (quotes dropped, `\;` kept as one word) and scanned in every command
// position: the start of each segment (&& || ; | & newline, `...`, $(...), ( )), after sudo/env/time/nohup/eval/exec/xargs,
// after find's -exec/-execdir/-ok, and after `sh|bash|zsh -c` (so a nested "bash -c 'rm -rf x'" is seen). Words inside
// quotes are only seen where they sit in a command position, so `git commit -m "rm stuff"` or `cat rm.txt` stay unflagged.
const SEP = '\u0000';
function shellWords(cmd) {
  const out = [];
  const re = /\\[\s\S]|\n|&&?|\|\|?|;|\$\(|[()`]|[^\s;&|()`"'\\]+/g;
  let m;
  while ((m = re.exec(String(cmd)))) {
    const t = m[0];
    if (t === '\n' || t === ';' || t === '&' || t === '&&' || t === '|' || t === '||' || t === '$(' || t === '(' || t === ')' || t === '`') out.push(SEP);
    else if (t[0] === '\\') out.push(t.length > 1 ? t : '');
    else out.push(t);
  }
  return out.filter((w) => w !== '');
}
const WRAPPERS = new Set(['sudo', 'doas', 'command', 'env', 'time', 'nohup', 'nice', 'exec', 'eval', 'xargs', 'then', 'do', 'else', '!', '{', 'builtin']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'trash', 'srm', 'shred']);
const base = (w) => String(w).split('/').pop().toLowerCase();
/** The class for ONE command given as words (program first), or null. */
function classOfWords(w0) {
  const w = w0.filter((x) => !/^\w+=/.test(x) && !['sudo', 'doas', 'command', 'builtin'].includes(x));
  if (!w.length) return null;
  const prog = base(w[0]), rest = w.slice(1).map((x) => x.toLowerCase());
  if (DELETERS.has(prog)) return 'delete';
  if (prog === 'find' && rest.includes('-delete')) return 'delete';
  if (prog === 'git') { // skip git's global options: -C <dir>, -c k=v, --git-dir=…, --no-pager
    let i = 0;
    while (i < rest.length && rest[i].startsWith('-')) i += ['-c', '--git-dir', '--work-tree', '--namespace'].includes(rest[i]) || w[1 + i] === '-C' ? 2 : 1;
    const sub = rest[i] ?? '';
    if (sub === 'rm' || sub === 'clean') return 'delete';
    if (sub === 'push') return 'public';
    return null;
  }
  const sub = rest[0] ?? '';
  if (['npm', 'yarn', 'pnpm', 'cargo', 'gem', 'twine'].includes(prog) && sub === 'publish') return 'public';
  if (rest.includes('deploy') && !['npm', 'yarn', 'pnpm'].includes(prog)) return 'public';
  if (prog === 'gh' && ['release', 'pr', 'issue'].includes(sub) && ['create', 'comment'].includes(rest[1])) return 'public';
  if (['mail', 'sendmail', 'mutt', 'msmtp', 'mailx'].includes(prog)) return 'message';
  if (prog === 'stripe' || prog === 'paypal') return 'payment';
  if ((prog === 'npx' || prog === 'bunx' || prog === 'uvx') && rest.includes('skills') && rest.includes('add')) return 'install';
  if (prog === 'claude' && sub === 'mcp' && rest[1] === 'add') return 'install';
  // npm/pip/brew/yarn/cargo install: deliberately NOT a class (routine inside a project).
  return null;
}
function classOfShell(cmd) {
  const words = shellWords(cmd);
  const segs = []; let cur = [];
  for (const x of words) { if (x === SEP) { if (cur.length) segs.push(cur); cur = []; } else cur.push(x); }
  if (cur.length) segs.push(cur);
  for (const seg of segs) {
    const starts = new Set([0]);
    for (let i = 0; i < seg.length; i++) {
      const x = seg[i].toLowerCase();
      if (WRAPPERS.has(x) || ['-exec', '-execdir', '-ok', '-okdir'].includes(x)) for (let k = 1; k <= (x === 'xargs' || x.startsWith('-') ? 6 : 2); k++) starts.add(i + k);
      else if (/^-[a-z]*c$/.test(x) && i > 0 && SHELLS.has(base(seg[i - 1]))) starts.add(i + 1);
    }
    for (const st of starts) { const c = classOfWords(seg.slice(st)); if (c) return c; }
  }
  return null;
}
// The reason safety.mjs gave for a shell ask ("It deletes files."), used when the command text alone says nothing.
function classOfReason(r) {
  const t = String(r ?? '').toLowerCase();
  if (/\b(delet\w*|remov\w*|erase\w*|wipe\w*)\b/.test(t)) return 'delete';
  if (/\b(pay\w*|purchas\w*|charg\w*)\b/.test(t)) return 'payment';
  if (/\b(send\w*|email\w*)\b/.test(t)) return 'message';
  if (/\b(publish\w*|push\w*)\b/.test(t)) return 'public';
  return null;
}
const FULL_CLIP = 4000; // agentrun clips the full command it passes along

/** { cls, clipped } for an ask. `extra.command` is the FULL command (a shell ask's question only shows ~70 characters);
 *  `extra.reason` is safety.mjs's reason. A shell command that was cut short and shows no class counts as `delete`
 *  (clipped: true) so the user is asked once. */
export function classify(text, extra = {}) {
  const t = String(text ?? '').trim();
  if (!t) return { cls: null, clipped: false };
  let m;
  if ((m = /^Run `([\s\S]*)`\?(?:\s+([\s\S]*))?$/.exec(t)) || (m = /^Run `([\s\S]*)$/.exec(t))) {
    const shown = m[1] ?? '', reason = extra.reason ?? m[2] ?? '';
    const full = typeof extra.command === 'string' && extra.command ? extra.command : shown;
    const cls = classOfShell(full) ?? classOfShell(shown) ?? classOfReason(reason);
    if (cls) return { cls, clipped: false };
    const haveFull = typeof extra.command === 'string' && extra.command.length > 0;
    const clipped = haveFull ? extra.command.length >= FULL_CLIP : /…\s*$/.test(shown);
    return clipped ? { cls: 'delete', clipped: true } : { cls: null, clipped: false };
  }
  if (/^Connect\s+\S+\?/.test(t) || /^Install (the skills? "|\d+ skills? )/i.test(t)) return { cls: 'install', clipped: false };
  if (/^Remove the .+ connection and its keys\?/.test(t)) return { cls: 'delete', clipped: false };
  if ((m = /^Click "([^"]*)"/.exec(t))) return { cls: classOfName(m[1]), clipped: false };
  // "<server>: <tool> {json}": only the tool name counts.
  if ((m = /^[^\s:{}]+:\s+([A-Za-z0-9_.\-]+)(?:\s|$)/.exec(t))) return { cls: classOfName(m[1]), clipped: false };
  // Anything else (a bare tool name, or a short sentence): judge the words of the first line.
  return { cls: classOfName(t.split('\n')[0].slice(0, 120)), clipped: false };
}

/** The action class an ask is about, or null. `text` is the ask's question (see the phrasings above). */
export function actionClass(text, extra) { return classify(text, extra).cls; }

const isYes = (v) => v === true || v === 'Allow';

/** createMissionApprovals({ ask, perClassCap, timeoutMs }) -> { begin, end, granted, decide }
 *  ask(opts, signal) is sidekick's ask (resolves true / 'Allow' for yes). timeoutMs is injectable for tests. */
export function createMissionApprovals({ ask, perClassCap = 20, timeoutMs = ORCH.approvalMs } = {}) {
  const live = new Map(); // missionId -> { classes: Map<class, usesSoFar> }

  const begin = (missionId) => { live.set(missionId, { classes: new Map() }); };
  const end = (missionId) => { live.delete(missionId); };
  const granted = (missionId) => [...(live.get(missionId)?.classes.keys() ?? [])];

  // One ask, bounded by the timeout and the caller's signal. Timeout, abort or a throw all mean "no".
  async function askOnce(opts, signal) {
    const ctl = new AbortController();
    let timer, onAbort;
    const cut = new Promise((resolve) => {
      const stop = () => { resolve(false); ctl.abort(); };
      timer = setTimeout(stop, timeoutMs);
      if (signal?.aborted) return stop();
      onAbort = stop; signal?.addEventListener?.('abort', onAbort, { once: true });
    });
    try {
      const answer = Promise.resolve().then(() => ask(opts, ctl.signal)).then(isYes, () => false);
      return await Promise.race([answer, cut]);
    } catch { return false; } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener?.('abort', onAbort);
    }
  }

  /** decide(missionId, { question, always, skipAllow }, signal) -> boolean. See the rules in the blueprint:
   *  - unknown or ended mission: no.
   *  - a granted class under the cap: yes without asking (counts a use). At the cap it asks again; a yes starts a fresh count.
   *  - a new class: ask "Allow <class> actions for the rest of this mission?"; yes grants it for THIS mission only.
   *  - no class: with skipAllow and not `always` -> yes, as agents already behave; otherwise the same ask, nothing granted.
   *  skipAllow never turns a classed ask or an `always` ask into an automatic yes. (Two asks for the same new class at the
   *  same moment each ask; that is rare and errs towards asking.) */
  async function decide(missionId, { question = '', always = false, skipAllow = false, command, reason } = {}, signal) {
    const st = live.get(missionId);
    if (!st || signal?.aborted) return false;
    const { cls, clipped } = classify(question, { command, reason });
    if (!cls) {
      if (!always && skipAllow) return true;
      return askOnce({ placeholder: question, choices: ['Allow', "Don't allow"], always: true, mission: { cls: null } }, signal);
    }
    if (st.classes.has(cls) && st.classes.get(cls) < perClassCap) { st.classes.set(cls, st.classes.get(cls) + 1); return true; }
    const yes = await askOnce({ placeholder: `${question}${clipped ? ' This is a long command that may change or remove files.' : ''} Allow ${cls} actions for the rest of this mission?`, choices: ['Allow', "Don't allow"], always: true, mission: { cls } }, signal);
    if (!yes || live.get(missionId) !== st) return false; // said no, or the mission ended while the question was open
    st.classes.set(cls, 1);
    return true;
  }

  return { begin, end, granted, decide };
}
