# Gemini Live in Roamies

A Gemini Live model (`gemini-3.8-live*`) talks in its own voice over one WebSocket (`sidecar/geminilive.mjs`). The API key goes
only in the `x-goog-api-key` header (or an ephemeral token on the Constrained endpoint), never in a URL or a log.

## Camera
While the camera is on and the socket is open, one JPEG frame goes in as `realtimeInput.video` every `LIVE_FRAME_MS`
(1000 ms, `geminilive.mjs`). Frames come from the page through `camera.sample()` (the same downscaled frames `look` uses; sampling
does not count as camera activity, so streaming alone never keeps the camera on; each Live turn does). A frame is also sent just
before each text question. Frames stop when the camera goes off, the socket closes or goes idle (5 min). The pump never opens a
socket itself. Cost: roughly one image of tokens per second while a conversation is open.

## Long sessions (audio + video are cut after ~2 min otherwise)
Setup asks for `contextWindowCompression.slidingWindow` (no length limit on the context) and `sessionResumption`. The newest
`sessionResumptionUpdate.newHandle` is kept in memory. On `goAway`, or a socket that drops while a stream (camera or mic) is in
use, the session reconnects by itself with `sessionResumption.handle`, so the model keeps its context and the frames carry on.
A turn running at `goAway` finishes on the old socket first. If the handle is refused, the last 8 exchanges are replayed as history
(the pre-existing mechanism). Handles are never logged.

