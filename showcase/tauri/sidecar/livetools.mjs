// Roamies' tools for a Gemini Live session: the declarations that go into setup.tools, and the runner that executes a
// toolCall from the server.
// - Nothing here decides what is safe. A call runs through the very same `tool.execute(args, ctx)` objects the normal
//   chat gives its agent (tools.mjs), so safety.mjs (BLOCK tables, checkRead/checkOpen/checkFetch…), the always-ask
//   confirmations (`ask`) and the hands helper's HANDS_OFF list all apply exactly as in chat. This file only picks
//   which tools Live is *offered* (LIVE_EXCLUDED, LIVE_PRIORITY) and adapts shapes: zod/JSON schema → Gemini's schema subset, and a tool's
//   result (text and image blocks) → a toolResponse plus realtime frames (a toolResponse can't carry an image).
import { logCurrent } from './taskhistory.mjs';
import { redactValue, environmentSecrets, resolveToolSchema } from '@kenkaiiii/gg-ai';

// Offered to Live: everything the normal chat agent has (owner decision: Live does what the other models do). The set is
// a deny list, not an allow list, so a tool added to tools.mjs, agents.mjs or mcp.mjs is offered to Live too. Nothing is
// weakened by that: every call below still goes through the tool's own execute() and so through safety.mjs, the
// always-ask prompts (answerable by voice) and the hands helper's HANDS_OFF.
// Left out: `load_tools` only (the chat's own tool-search proxy: Live is declared all its tools up front, nothing to load).
export const LIVE_EXCLUDED = new Set(['load_tools']);

// Gemini caps how many function declarations one session takes (128). When there are more than `max`, the ones earliest in
// this list are kept; any tool not listed (a new one) ranks after these, in the order it was registered.
export const LIVE_PRIORITY = [
  // looking and reading
  'look', 'take_screenshot', 'read_window', 'list_windows', 'read_file', 'list_files', 'search_files', 'web_search', 'web_fetch', 'open', 'see_photo',
  // pointing and showing
  'draw', 'show_list', 'plan_steps',
  // the owner's own things: commitments, memory
  'remember_commitment', 'update_commitment', 'list_commitments', 'snooze_reminder', 'remember_fact', 'forget_fact', 'switch_workspace', 'list_workspaces',
  // acting
  'act_in_app', 'window_control', 'pointer_drag', 'write_file', 'run_command', 'desktop_snapshot',
  // guide mode, agents and subagents, jobs, skills, connections
  'guide_start', 'guide_wait', 'guide_stop', 'send_agent', 'tell_agent', 'answer_agent', 'stop_agent', 'agent_report',
  'schedule_job', 'update_job', 'list_jobs', 'use_skill', 'install_skill', 'save_skill', 'forget_skill',
  'connection_tools', 'use_connection', 'add_connection', 'remove_connection',
  'about_roamies', 'pin_avatar', 'start_focus', 'stop_focus',
];
export const LIVE_TOOLS = new Set(LIVE_PRIORITY); // the tools known by name (documented in docs/gemini-live.md)
export const MAX_DECLARATIONS = 128;
const DESCRIPTION_CAP = 8000; // draw's is ~4,100 characters and has to arrive whole
const SCHEMA_CAP = 16_000; // one declaration's parameters, as JSON: past it, nested descriptions are dropped

/** Whether Live is offered the tool. `allow` may be a Set of names (only those) or a predicate. */
export const liveAllows = (name, allow = null) => (allow instanceof Set ? allow.has(name) : typeof allow === 'function' ? !!allow(name) : !LIVE_EXCLUDED.has(name));

// Gemini's function parameters are an OpenAPI-style subset: upper-case types, no $ref/additionalProperties/default/format…
const KEEP = new Set(['description', 'enum', 'required', 'nullable', 'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength', 'pattern']);
const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);

/** A JSON schema (as resolveToolSchema gives it) → Gemini's Schema, or null when it has nothing in it. */
export function toGeminiSchema(node, defs = node?.$defs ?? node?.definitions ?? {}, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return { type: 'STRING' };
  if (node.$ref) { const k = String(node.$ref).split('/').pop(); return toGeminiSchema(defs[k], defs, depth + 1); }
  const out = {};
  let type = node.type;
  // anyOf/oneOf: a nullable (T | null) collapses to T; otherwise the first non-null branch stands in (Gemini wants one type).
  const alts = node.anyOf ?? node.oneOf;
  if (!type && Array.isArray(alts)) {
    const real = alts.filter((a) => a && a.type !== 'null');
    if (real.length !== alts.length) out.nullable = true;
    return { ...toGeminiSchema(real[0] ?? {}, defs, depth + 1), ...out };
  }
  if (Array.isArray(type)) { if (type.includes('null')) out.nullable = true; type = type.find((t) => t !== 'null'); }
  if (node.const !== undefined) { out.enum = [String(node.const)]; type ??= 'string'; }
  if (!TYPES.has(type)) type = node.properties ? 'object' : node.items ? 'array' : 'string';
  out.type = type.toUpperCase();
  for (const k of KEEP) if (node[k] !== undefined && out[k] === undefined) out[k] = node[k];
  if (out.enum) out.enum = out.enum.map(String);
  for (const k of ['minItems', 'maxItems', 'minLength', 'maxLength']) if (out[k] !== undefined) out[k] = String(out[k]); // int64 fields are JSON strings
  if (type === 'object') {
    const props = {};
    for (const [k, v] of Object.entries(node.properties ?? {})) props[k] = toGeminiSchema(v, defs, depth + 1);
    out.properties = props;
    if (Array.isArray(out.required)) out.required = out.required.filter((r) => r in props);
    if (!out.required?.length) delete out.required;
  } else delete out.required;
  if (type === 'array') out.items = toGeminiSchema(node.items ?? {}, defs, depth + 1);
  if (type !== 'string') delete out.pattern;
  return out;
}

