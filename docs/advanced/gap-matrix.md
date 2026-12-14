# Jarvis advanced features: gap matrix (2026-12-14, branch base jarvis/integration)

Sidecar = showcase/tauri/sidecar. Status: HAVE / PARTIAL / MISSING. "(unverified)" = reported by recon, not read in full.

| Vision item | Status | Where / what is missing |
|---|---|---|
| Agents Scout/Builder/Writer/Reviewer/Tidier | HAVE | subagents.mjs (SUBAGENTS, activeCrew, MAX_AT_ONCE=3), agents.mjs (createAgents/start, send_agent tool). Missing: automatic planning, dependencies, Reviewer-verifies pipeline (each agent is started separately). |
| Multi-agent orchestrator, mission mode | MISSING | Needs plan + dependency runner on top of agents.mjs. |
| Task scheduler | HAVE | jobs.mjs (addJob/takeDueJobs/markRun, MAX_JOBS=30), store.mjs reminders (parseRepeat, missedAt), brief.mjs (timed brief), snooze.mjs. jobs.mjs missed-job behaviour unverified. |
| Custom skills | HAVE / PARTIAL | skills.mjs (list/save/delete/install from GitHub, MAX_SKILLS=60). No enable/disable flag (unverified), no per-agent grants, no capability record. |
| MCP connections | HAVE | mcp.mjs createMcp (add/remove/setEnabled/status). |
| Self-diagnostics | PARTIAL | diagnostics.mjs builds a support report; errors.mjs, limits.mjs, usage.mjs classify failures. No live health check of models/connections/agents. |
| Automatic recovery | PARTIAL | limits.mjs cooldown/fallback for model limits. No generic retry-then-alternative wrapper. |
| Task history | MISSING | activity.mjs is a 12-entry live ring; logLine() writes a debug log; no durable per-task record (no JSONL writer). |
| Memory / facts | HAVE | store.mjs addFact/pickFacts (cap 150), remember_fact tool. |
| Conversation search | MISSING (unverified) | sessions/*.json exist (store.mjs, KEEP_SESSIONS=60); no search over them found (search.test.mjs tests file search only). |
| Knowledge base | MISSING | No document index. |
| Workspaces | MISSING | "Looks" (LOOK_BODY/LOOK_STYLE, sidekick.mjs ~204) are persona skins, not contexts. looknote.mjs only handles look switching. |
| Context awareness | PARTIAL | tools.mjs list_windows, take_screenshot, read_window; sidekick.mjs whereNow()/frontSoon; focus.mjs is focus mode only. No continuous app/project tracking. |
| Clipboard | PARTIAL | copyText only (write). No read/transform. |
| Voice macros / workflow recording | MISSING | plan_steps is display only. |
| Proactive assistant | PARTIAL | timed brief (brief.mjs), reminders, commitments. No unfinished-task/problem detection. |
| Interaction states | PARTIAL | Plain strings, no single model: voice_state 'listening'/'processing'/'idle' (sidekick.mjs onVoice ~2631), panel status 'busy'/'ready'/'off' (~2500), ui({kind:'live'}), ui({kind:'agent', e:{type:'tool'...}}). No 'speaking'/'executing' names. |
| UI surfaces | PARTIAL | panel (showcase/panel/panel.js) shows status and activity; no task history, workspace, health or scheduled-task pages (jobs list exists as tool only, unverified in UI). |

## Hook points
- Chat tool calls: sidekick.mjs `tool_call_start` (~1762) and `tool_call_end` (~1775); already call logLine('tool'...), activity.start/end, ui({kind:'agent'...}).
- Live tool calls: livetools.mjs runLiveTool (~120). Subagent tool calls: agents.mjs op==='call' (~423).
- File writes by tools: tools.mjs write_file (~1174), run_command.
- UI messages: sidekick.mjs `ui(msg)` (~97) -> {type:'ui', msg}; panel via panel()/status object (~2500).
- Data dir: datadir.mjs dataPaths().dir; atomic JSON writer store.mjs writeJson(file, data, {backup}). No JSONL writer yet.
- Tests: `npm test` = test/run.mjs, custom runner (each *.test.mjs run as its own node process with temp HOME, stops at first failure). Template: test/snooze.test.mjs (set env, dynamic import, assert/strict, final console.log("<name> tests: passed")).
- Gemini Live exposes only a whitelisted tool set (livetools.mjs LIVE_PRIORITY, MAX_DECLARATIONS=128): new tools must be added there to work in Live.

## Plan changes from this recon
- T1: build a new JSONL task log and call it from the existing tool_call_start/end, runLiveTool and agents hooks (no new tool-dispatch layer needed).
- T3: add a small state module that maps the existing voice_state / agent events onto one enum and emits ONE new ui message kind 'state'; do not rewrite existing messages.
- T2: new workspaces module (looks stay as personas).
- T5/T6: reuse subagents.mjs/agents.mjs; add planning + dependency runner.
- T9: extend jobs.mjs rather than adding a scheduler. T12: add enable/disable + per-agent grants to skills.mjs. T7: add live health checks beside diagnostics.mjs.