## Tools (Live does what the other models do)
`livetools.mjs` declares every tool the chat agent has as `setup.tools.functionDeclarations` (a deny list: `LIVE_EXCLUDED` holds only
`load_tools`, the chat's own tool-search proxy; a tool added later is offered to Live too). The schemas are converted to Gemini's
subset (`toGeminiSchema`). A `toolCall` is run with `runLiveTool`, which calls the very same `tool.execute(args, ctx)` objects as the chat
agent (including `holdAfterLaunch`), so `safety.mjs` (BLOCK tables: secrets, sudo, system paths, `checkFact`…), the `allowActions` /
`skipAllow` settings, the always-ask tier for a connection's send/delete/pay/post tools (`ask({always: true})`) and the hands helper's
`HANDS_OFF` apply unchanged. There is no second approval path: an ask is the same prompt as in chat, cancelled by the turn's abort signal
(barge-in, `toolCallCancellation`). Tools marked `executionMode: 'sequential'` (write_file, run_command, act_in_app, draw,
add_connection) never overlap, as in the agent loop, even when the server sends several calls at once. The result goes back as
`toolResponse.functionResponses` (`{output}` or `{error}`); images from tools (`take_screenshot`, `look`, `see_photo`) are sent first as
`realtimeInput.video` frames and the text says "the picture just came in as live video". Tool calls show as normal tool events
(activity, logs, animation) because `liveEvents` maps them to `tool_call_start/end`.

Offered (when the normal chat has them on this computer; hands tools need the Roamies app, guide tools need the coach, etc.):
look, take_screenshot, list_windows, read_window, act_in_app, window_control, pointer_drag, desktop_snapshot (Linux), read_file,
list_files, search_files, write_file, run_command, open, web_search, web_fetch, draw, see_photo, show_list, plan_steps,
remember_commitment, update_commitment, list_commitments, snooze_reminder, remember_fact, forget_fact, schedule_job, update_job,
list_jobs, use_skill, install_skill, save_skill, forget_skill, add_connection, remove_connection, connection_tools, use_connection,
guide_start, guide_wait, guide_stop, send_agent, tell_agent, answer_agent, stop_agent, agent_report (subagents/delegation),
pin_avatar, start_focus, stop_focus, about_roamies.

**Gemini limits.** At most `MAX_DECLARATIONS` (128) function declarations: past that the ones latest in `LIVE_PRIORITY` (looking and
reading, drawing, the owner's lists and facts, acting, guide/agents/jobs/skills/connections, the rest; unlisted new tools last) are
dropped. Today's set is about 50, so nothing is dropped. A description is cut at 8,000 characters (`draw`'s is ~4,100 and arrives
whole; the old 1,500 cut it mid-way). Schemas keep the OpenAPI subset (no `$ref`, `additionalProperties`, `default`, formats; unions
collapse to their first non-null branch; int64 limits are strings). A declaration whose parameters pass 16,000 characters as JSON loses
its nested descriptions (no property is dropped). `draw` is the biggest at ~10 KB of schema.

## The system text
The system instruction is the normal prompt (`stablePrompt(true)` in `sidekick.mjs`: persona Jarvis, male butler, English, the owner he/him,
tool guidance, guide mode, drawing, memory rules, the Security line, agents, skills) without the text-only reply styling (cards of points,
body tags, bracketed voice cues), plus `LIVE_NOTE` (spoken style, approvals, camera/frames) and the `<live-state>` block (`livePrompt`:
front app, settings, allow flags, connections, voice/shortcuts setup and his memory: commitments, facts picked by `pickFacts`, agents,
jobs, skills). The socket reads its system text when it opens (also after a resume or an idle close), so that block is current then.
On later text turns the newest `<live-state>` (and the memory only when it changed, as for the other models) rides with the words as the
turn note. Attached screen areas (circled or selected) go in as a video frame before the words.

## What still differs from the other models
- **Extended thinking / effort slider / thinking text**: Live has no such setting; the native-audio model thinks (or not) by itself.
- **The external model catalog and routing**: model pickers, hybrid routing, fallbacks, subagent model slots follow the chat model and
  do not apply to the Live socket itself. (Subagents and scheduled jobs a Live turn starts still run on their own model, as from chat.)
- **Tool search**: normal models see a few tools and load the rest (`load_tools`); Live is declared everything up front.
- **Live state during mic streaming**: an audio turn (macOS pcm mode) has no text to attach a note to, so it sees the state from when
  the socket opened until the next typed or dictated turn; there is no per-turn timestamp line for it either.
- **Spoken yes/no for always-ask prompts**: works where his speech is dictated as text (typed, wake word). In pcm mic mode the audio goes
  to Gemini, not to the dictation path that matches "yes" and "no" (`voiceallow.mjs`), so the prompt is answered on its buttons. Not a new path.
- **Reply styling**: no cards of points, body tags or voice cues; the transcript is the reply (voice cues are the model's own voice).
- **Not verified without a key**: that Gemini accepts the ~10 KB `draw` schema and the whole set in one setup (tests cover shapes only).
  If the setup is refused with a schema error, lower `SCHEMA_CAP` or drop `draw` from `LIVE_PRIORITY`'s head in `livetools.mjs`.

## Microphone (macOS)
With a Live model selected the voice helper gets `{"cmd":"pcm","on":true}` and its takes stop dictating: `PcmRecognizer`
(`voice/main.swift`) converts the tapped audio to 16 kHz 16-bit mono and emits `{"type":"pcm","data":b64}` lines, then
`{"type":"pcm_end","spoke":bool}`. The talk keys (hold, or tap for hands-free) are still the gate and the hands-free pause logic uses the
sound level. The sidecar (`livemic.mjs`) forwards chunks as `realtimeInput.audio` (`audio/pcm;rate=16000`), then
`audioStreamEnd`, and starts an audio turn that reads the server's reply (server-side activity detection decides what was speech).
A silent or cancelled take sends no turn (cancel drops the socket; the next one resumes). Wake-word takes still dictate (the phrase is
found in text) and reach Live as text. Barge-in: `interrupted` stops playback (in a turn and between turns).
Not in pcm mode: a circled screen area does not go along with the words.

## Saved conversations, transcript, text-only
- **History.** After each Live turn (`saveLiveTurn` in `sidekick.mjs`, built by `livehistory.mjs`) the exchange is appended to
  `session.messages` in the normal shapes: the user's words (typed, or what the server heard as `inputTranscription`), tool
  activity as `tool_call` + `tool_result` messages (results cut to 300 characters), and the reply text (`outputTranscription`).
  No audio or image bytes are stored. Each message has `provenance: { kind: 'live' }` (`isLiveMessage`). The agent is dropped
  after a Live turn so the next normal model is rebuilt from the saved messages. Going back to Live, the replay history
  (last 8 exchanges) is rebuilt from the saved chat whenever the socket is closed (`historyFrom`), so Live also knows what a
  normal model said in between. A turn with nothing at all (no words, no reply, no tools) saves nothing.
- **Transcript** (`liveTranscript`, default on). The reply text streams to the bubble/card through the normal reply path; what
  the owner said is sent as an `agent` event `{ type: 'heard', text }` (the listening bubble or notch shows it). Off: heard but not shown.
- **Live audio** (`liveAudio`, default on). Off means text-only. Setup still asks for `responseModalities: ['AUDIO']`: the
  native-audio Live models answer only in audio (TEXT is not offered for them), so a TEXT-only session would be refused or
  change the model. Instead the audio chunks are dropped (`livePlayback({ muted: true })`: no speech id, nothing sent to the
  overlay) and the transcript is always shown as the reply. The audio is still generated and billed; the mic still streams in.
