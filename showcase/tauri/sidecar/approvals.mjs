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
  payment: ['pay', 'payment', 'payments', 'checkout', 'purchase', 'buy', 'charge', 'transfer', 'invoice', 'stripe', 'paypal', 'refund', 'withdraw'],
  message: ['send', 'email', 'mail', 'reply', 'forward', 'dm', 'sms', 'whatsapp', 'imessage', 'message', 'messages'],
  public: ['post', 'tweet', 'publish', 'share', 'comment', 'deploy', 'announce', 'broadcast'],
  delete: ['delete', 'remove', 'trash', 'drop', 'destroy', 'erase', 'wipe', 'purge', 'truncate', 'unlink', 'rm', 'rmdir'],
};
const snake = (s) => String(s ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').toLowerCase();
const ACCOUNT_RE = /(^|_)(sign_?up|register|create_(an_)?account|create_user|new_account)(_|$)/;
const INSTALL_RE = /(^|_)(install_skills?|add_connection|(skill|skills|connection|connections)_(add|install)|(add|install)_(skill|skills|connection))(_|$)/;

/** The class for one identifier-like name (a tool name, or words). */
function classOfName(name) {
  const n = snake(name);
  if (!n) return null;
  if (INSTALL_RE.test(n)) return 'install';
  const words = n.split('_');
  if (READ_FIRST.has(words[0])) return null;
  if (ACCOUNT_RE.test(n)) return 'account';
  for (const c of ['payment', 'message', 'public', 'delete']) if (words.some((w) => WORDS[c].includes(w))) return c;
  if (words[0] === 'text' && words.length > 1) return 'message'; // "text_john"; a bare "text" is too common (extract_text)
  return null;
}

// Shell: judged by program + subcommand, per segment of && / || / ; / |.
function classOfShell(cmd) {
  for (const seg of String(cmd).split(/&&|\|\||[;|]/)) {
    const w = seg.trim().split(/\s+/).filter((x) => !/^\w+=/.test(x) && x !== 'sudo' && x !== 'command');
    if (!w.length) continue;
    const prog = w[0].split('/').pop().toLowerCase(), sub = (w[1] ?? '').toLowerCase(), rest = w.slice(1).map((x) => x.toLowerCase());
    if (['rm', 'rmdir', 'unlink', 'trash', 'srm', 'shred'].includes(prog)) return 'delete';
    if (prog === 'git' && (sub === 'rm' || sub === 'clean')) return 'delete';
    if (prog === 'find' && rest.includes('-delete')) return 'delete';
    if (prog === 'git' && sub === 'push') return 'public';
    if (['npm', 'yarn', 'pnpm', 'cargo', 'gem', 'twine'].includes(prog) && sub === 'publish') return 'public';
    if (rest.includes('deploy') && !['npm', 'yarn', 'pnpm'].includes(prog)) return 'public';
    if (prog === 'gh' && ['release', 'pr', 'issue'].includes(sub) && ['create', 'comment'].includes(rest[1])) return 'public';
    if (['mail', 'sendmail', 'mutt', 'msmtp', 'mailx'].includes(prog)) return 'message';
    if (prog === 'stripe' || prog === 'paypal') return 'payment';
    if ((prog === 'npx' || prog === 'bunx' || prog === 'uvx') && rest.includes('skills') && rest.includes('add')) return 'install';
    if (prog === 'claude' && sub === 'mcp' && rest[1] === 'add') return 'install';
    // npm/pip/brew/yarn/cargo install: deliberately NOT a class (routine inside a project).
  }
  return null;
}

/** The action class an ask is about, or null. `text` is the ask's question (see the phrasings above). */
export function actionClass(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  let m;
  if ((m = /^Run `([^`]*)`?/.exec(t))) return classOfShell(m[1]);
  if (/^Connect\s+\S+\?/.test(t) || /^Install (the skills? "|\d+ skills? )/i.test(t)) return 'install';
  if (/^Remove the .+ connection and its keys\?/.test(t)) return 'delete';
  if ((m = /^Click "([^"]*)"/.exec(t))) return classOfName(m[1]);
  // "<server>: <tool> {json}": only the tool name counts.
  if ((m = /^[^\s:{}]+:\s+([A-Za-z0-9_.\-]+)(?:\s|$)/.exec(t))) return classOfName(m[1]);
  // Anything else (a bare tool name, or a short sentence): judge the words of the first line.
  return classOfName(t.split('\n')[0].slice(0, 120));
}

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
  async function decide(missionId, { question = '', always = false, skipAllow = false } = {}, signal) {
    const st = live.get(missionId);
    if (!st || signal?.aborted) return false;
    const cls = actionClass(question);
    if (!cls) {
      if (!always && skipAllow) return true;
      return askOnce({ placeholder: question, choices: ['Allow', "Don't allow"], always: true }, signal);
    }
    if (st.classes.has(cls) && st.classes.get(cls) < perClassCap) { st.classes.set(cls, st.classes.get(cls) + 1); return true; }
    const yes = await askOnce({ placeholder: `${question} Allow ${cls} actions for the rest of this mission?`, choices: ['Allow', "Don't allow"], always: true }, signal);
    if (!yes || live.get(missionId) !== st) return false; // said no, or the mission ended while the question was open
    st.classes.set(cls, 1);
    return true;
  }

  return { begin, end, granted, decide };
}
