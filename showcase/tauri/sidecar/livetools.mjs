// Roamies' tools for a Gemini Live session: the declarations that go into setup.tools, and the runner that executes a
// toolCall from the server.
// - Nothing here decides what is safe. A call runs through the very same `tool.execute(args, ctx)` objects the normal
//   chat gives its agent (tools.mjs), so safety.mjs (BLOCK tables, checkRead/checkOpen/checkFetch…), the always-ask
//   confirmations (`ask`) and the hands helper's HANDS_OFF list all apply exactly as in chat. This file only picks
//   which tools Live is *offered* (LIVE_TOOLS) and adapts shapes: zod/JSON schema → Gemini's schema subset, and a tool's
//   result (text and image blocks) → a toolResponse plus realtime frames (a toolResponse can't carry an image).
import { redactValue, environmentSecrets, resolveToolSchema } from '@kenkaiiii/gg-ai';

// Offered to Live: reading, looking, reminders and opening things. Left out on purpose: write_file, run_command,
// act_in_app, window_control, pointer_drag, schedule_job, install_skill/save_skill, add_connection/use_connection,
// send_agent, pin_avatar, start_focus: the actions that change things. They can be added here later (they'd still pass
// the safety layer), but a voice session shouldn't start them by accident.
export const LIVE_TOOLS = new Set([
  'look', 'take_screenshot', 'list_windows', 'read_window', 'read_file', 'list_files', 'search_files', 'web_search', 'web_fetch',
  'list_commitments', 'show_list', 'remember_commitment', 'update_commitment', 'snooze_reminder', 'open', 'about_roamies',
]);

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

/** setup.tools for the given Roamies tools (only those in `allow`). Empty when none apply. */
export function liveDeclarations(tools, { allow = LIVE_TOOLS, resolve = resolveToolSchema } = {}) {
  const functionDeclarations = [];
  for (const t of tools ?? []) {
    if (!allow.has(t.name)) continue;
    let schema = null;
    try { schema = toGeminiSchema(resolve(t)); } catch { schema = null; }
    const d = { name: t.name, description: String(t.description ?? '').slice(0, 1500) };
    if (schema?.properties && Object.keys(schema.properties).length) d.parameters = schema; // a tool with no arguments has none
    functionDeclarations.push(d);
  }
  return functionDeclarations.length ? [{ functionDeclarations }] : [];
}

const secrets = () => ({ secrets: environmentSecrets(process.env) });
const TEXT_CAP = 20_000;

/**
 * Runs one function call from Live through the normal tool objects.
 * Returns { text, isError, images: [{ mimeType, data }] }; never throws (an error is a result the model can read).
 * The arguments are parsed with the tool's own zod schema, as the agent loop does, and the tool gets a ctx with the
 * abort signal and the call id, so its confirmations (`ask`) can be cancelled by the user or the server.
 */
export async function runLiveTool(tools, call, { signal, allow = LIVE_TOOLS } = {}) {
  const tool = allow.has(call?.name) ? tools.find((t) => t.name === call.name) : null;
  if (!tool) return { text: `There is no tool called ${call?.name}.`, isError: true, images: [] };
  try {
    const parsed = tool.parameters.parse(call.args ?? {});
    const raw = await tool.execute(parsed, { signal, toolCallId: call.id, onUpdate: () => {} });
    const content = typeof raw === 'string' ? raw : raw?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    const images = blocks.filter((b) => b?.type === 'image' && b.data).map((b) => ({ mimeType: b.mediaType || 'image/jpeg', data: b.data }));
    let text = redactValue(blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n'), secrets());
    if (text.length > TEXT_CAP) text = `${text.slice(0, TEXT_CAP)}\n…(${text.length - TEXT_CAP} more characters)`;
    if (images.length) text = `${text ? `${text}\n` : ''}${images.length === 1 ? 'The picture' : 'The pictures'} just came in as live video: look at what you see now.`;
    return { text: text || 'Done.', isError: false, images };
  } catch (e) {
    if (signal?.aborted) return { text: 'Stopped.', isError: true, images: [] };
    return { text: redactValue(String(e?.issues ? 'Invalid arguments for this tool.' : e?.message ?? e), secrets()), isError: true, images: [] };
  }
}
