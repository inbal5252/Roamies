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

## Tools
`livetools.mjs` declares the tools in `LIVE_TOOLS` (read/look/reminders/open/web) as `setup.tools.functionDeclarations`, converting
the zod/JSON schemas to Gemini's subset. A `toolCall` is run with `runLiveTool`, which calls the very same `tool.execute(args, ctx)`
objects the chat agent has, so `safety.mjs`, the always-ask prompts and the hands helper's `HANDS_OFF` all apply unchanged;
the tool's own result is answered with `toolResponse.functionResponses` (`{output}` or `{error}`). A `toolResponse` cannot carry an
image, so images from tools (`take_screenshot`, `look`) are sent first as `realtimeInput.video` frames and the text result says
"the picture just came in as live video". `toolCallCancellation` and barge-in abort the running tool (its confirmation prompt too).
Actions that change things (write_file, run_command, act_in_app, window_control, schedule_job, install_skill, connections) are not offered.
Tool calls show as normal tool events (activity, logs, animation) because `liveEvents` maps them to `tool_call_start/end`.

## Microphone (macOS)
With a Live model selected the voice helper gets `{"cmd":"pcm","on":true}` and its takes stop dictating: `PcmRecognizer`
(`voice/main.swift`) converts the tapped audio to 16 kHz 16-bit mono and emits `{"type":"pcm","data":b64}` lines, then
`{"type":"pcm_end","spoke":bool}`. The talk keys (hold, or tap for hands-free) are still the gate and the hands-free pause logic uses the
sound level. The sidecar (`livemic.mjs`) forwards chunks as `realtimeInput.audio` (`audio/pcm;rate=16000`), then
`audioStreamEnd`, and starts an audio turn that reads the server's reply (server-side activity detection decides what was speech).
A silent or cancelled take sends no turn (cancel drops the socket; the next one resumes). Wake-word takes still dictate (the phrase is
found in text) and reach Live as text. Barge-in: `interrupted` stops playback (in a turn and between turns).
Not in pcm mode: a circled screen area does not go along with the words.
