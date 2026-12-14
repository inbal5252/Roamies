// Workspaces: separate working contexts (everyday, coding, research, projects). The active one adds a short paragraph to
// the system prompt, scopes what remember_fact saves (store.mjs `ws`), and is kept in Roamies/Data/workspaces.json.
// "everyday" is the default and the global context: no addendum, and its facts are visible everywhere.
import path from 'node:path';
import { dataPaths } from './datadir.mjs';
import { readJson, writeJson } from './store.mjs';

export const DEFAULT_ID = 'everyday';
const BUILT_IN = [
  { id: 'everyday', name: 'Everyday', aliases: ['everyday assistance', 'general', 'normal'], addendum: '' },
  { id: 'coding', name: 'Coding', aliases: ['code'], addendum: 'Help with software work. Work inside the project folder, read the code before changing it, make small focused diffs, and run the tests (or the build) after a change. Say what you ran and what it showed. Ask before anything destructive.' },
  { id: 'research', name: 'Research', aliases: [], addendum: 'Help with research. Cross-check claims across more than one source, prefer primary sources, and cite the URL for every fact you rely on. Use web research (like Scout) for anything current. Say plainly when sources disagree or when you are unsure.' },
  { id: 'projects', name: 'Projects', aliases: ['project', 'project management'], addendum: 'Help manage projects. Track tasks, deadlines and status, turn loose ideas into next actions with owners and dates, flag what is overdue or blocked, and keep summaries short.' },
];

const file = () => path.join(dataPaths().dir, 'workspaces.json');
const folders = {};
let active = DEFAULT_ID;
const listeners = new Set();

// Whatever is stored, a bad file or an id that no longer exists means everyday.
try {
  const s = readJson(file());
  if (s && typeof s === 'object' && !Array.isArray(s)) {
    if (BUILT_IN.some((w) => w.id === s.active)) active = s.active;
    for (const [id, f] of Object.entries(s.folders && typeof s.folders === 'object' ? s.folders : {})) if (BUILT_IN.some((w) => w.id === id) && typeof f === 'string' && f) folders[id] = f;
  }
} catch { /* start fresh */ }

const save = () => writeJson(file(), { version: 1, active, folders: { ...folders } });
const view = (w) => ({ id: w.id, name: w.name, addendum: w.addendum, folder: folders[w.id] ?? null });
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const find = (idOrName) => { const k = norm(idOrName); return k ? BUILT_IN.find((w) => w.id === k || norm(w.name) === k || w.aliases.includes(k)) : undefined; };
const names = () => BUILT_IN.map((w) => w.name).join(', ');

export const listWorkspaces = () => BUILT_IN.map(view);
export const activeId = () => active;
export const getActive = () => view(BUILT_IN.find((w) => w.id === active) ?? BUILT_IN[0]);

/** Switches by id or spoken name (any case). Unknown → throws, naming the valid ones. Listeners hear only real changes. */
export function switchTo(idOrName) {
  const w = find(idOrName);
  if (!w) throw new Error(`Unknown workspace "${String(idOrName ?? '').trim()}". Valid workspaces: ${names()}.`);
  if (w.id !== active) {
    active = w.id;
    save();
    const now = getActive();
    for (const fn of [...listeners]) { try { fn(now); } catch { /* a listener never breaks a switch */ } }
  }
  return getActive();
}

export function setFolder(id, folderPath) {
  const w = find(id);
  if (!w) throw new Error(`Unknown workspace "${String(id ?? '').trim()}". Valid workspaces: ${names()}.`);
  if (folderPath) folders[w.id] = String(folderPath); else delete folders[w.id];
  save();
  return view(w);
}

/** The block for the system prompt: empty for everyday. */
export function promptAddendum() {
  const w = getActive();
  if (w.id === DEFAULT_ID) return '';
  return `Current workspace: ${w.name}. ${w.addendum}${w.folder ? `\nProject folder: ${w.folder}` : ''}`;
}

export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

// "switch to research", "go to coding mode", "research workspace please", "back to everyday", "work on projects mode".
// The whole utterance has to be the command, so "I need to research a topic" and "switch to Safari" never match.
const alt = (list) => [...new Set(list)].sort((x, y) => y.length - x.length).join('|');
// Ids, display names and multi-word aliases ("project management") may stand alone. A one-word alias ("code", "general",
// "normal", "project") is also an everyday word ("switch to code" opens VS Code, "go to general" is a Slack channel), so it
// only counts with "mode", "workspace" or "context" after it.
const BARE = alt(BUILT_IN.flatMap((w) => [w.id, norm(w.name), ...w.aliases.filter((x) => x.includes(' '))]));
const WEAK = alt(BUILT_IN.flatMap((w) => w.aliases.filter((x) => !x.includes(' '))));
const ALL = alt([BARE, WEAK].filter(Boolean).flatMap((x) => x.split('|')));
const SUFFIX = '(?: workspace| mode| context)';
const TAIL = '(?: please| now)?';
const target = `(?:(${BARE})${SUFFIX}?|(${WEAK})${SUFFIX})`;
const PATTERNS = [
  new RegExp(`^(?:please )?(?:switch|change|go|move|jump|get)(?: me)?(?: back)?(?: over)? to (?:the )?${target}${TAIL}$`),
  new RegExp(`^(?:please )?(?:go )?back to (?:the )?${target}${TAIL}$`),
  new RegExp(`^(?:please )?(?:let s |lets )?(?:work on|work in|use|open|enter|start) (?:the )?(${ALL})${SUFFIX}${TAIL}$`),
  new RegExp(`^(?:the )?(${ALL})${SUFFIX}${TAIL}$`),
];
export function matchSwitch(utterance) {
  if (typeof utterance !== 'string') return null;
  const u = norm(utterance.replace(/'/g, ' '));
  if (!u) return null;
  for (const re of PATTERNS) { const m = re.exec(u); if (m) return find(m[1] ?? m[2])?.id ?? null; }
  return null;
}