const stripNested = (n, top = true) => {
  if (!n || typeof n !== 'object') return n;
  const o = {};
  for (const [k, v] of Object.entries(n)) {
    if (k === 'description' && !top) continue;
    o[k] = k === 'properties' ? Object.fromEntries(Object.entries(v).map(([p, x]) => [p, stripNested(x, false)])) : k === 'items' ? stripNested(v, false) : v;
  }
  return o;
};

/** setup.tools for the given Roamies tools (those `allow`ed). Empty when none apply. At most `max` declarations, by LIVE_PRIORITY. */
export function liveDeclarations(tools, { allow = null, resolve = resolveToolSchema, max = MAX_DECLARATIONS } = {}) {
  const rank = (name) => { const i = LIVE_PRIORITY.indexOf(name); return i < 0 ? LIVE_PRIORITY.length : i; };
  const offered = (tools ?? []).map((t, i) => [t, i]).filter(([t]) => liveAllows(t.name, allow));
  offered.sort((a, b) => rank(a[0].name) - rank(b[0].name) || a[1] - b[1]);
  const functionDeclarations = [];
  for (const [t] of offered.slice(0, max)) {
    let schema = null;
    try { schema = toGeminiSchema(resolve(t)); } catch { schema = null; }
    if (schema && JSON.stringify(schema).length > SCHEMA_CAP) schema = stripNested(schema);
    const d = { name: t.name, description: String(t.description ?? '').slice(0, DESCRIPTION_CAP) };
    if (schema?.properties && Object.keys(schema.properties).length) d.parameters = schema; // a tool with no arguments has none
    functionDeclarations.push(d);
  }
  return functionDeclarations.length ? [{ functionDeclarations }] : [];
}

let lane = Promise.resolve();
function inLane(fn, signal) {
  const run = lane.then(() => { if (signal?.aborted) throw new Error('Stopped.'); return fn(); });
  lane = run.then(() => {}, () => {});
  return signal ? Promise.race([run, new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('Stopped.')), { once: true }))]) : run;
}
const secrets = () => ({ secrets: environmentSecrets(process.env) });
const TEXT_CAP = 20_000;

/**
 * Runs one function call from Live through the normal tool objects.
 * Returns { text, isError, images: [{ mimeType, data }] }; never throws (an error is a result the model can read).
 * The arguments are parsed with the tool's own zod schema, as the agent loop does, and the tool gets a ctx with the
 * abort signal and the call id, so its confirmations (`ask`) can be cancelled by the user or the server.
 */
export async function runLiveTool(tools, call, { signal, allow = null } = {}) {
  const tool = liveAllows(call?.name, allow) ? tools.find((t) => t.name === call.name) : null;
  if (!tool) return { text: `There is no tool called ${call?.name}.`, isError: true, images: [] };
  try {
    const parsed = tool.parameters.parse(call.args ?? {});
    logCurrent('step', { name: call.name, args: parsed, live: true });
    const ctx = { signal, toolCallId: call.id, onUpdate: () => {} };
    // As in the agent loop, a tool marked sequential (write_file, run_command, act_in_app, draw, add_connection) never
    // overlaps another sequential one, even when the server sends several calls at once.
    const raw = tool.executionMode === 'sequential' ? await inLane(() => tool.execute(parsed, ctx), signal) : await tool.execute(parsed, ctx);
    const content = typeof raw === 'string' ? raw : raw?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    const images = blocks.filter((b) => b?.type === 'image' && b.data).map((b) => ({ mimeType: b.mediaType || 'image/jpeg', data: b.data }));
    let text = redactValue(blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n'), secrets());
    if (text.length > TEXT_CAP) text = `${text.slice(0, TEXT_CAP)}\n…(${text.length - TEXT_CAP} more characters)`;
    if (images.length) text = `${text ? `${text}\n` : ''}${images.length === 1 ? 'The picture' : 'The pictures'} just came in as live video: look at what you see now.`;
    return { text: text || 'Done.', isError: false, images };
  } catch (e) {
    if (signal?.aborted) return { text: 'Stopped.', isError: true, images: [] };
    logCurrent('error', { tool: call?.name, message: String(e?.issues ? 'Invalid arguments for this tool.' : e?.message ?? e) });
    return { text: redactValue(String(e?.issues ? 'Invalid arguments for this tool.' : e?.message ?? e), secrets()), isError: true, images: [] };
  }
}
